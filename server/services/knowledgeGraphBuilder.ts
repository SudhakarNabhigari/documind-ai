import crypto from 'node:crypto';
import db from '../db/database.ts';

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'have', 'were', 'been', 'will', 'would', 'could', 'should',
  'about', 'there', 'their', 'which', 'when', 'where', 'what', 'while', 'these', 'those', 'into', 'than', 'then',
  'some', 'such', 'only', 'also', 'more', 'most', 'very', 'just', 'over', 'under', 'between', 'through', 'during',
  'before', 'after', 'above', 'below', 'each', 'other', 'does', 'doing', 'done', 'being', 'having', 'because',
  'page', 'sheet', 'slide', 'section', 'document', 'file', 'text', 'data', 'using', 'used', 'based', 'including',
]);

interface ExtractedTerm {
  label: string;
  count: number;
}

function extractTopConcepts(text: string, limit = 8): ExtractedTerm[] {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOPWORDS.has(w) && !/^\d+$/.test(w));

  const unigrams = new Map<string, number>();
  const bigrams = new Map<string, number>();

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    unigrams.set(w, (unigrams.get(w) || 0) + 1);
    if (i < words.length - 1) {
      const next = words[i + 1];
      if (next.length >= 4 && !STOPWORDS.has(next)) {
        const bg = `${w} ${next}`;
        bigrams.set(bg, (bigrams.get(bg) || 0) + 1);
      }
    }
  }

  const candidates: ExtractedTerm[] = [];
  for (const [bg, count] of bigrams.entries()) {
    if (count >= 2) {
      candidates.push({ label: toTitleCase(bg), count: count * 2 });
    }
  }
  for (const [ug, count] of unigrams.entries()) {
    if (count >= 2) {
      candidates.push({ label: toTitleCase(ug), count });
    }
  }

  candidates.sort((a, b) => b.count - a.count);
  const deduped: ExtractedTerm[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    const key = c.label.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(c);
    }
    if (deduped.length >= limit) break;
  }
  return deduped;
}

function extractNamedEntities(text: string, limit = 6): string[] {
  // Match multi-word capitalized phrases or uppercase acronyms (e.g., GDPR, ISO 27001, Ollama, FastAPI)
  const matches = text.match(/\b(?:[A-Z][a-zA-Z0-9]{2,}(?:\s+[A-Z][a-zA-Z0-9]{2,}){0,2}|[A-Z]{2,}[0-9-]*)\b/g) || [];
  const counts = new Map<string, number>();
  const ignore = new Set(['THE', 'AND', 'FOR', 'NOT', 'WITH', 'THIS', 'THAT', 'FROM', 'PAGE', 'SHEET', 'SLIDE', 'NULL', 'TRUE', 'FALSE']);

  for (const raw of matches) {
    const trimmed = raw.trim();
    if (trimmed.length < 3 || ignore.has(trimmed.toUpperCase())) continue;
    if (STOPWORDS.has(trimmed.toLowerCase())) continue;
    counts.set(trimmed, (counts.get(trimmed) || 0) + 1);
  }

  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([name]) => name);
}

function inferTopics(text: string): string[] {
  const lower = text.toLowerCase();
  const topicRules: Array<{ topic: string; keywords: string[] }> = [
    { topic: 'Security & Compliance', keywords: ['security', 'auth', 'password', 'encryption', 'gdpr', 'compliance', 'policy', 'audit', 'access', 'rbac'] },
    { topic: 'Finance & Budgeting', keywords: ['revenue', 'budget', 'cost', 'expense', 'invoice', 'quarter', 'profit', 'tax', 'financial', 'pricing'] },
    { topic: 'AI & Machine Learning', keywords: ['model', 'ollama', 'embedding', 'rag', 'retrieval', 'prompt', 'llm', 'neural', 'token', 'verification'] },
    { topic: 'Engineering & Architecture', keywords: ['api', 'database', 'schema', 'server', 'architecture', 'deployment', 'pipeline', 'system', 'service', 'docker'] },
    { topic: 'Operations & HR', keywords: ['employee', 'onboarding', 'leave', 'schedule', 'workflow', 'contract', 'agreement', 'vendor', 'sla'] },
    { topic: 'Research & Analytics', keywords: ['study', 'experiment', 'metric', 'evaluation', 'hypothesis', 'analysis', 'dataset', 'benchmark'] },
  ];

  const matched: string[] = [];
  for (const rule of topicRules) {
    let hits = 0;
    for (const kw of rule.keywords) {
      if (lower.includes(kw)) hits++;
    }
    if (hits >= 2) {
      matched.push(rule.topic);
    }
  }
  return matched.slice(0, 3);
}

function toTitleCase(input: string): string {
  return input
    .split(' ')
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
    .join(' ');
}

