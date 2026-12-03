import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import db from '../db/database.ts';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.ts';
import { runMultiModelDocumentQA } from '../services/ollamaGateway.ts';
import { retrieveHybridEvidence } from '../services/ragEngine.ts';
import { createRateLimiter, recordAuditLog } from '../services/security.ts';

const router = Router();
router.use(requireAuth);

const chatLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 30, keyPrefix: 'chat' });

const CreateConvSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  scopedDocumentId: z.string().trim().nullable().optional(),
});

const RenameConvSchema = z.object({
  title: z.string().trim().min(1, 'Conversation title cannot be empty').max(120),
});

const AskSchema = z.object({
  query: z.string().trim().min(1, 'Question cannot be empty').max(4000),
  scopedDocumentId: z.string().trim().nullable().optional(),
});

router.get('/conversations', (req: AuthenticatedRequest, res) => {
  const rows = db.prepare(`
    SELECT c.id, c.title, c.scoped_document_id, d.original_filename AS scoped_document_name,
           c.created_at, c.updated_at,
           (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
    FROM conversations c
    LEFT JOIN documents d ON d.id = c.scoped_document_id
    WHERE c.user_id = ?
    ORDER BY c.updated_at DESC
  `).all(req.user!.id);
  res.json({ conversations: rows });
});

router.post('/conversations', (req: AuthenticatedRequest, res) => {
  const parsed = CreateConvSchema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid conversation payload' });
    return;
  }

  let scopedId: string | null = parsed.data.scopedDocumentId || null;
  let title = parsed.data.title || 'New Document Analysis';

  if (scopedId) {
    const doc = db.prepare('SELECT id, original_filename FROM documents WHERE id = ? AND user_id = ?').get(scopedId, req.user!.id) as { id: string; original_filename: string } | undefined;
    if (!doc) {
      res.status(404).json({ error: 'Scoped document not found' });
      return;
    }
    if (!parsed.data.title) {
      title = `Chat: ${doc.original_filename}`.slice(0, 120);
    }
  }

  const id = `conv_${crypto.randomUUID()}`;
  db.prepare(`
    INSERT INTO conversations (id, user_id, title, scoped_document_id)
    VALUES (?, ?, ?, ?)
  `).run(id, req.user!.id, title, scopedId);

  const created = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
  res.status(201).json({ conversation: created });
});

router.patch('/conversations/:id', (req: AuthenticatedRequest, res) => {
  const parsed = RenameConvSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid title' });
    return;
  }

  const info = db.prepare(`
    UPDATE conversations SET title = ?, updated_at = datetime('now')
    WHERE id = ? AND user_id = ?
  `).run(parsed.data.title, req.params.id, req.user!.id);

  if (info.changes === 0) {
    res.status(404).json({ error: 'Conversation not found' });
    return;
  }

  res.json({ ok: true, title: parsed.data.title });
});

router.delete('/conversations/:id', (req: AuthenticatedRequest, res) => {
  const info = db.prepare('DELETE FROM conversations WHERE id = ? AND user_id = ?').run(req.params.id, req.user!.id);
  if (info.changes === 0) {
    res.status(404).json({ error: 'Conversation not found' });
    return;
  }
  recordAuditLog({
    userId: req.user!.id,
    workflowId: `wf_${crypto.randomUUID()}`,
    action: 'conversation_deleted',
    entityType: 'conversation',
    entityId: req.params.id,
    status: 'success',
    ipAddress: req.ip || null,
  });
  res.json({ ok: true });
});

router.get('/conversations/:id/messages', (req: AuthenticatedRequest, res) => {
  const conv = db.prepare('SELECT id, title, scoped_document_id FROM conversations WHERE id = ? AND user_id = ?').get(req.params.id, req.user!.id);
  if (!conv) {
    res.status(404).json({ error: 'Conversation not found' });
    return;
  }

  const messages = db.prepare(`
    SELECT id, role, content, verification_status, agreement_status, model_used, prompt_version,
           duration_ms, prompt_tokens_est, completion_tokens_est, is_abstained, error_message, created_at
    FROM messages
    WHERE conversation_id = ? AND user_id = ?
    ORDER BY created_at ASC
  `).all(req.params.id, req.user!.id) as Array<Record<string, unknown>>;

  const enriched = messages.map((msg) => {
    if (msg.role !== 'assistant') return msg;
    const citations = db.prepare(`
      SELECT id, document_id, document_name, source_location, location_index, excerpt, relevance_score, fact_type
      FROM citations
      WHERE message_id = ?
    `).all(msg.id as string);
    const verification = db.prepare(`
      SELECT primary_model, verification_model, fallback_model, primary_summary, verification_summary,
             agreement_status, verification_status, discrepancies_json, extracted_facts_json, fallback_used
      FROM verification_results
      WHERE message_id = ?
    `).get(msg.id as string) as Record<string, unknown> | undefined;

    return {
      ...msg,
      citations,
      verification: verification
        ? {
            ...verification,
            discrepancies: safeJsonParse(verification.discrepancies_json as string, []),
            extracted_facts: safeJsonParse(verification.extracted_facts_json as string, []),
          }
        : null,
    };
  });

  res.json({ conversation: conv, messages: enriched });
});

