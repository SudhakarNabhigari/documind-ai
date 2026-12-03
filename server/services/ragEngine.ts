import db from '../db/database.ts';
import { buildTermFrequencyVector, estimateTokens } from './documentProcessor.ts';
import { buildOllamaAuthHeaders } from './ollamaGateway.ts';
import { detectPromptInjection, sanitizeUntrustedTextForPrompt, validateOllamaUrl } from './security.ts';

export interface RetrievedChunk {
  chunkId: string;
  documentId: string;
  documentName: string;
  detectedFormat: string;
  sourceLocation: string;
  locationIndex: number;
  content: string;
  sanitizedContent: string;
  score: number;
  lexicalScore: number;
  semanticScore: number;
  tokenEstimate: number;
  injectionWarning: string[];
}

export interface ContradictionSignal {
  topic: string;
  docA: string;
  locA: string;
  excerptA: string;
  docB: string;
  locB: string;
  excerptB: string;
  reason: string;
}

export interface HybridRetrievalResult {
  chunks: RetrievedChunk[];
  contradictions: ContradictionSignal[];
  promptInjectionDetected: boolean;
  injectionFindings: Array<{ documentName: string; sourceLocation: string; patterns: string[] }>;
  totalIndexedDocs: number;
  totalCandidateChunks: number;
  contextTokensUsed: number;
  truncatedChunks: number;
}

const QUERY_STOPWORDS = new Set([
  'what', 'when', 'where', 'which', 'who', 'whom', 'whose', 'why', 'how',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'do', 'does', 'did',
  'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of',
  'with', 'by', 'from', 'about', 'into', 'tell', 'me', 'please', 'explain',
  'find', 'show', 'give', 'list', 'summarize', 'summary', 'can', 'you',
]);

function cosineSimilaritySparse(a: Record<string, number>, b: Record<string, number>): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [k, v] of Object.entries(a)) {
    normA += v * v;
    if (b[k]) dot += v * b[k];
  }
  for (const v of Object.values(b)) {
    normB += v * v;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function cosineSimilarityDense(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

async function tryGetQueryEmbedding(query: string, ollamaBaseUrl?: string, embeddingModel?: string): Promise<number[] | null> {
  if (!ollamaBaseUrl || !embeddingModel) return null;
  const checked = validateOllamaUrl(ollamaBaseUrl);
  if (!checked.valid || !checked.normalized) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(`${checked.normalized}/api/embed`, {
      method: 'POST',
      headers: buildOllamaAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ model: embeddingModel, input: query }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = (await res.json()) as { embeddings?: number[][] };
    if (Array.isArray(data.embeddings) && Array.isArray(data.embeddings[0])) {
      return data.embeddings[0];
    }
    return null;
  } catch {
    return null;
  }
}

export function detectCrossDocumentContradictions(chunks: RetrievedChunk[]): ContradictionSignal[] {
  const signals: ContradictionSignal[] = [];
  if (chunks.length < 2) return signals;

  const numRegex = /\b\d+(?:\.\d+)?%|\$\s?\d[\d,]*(?:\.\d+)?|\b\d{4}\b|\b\d+\s?(?:days|months|years|hours|mb|gb)\b/gi;
  const negationRegex = /\b(not|never|prohibited|forbidden|cannot|no\s+longer|must\s+not|shall\s+not)\b/i;
  const affirmativeRegex = /\b(allowed|permitted|required|must|shall|mandatory|always)\b/i;

  for (let i = 0; i < chunks.length; i++) {
    for (let j = i + 1; j < chunks.length; j++) {
      const a = chunks[i];
      const b = chunks[j];
      if (a.documentId === b.documentId) continue;

      const wordsA = new Set(
        a.content.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length >= 5 && !QUERY_STOPWORDS.has(w))
      );
      const wordsB = new Set(
        b.content.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length >= 5 && !QUERY_STOPWORDS.has(w))
      );
      const overlap = [...wordsA].filter((w) => wordsB.has(w));
      if (overlap.length < 2) continue;

      const numsA = (a.content.match(numRegex) || []).map((s) => s.toLowerCase().replace(/\s+/g, ''));
      const numsB = (b.content.match(numRegex) || []).map((s) => s.toLowerCase().replace(/\s+/g, ''));

      if (numsA.length > 0 && numsB.length > 0) {
        const diffA = numsA.filter((n) => !numsB.includes(n));
        const diffB = numsB.filter((n) => !numsA.includes(n));
        if (diffA.length > 0 && diffB.length > 0) {
          signals.push({
            topic: overlap.slice(0, 3).join(', '),
            docA: a.documentName,
            locA: a.sourceLocation,
            excerptA: a.content.slice(0, 220),
            docB: b.documentName,
            locB: b.sourceLocation,
            excerptB: b.content.slice(0, 220),
            reason: `Conflicting numeric values (${diffA[0]} vs ${diffB[0]}) for shared topic "${overlap.slice(0, 2).join(' ')}".`,
          });
          if (signals.length >= 3) return signals;
          continue;
        }
      }

      const aNeg = negationRegex.test(a.content);
      const bPos = affirmativeRegex.test(b.content) && !negationRegex.test(b.content);
      const bNeg = negationRegex.test(b.content);
      const aPos = affirmativeRegex.test(a.content) && !negationRegex.test(a.content);

      if ((aNeg && bPos) || (bNeg && aPos)) {
        signals.push({
          topic: overlap.slice(0, 3).join(', '),
          docA: a.documentName,
          locA: a.sourceLocation,
          excerptA: a.content.slice(0, 220),
          docB: b.documentName,
          locB: b.sourceLocation,
          excerptB: b.content.slice(0, 220),
          reason: `Potential policy polarity conflict (affirmative vs prohibitive wording) on "${overlap.slice(0, 2).join(' ')}".`,
        });
        if (signals.length >= 3) return signals;
      }
    }
  }

  return signals;
}