export function rebuildUserKnowledgeGraph(userId: string): void {
  const docs = db.prepare(`
    SELECT id, original_filename, detected_format, page_count, file_size, uploaded_at
    FROM documents
    WHERE user_id = ? AND indexing_status = 'indexed'
    ORDER BY uploaded_at ASC
  `).all(userId) as Array<{
    id: string;
    original_filename: string;
    detected_format: string;
    page_count: number;
    file_size: number;
    uploaded_at: string;
  }>;

  db.exec('BEGIN;');
  try {
    db.prepare('DELETE FROM graph_edges WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM graph_nodes WHERE user_id = ?').run(userId);

    if (docs.length === 0) {
      db.exec('COMMIT;');
      return;
    }

    const insertNode = db.prepare(`
      INSERT INTO graph_nodes (id, user_id, document_id, node_type, label, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertEdge = db.prepare(`
      INSERT INTO graph_edges (id, user_id, source_node_id, target_node_id, relationship, weight, evidence_location)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    const sharedNodeMap = new Map<string, string>(); // key `${type}:${lowerLabel}` -> nodeId
    const docTermsMap = new Map<string, { docNodeId: string; terms: Set<string>; filename: string }>();

    const ensureSharedNode = (nodeType: 'concept' | 'entity' | 'topic', label: string): string => {
      const key = `${nodeType}:${label.toLowerCase()}`;
      const existing = sharedNodeMap.get(key);
      if (existing) return existing;
      const id = `gn_${nodeType}_${crypto.randomUUID().slice(0, 12)}`;
      insertNode.run(id, userId, null, nodeType, label, JSON.stringify({ category: nodeType }));
      sharedNodeMap.set(key, id);
      return id;
    };

    for (const doc of docs) {
      const chunks = db.prepare(`
        SELECT source_location, content
        FROM document_chunks
        WHERE document_id = ?
        ORDER BY chunk_index ASC
      `).all(doc.id) as Array<{ source_location: string; content: string }>;

      const combinedText = chunks.map((c) => c.content).join('\n');
      const firstLocation = chunks[0]?.source_location || 'Page 1';
      const concepts = extractTopConcepts(combinedText, 6);
      const entities = extractNamedEntities(combinedText, 5);
      const topics = inferTopics(combinedText);

      const docNodeId = `gn_doc_${doc.id}`;
      insertNode.run(
        docNodeId,
        userId,
        doc.id,
        'document',
        doc.original_filename,
        JSON.stringify({
          documentId: doc.id,
          format: doc.detected_format,
          pageCount: doc.page_count,
          fileSize: doc.file_size,
          uploadedAt: doc.uploaded_at,
          concepts: concepts.map((c) => c.label),
          entities,
          topics,
        })
      );

      const termSet = new Set<string>();

      for (const concept of concepts) {
        const conceptNodeId = ensureSharedNode('concept', concept.label);
        termSet.add(concept.label.toLowerCase());
        const matchChunk = chunks.find((c) => c.content.toLowerCase().includes(concept.label.toLowerCase()));
        insertEdge.run(
          `ge_${crypto.randomUUID().slice(0, 12)}`,
          userId,
          docNodeId,
          conceptNodeId,
          'CONTAINS_CONCEPT',
          Math.min(3, concept.count / 2),
          matchChunk?.source_location || firstLocation
        );
      }

      for (const entity of entities) {
        if (concepts.some((c) => c.label.toLowerCase() === entity.toLowerCase())) continue;
        const entityNodeId = ensureSharedNode('entity', entity);
        termSet.add(entity.toLowerCase());
        const matchChunk = chunks.find((c) => c.content.includes(entity));
        insertEdge.run(
          `ge_${crypto.randomUUID().slice(0, 12)}`,
          userId,
          docNodeId,
          entityNodeId,
          'MENTIONS_ENTITY',
          1.2,
          matchChunk?.source_location || firstLocation
        );
      }

      for (const topic of topics) {
        const topicNodeId = ensureSharedNode('topic', topic);
        insertEdge.run(
          `ge_${crypto.randomUUID().slice(0, 12)}`,
          userId,
          docNodeId,
          topicNodeId,
          'COVERS_TOPIC',
          1.5,
          firstLocation
        );
      }

      docTermsMap.set(doc.id, { docNodeId, terms: termSet, filename: doc.original_filename });
    }

    // Create direct document-to-document edges where shared concepts/entities exist
    const docList = [...docTermsMap.values()];
    for (let i = 0; i < docList.length; i++) {
      for (let j = i + 1; j < docList.length; j++) {
        const a = docList[i];
        const b = docList[j];
        const shared: string[] = [];
        for (const t of a.terms) {
          if (b.terms.has(t)) shared.push(t);
        }
        if (shared.length > 0) {
          insertEdge.run(
            `ge_${crypto.randomUUID().slice(0, 12)}`,
            userId,
            a.docNodeId,
            b.docNodeId,
            `RELATED (${shared.slice(0, 2).join(', ')})`,
            Math.min(3, 0.8 + shared.length * 0.4),
            'Cross-document overlap'
          );
        }
      }
    }

    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    console.error('Failed to rebuild knowledge graph:', err);
  }
}