async function executeAndPersistChatTurn(params: {
  userId: string;
  conversationId: string;
  query: string;
  scopedDocumentId: string | null;
  skipUserInsert?: boolean;
}) {
  const settings = db.prepare(`
    SELECT ollama_base_url, primary_model, verification_model, fallback_model, embedding_model,
           temperature, max_tokens, context_window, retrieval_top_k, token_budget_daily, strict_grounding
    FROM user_settings
    WHERE user_id = ?
  `).get(params.userId) as {
    ollama_base_url: string;
    primary_model: string;
    verification_model: string;
    fallback_model: string;
    embedding_model: string;
    temperature: number;
    max_tokens: number;
    context_window: number;
    retrieval_top_k: number;
    token_budget_daily: number;
    strict_grounding: number;
  };

  if (params.scopedDocumentId) {
    const owned = db.prepare('SELECT id FROM documents WHERE id = ? AND user_id = ?').get(params.scopedDocumentId, params.userId);
    if (!owned) {
      throw new Error('Scoped document does not exist or is not owned by this account.');
    }
  }

  const recentHistoryRows = db.prepare(`
    SELECT role, content
    FROM messages
    WHERE conversation_id = ? AND user_id = ?
    ORDER BY created_at DESC
    LIMIT 4
  `).all(params.conversationId, params.userId) as Array<{ role: 'user' | 'assistant'; content: string }>;

  const conversationContext = recentHistoryRows
    .reverse()
    .map((m) => ({ role: m.role, content: m.content.slice(0, 320) }));

  const effectiveRetrievalQuery =
    conversationContext.length > 0 && params.query.trim().split(/\s+/).length <= 6
      ? `${conversationContext[conversationContext.length - 1]?.content?.slice(0, 140) || ''} ${params.query}`
      : params.query;

  const retrieval = await retrieveHybridEvidence({
    userId: params.userId,
    query: effectiveRetrievalQuery,
    scopedDocumentId: params.scopedDocumentId,
    topK: settings.retrieval_top_k,
    contextWindow: settings.context_window,
    ollamaBaseUrl: settings.ollama_base_url,
    embeddingModel: settings.embedding_model,
  });

  const qaResult = await runMultiModelDocumentQA({
    userId: params.userId,
    query: params.query,
    conversationContext,
    chunks: retrieval.chunks,
    contradictions: retrieval.contradictions,
    promptInjectionDetected: retrieval.promptInjectionDetected,
    settings,
  });

  const userMsgId = `msg_${crypto.randomUUID()}`;
  const assistantMsgId = `msg_${crypto.randomUUID()}`;

  db.exec('BEGIN;');
  try {
    if (!params.skipUserInsert) {
      db.prepare(`
        INSERT INTO messages (id, conversation_id, user_id, role, content)
        VALUES (?, ?, ?, 'user', ?)
      `).run(userMsgId, params.conversationId, params.userId, params.query);
    }

    db.prepare(`
      INSERT INTO messages (
        id, conversation_id, user_id, role, content, verification_status, agreement_status,
        model_used, prompt_version, duration_ms, prompt_tokens_est, completion_tokens_est,
        is_abstained, error_message
      ) VALUES (?, ?, ?, 'assistant', ?, ?, ?, ?, 'pv_primary_qa_v1', ?, ?, ?, ?, ?)
    `).run(
      assistantMsgId,
      params.conversationId,
      params.userId,
      qaResult.answer,
      qaResult.verificationStatus,
      qaResult.agreementStatus,
      qaResult.modelUsed,
      qaResult.durationMs,
      qaResult.promptTokensEst,
      qaResult.completionTokensEst,
      qaResult.isAbstained ? 1 : 0,
      qaResult.errorMessage || null
    );

    const insertCit = db.prepare(`
      INSERT INTO citations (id, message_id, document_id, document_name, source_location, location_index, excerpt, relevance_score, fact_type)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const cit of qaResult.citations) {
      insertCit.run(
        `cit_${crypto.randomUUID()}`,
        assistantMsgId,
        cit.document_id,
        cit.document_name,
        cit.source_location,
        cit.location_index,
        cit.excerpt,
        cit.relevance_score,
        cit.fact_type
      );
    }

    db.prepare(`
      INSERT INTO verification_results (
        id, message_id, primary_model, verification_model, fallback_model,
        primary_summary, verification_summary, agreement_status, verification_status,
        discrepancies_json, extracted_facts_json, fallback_used
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      `ver_${crypto.randomUUID()}`,
      assistantMsgId,
      qaResult.primaryModel,
      qaResult.verificationModel,
      qaResult.fallbackModel,
      qaResult.primarySummary,
      qaResult.verificationSummary,
      qaResult.agreementStatus,
      qaResult.verificationStatus,
      JSON.stringify(qaResult.discrepancies),
      JSON.stringify(qaResult.extractedFacts),
      qaResult.fallbackUsed ? 1 : 0
    );

    // Update conversation title automatically if still default
    const existingConv = db.prepare('SELECT title FROM conversations WHERE id = ?').get(params.conversationId) as { title: string } | undefined;
    if (existingConv && existingConv.title === 'New Document Analysis') {
      const autoTitle = params.query.slice(0, 68) + (params.query.length > 68 ? '...' : '');
      db.prepare("UPDATE conversations SET title = ?, updated_at = datetime('now') WHERE id = ?").run(autoTitle, params.conversationId);
    } else {
      db.prepare("UPDATE conversations SET updated_at = datetime('now') WHERE id = ?").run(params.conversationId);
    }

    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  return {
    assistantMessageId: assistantMsgId,
    retrievalMeta: {
      totalIndexedDocs: retrieval.totalIndexedDocs,
      totalCandidateChunks: retrieval.totalCandidateChunks,
      selectedChunks: retrieval.chunks.length,
      contextTokensUsed: retrieval.contextTokensUsed,
      truncatedChunks: retrieval.truncatedChunks,
      promptInjectionDetected: retrieval.promptInjectionDetected,
      injectionFindings: retrieval.injectionFindings,
    },
    qaResult,
  };
}

router.post('/conversations/:id/ask', chatLimiter, async (req: AuthenticatedRequest, res) => {
  const parsed = AskSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid query' });
    return;
  }

  const conv = db.prepare('SELECT id, scoped_document_id FROM conversations WHERE id = ? AND user_id = ?').get(req.params.id, req.user!.id) as {
    id: string;
    scoped_document_id: string | null;
  } | undefined;

  if (!conv) {
    res.status(404).json({ error: 'Conversation not found' });
    return;
  }

  try {
    const scopedId = parsed.data.scopedDocumentId !== undefined ? parsed.data.scopedDocumentId : conv.scoped_document_id;
    const outcome = await executeAndPersistChatTurn({
      userId: req.user!.id,
      conversationId: conv.id,
      query: parsed.data.query,
      scopedDocumentId: scopedId,
    });
    res.json(outcome);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Chat execution failed' });
  }
});

router.post('/messages/:id/regenerate', chatLimiter, async (req: AuthenticatedRequest, res) => {
  const assistantMsg = db.prepare(`
    SELECT id, conversation_id, created_at
    FROM messages
    WHERE id = ? AND user_id = ? AND role = 'assistant'
  `).get(req.params.id, req.user!.id) as { id: string; conversation_id: string; created_at: string } | undefined;

  if (!assistantMsg) {
    res.status(404).json({ error: 'Assistant message not found' });
    return;
  }

  const priorUserMsg = db.prepare(`
    SELECT content FROM messages
    WHERE conversation_id = ? AND user_id = ? AND role = 'user' AND created_at <= ?
    ORDER BY created_at DESC
    LIMIT 1
  `).get(assistantMsg.conversation_id, req.user!.id, assistantMsg.created_at) as { content: string } | undefined;

  if (!priorUserMsg) {
    res.status(400).json({ error: 'Could not locate original user question to regenerate.' });
    return;
  }

  const conv = db.prepare('SELECT scoped_document_id FROM conversations WHERE id = ? AND user_id = ?').get(assistantMsg.conversation_id, req.user!.id) as { scoped_document_id: string | null } | undefined;

  try {
    const outcome = await executeAndPersistChatTurn({
      userId: req.user!.id,
      conversationId: assistantMsg.conversation_id,
      query: priorUserMsg.content,
      scopedDocumentId: conv?.scoped_document_id ?? null,
      skipUserInsert: true,
    });
    res.json(outcome);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Regeneration failed' });
  }
});

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export default router;