export async function retrieveHybridEvidence(params: {
  userId: string;
  query: string;
  scopedDocumentId?: string | null;
  topK?: number;
  contextWindow?: number;
  ollamaBaseUrl?: string;
  embeddingModel?: string;
}): Promise<HybridRetrievalResult> {
  const docCountRow = db.prepare(`
    SELECT COUNT(*) as cnt FROM documents WHERE user_id = ? AND indexing_status = 'indexed'
  `).get(params.userId) as { cnt: number };

  if (docCountRow.cnt === 0) {
    return {
      chunks: [],
      contradictions: [],
      promptInjectionDetected: false,
      injectionFindings: [],
      totalIndexedDocs: 0,
      totalCandidateChunks: 0,
      contextTokensUsed: 0,
      truncatedChunks: 0,
    };
  }

  const sql = params.scopedDocumentId
    ? `SELECT c.id, c.document_id, d.original_filename, d.detected_format, c.source_location, c.location_index, c.content, c.token_estimate, c.embedding_json, c.tf_vector_json
       FROM document_chunks c
       JOIN documents d ON d.id = c.document_id
       WHERE c.user_id = ? AND d.user_id = ? AND d.indexing_status = 'indexed' AND c.document_id = ?`
    : `SELECT c.id, c.document_id, d.original_filename, d.detected_format, c.source_location, c.location_index, c.content, c.token_estimate, c.embedding_json, c.tf_vector_json
       FROM document_chunks c
       JOIN documents d ON d.id = c.document_id
       WHERE c.user_id = ? AND d.user_id = ? AND d.indexing_status = 'indexed'`;

  const rows = (params.scopedDocumentId
    ? db.prepare(sql).all(params.userId, params.userId, params.scopedDocumentId)
    : db.prepare(sql).all(params.userId, params.userId)) as Array<{
      id: string;
      document_id: string;
      original_filename: string;
      detected_format: string;
      source_location: string;
      location_index: number;
      content: string;
      token_estimate: number;
      embedding_json: string | null;
      tf_vector_json: string;
    }>;

  const cleanQuery = params.query.trim();
  const queryTf = buildTermFrequencyVector(cleanQuery);
  const queryKeywords = Object.keys(queryTf).filter((k) => !QUERY_STOPWORDS.has(k));
  const effectiveKeywords = queryKeywords.length > 0 ? queryKeywords : Object.keys(queryTf);
  const queryEmbedding = await tryGetQueryEmbedding(cleanQuery, params.ollamaBaseUrl, params.embeddingModel);
  const lowerQuery = cleanQuery.toLowerCase();

  const scored: RetrievedChunk[] = [];
  const injectionFindings: Array<{ documentName: string; sourceLocation: string; patterns: string[] }> = [];

  for (const row of rows) {
    let tf: Record<string, number> = {};
    try {
      tf = JSON.parse(row.tf_vector_json) as Record<string, number>;
    } catch {
      tf = buildTermFrequencyVector(row.content);
    }

    const sparseScore = cosineSimilaritySparse(queryTf, tf);
    const lowerContent = row.content.toLowerCase();

    let keywordHits = 0;
    for (const kw of effectiveKeywords) {
      if (lowerContent.includes(kw)) keywordHits++;
    }
    const coverage = effectiveKeywords.length > 0 ? keywordHits / effectiveKeywords.length : 0;
    const exactPhraseBonus = lowerQuery.length >= 6 && lowerContent.includes(lowerQuery) ? 0.35 : 0;
    const lexicalScore = Math.min(1, sparseScore * 0.55 + coverage * 0.45 + exactPhraseBonus);

    let semanticScore = 0;
    if (queryEmbedding && row.embedding_json) {
      try {
        const chunkEmb = JSON.parse(row.embedding_json) as number[];
        semanticScore = Math.max(0, cosineSimilarityDense(queryEmbedding, chunkEmb));
      } catch {
        semanticScore = 0;
      }
    }

    const combinedScore = queryEmbedding && semanticScore > 0
      ? lexicalScore * 0.5 + semanticScore * 0.5
      : lexicalScore;

    // Require genuine keyword/semantic match above threshold
    if (combinedScore < 0.08 && keywordHits === 0) continue;

    const inj = detectPromptInjection(row.content);
    if (inj.detected) {
      injectionFindings.push({
        documentName: row.original_filename,
        sourceLocation: row.source_location,
        patterns: inj.matchedPatterns,
      });
    }

    scored.push({
      chunkId: row.id,
      documentId: row.document_id,
      documentName: row.original_filename,
      detectedFormat: row.detected_format,
      sourceLocation: row.source_location,
      locationIndex: row.location_index,
      content: row.content,
      sanitizedContent: sanitizeUntrustedTextForPrompt(row.content),
      score: Number(combinedScore.toFixed(4)),
      lexicalScore: Number(lexicalScore.toFixed(4)),
      semanticScore: Number(semanticScore.toFixed(4)),
      tokenEstimate: row.token_estimate || estimateTokens(row.content),
      injectionWarning: inj.matchedPatterns,
    });
  }

  // Rerank: promote top chunks while encouraging multi-document coverage for contradiction detection
  scored.sort((a, b) => b.score - a.score);
  const topK = Math.max(1, Math.min(16, params.topK ?? 8));
  const maxContextTokens = Math.max(1200, Math.floor((params.contextWindow ?? 8192) * 0.55));

  const selected: RetrievedChunk[] = [];
  const perDocCount = new Map<string, number>();
  let usedTokens = 0;
  let truncatedChunks = 0;

  // First pass: allow at most 3 chunks per document to preserve cross-doc diversity
  for (const cand of scored) {
    if (selected.length >= topK) break;
    const dc = perDocCount.get(cand.documentId) || 0;
    if (dc >= 3 && scored.length > topK) continue;
    if (usedTokens + cand.tokenEstimate > maxContextTokens) {
      truncatedChunks++;
      continue;
    }
    selected.push(cand);
    perDocCount.set(cand.documentId, dc + 1);
    usedTokens += cand.tokenEstimate;
  }

  // Second pass if slots remain
  if (selected.length < topK) {
    const selectedIds = new Set(selected.map((s) => s.chunkId));
    for (const cand of scored) {
      if (selected.length >= topK) break;
      if (selectedIds.has(cand.chunkId)) continue;
      if (usedTokens + cand.tokenEstimate > maxContextTokens) {
        truncatedChunks++;
        continue;
      }
      selected.push(cand);
      usedTokens += cand.tokenEstimate;
    }
  }

  const contradictions = detectCrossDocumentContradictions(selected);

  return {
    chunks: selected,
    contradictions,
    promptInjectionDetected: injectionFindings.length > 0,
    injectionFindings,
    totalIndexedDocs: docCountRow.cnt,
    totalCandidateChunks: scored.length,
    contextTokensUsed: usedTokens,
    truncatedChunks,
  };
}
