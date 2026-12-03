import { Router } from 'express';
import db from '../db/database.ts';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.ts';

const router = Router();
router.use(requireAuth);

router.get('/summary', (req: AuthenticatedRequest, res) => {
  const userId = req.user!.id;

  const docStats = db.prepare(`
    SELECT
      COUNT(*) AS total_documents,
      COALESCE(SUM(file_size), 0) AS storage_used_bytes,
      COALESCE(SUM(CASE WHEN indexing_status = 'indexed' THEN 1 ELSE 0 END), 0) AS indexed_documents
    FROM documents
    WHERE user_id = ?
  `).get(userId) as { total_documents: number; storage_used_bytes: number; indexed_documents: number };

  const convStats = db.prepare(`
    SELECT COUNT(*) AS total_conversations
    FROM conversations
    WHERE user_id = ?
  `).get(userId) as { total_conversations: number };

  const queryStats = db.prepare(`
    SELECT COUNT(*) AS ai_queries
    FROM messages
    WHERE user_id = ? AND role = 'user'
  `).get(userId) as { ai_queries: number };

  const recentDocuments = db.prepare(`
    SELECT id, original_filename, detected_format, file_size, page_count, processing_status, processing_stage, ocr_progress, extraction_status, indexing_status, uploaded_at
    FROM documents
    WHERE user_id = ?
    ORDER BY uploaded_at DESC
    LIMIT 5
  `).all(userId);

  const recentConversations = db.prepare(`
    SELECT c.id, c.title, c.updated_at,
           (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
    FROM conversations c
    WHERE c.user_id = ?
    ORDER BY c.updated_at DESC
    LIMIT 5
  `).all(userId);

  const recentActivity = db.prepare(`
    SELECT id, action, entity_type, entity_id, status, details_json, created_at
    FROM audit_logs
    WHERE user_id = ?
    ORDER BY created_at DESC
    LIMIT 8
  `).all(userId);

  res.json({
    stats: {
      totalDocuments: docStats.total_documents,
      indexedDocuments: docStats.indexed_documents,
      totalConversations: convStats.total_conversations,
      storageUsedBytes: docStats.storage_used_bytes,
      aiQueries: queryStats.ai_queries,
    },
    recentDocuments,
    recentConversations,
    recentActivity,
  });
});

router.get('/search', (req: AuthenticatedRequest, res) => {
  const userId = req.user!.id;
  const q = String(req.query.q || '').trim();
  if (!q) {
    res.json({ documents: [], conversations: [] });
    return;
  }

  const pattern = `%${q}%`;
  const documents = db.prepare(`
    SELECT id, original_filename, detected_format, file_size, processing_status, uploaded_at
    FROM documents
    WHERE user_id = ? AND original_filename LIKE ?
    ORDER BY uploaded_at DESC
    LIMIT 10
  `).all(userId, pattern);

  const conversations = db.prepare(`
    SELECT DISTINCT c.id, c.title, c.updated_at
    FROM conversations c
    LEFT JOIN messages m ON m.conversation_id = c.id
    WHERE c.user_id = ? AND (c.title LIKE ? OR m.content LIKE ?)
    ORDER BY c.updated_at DESC
    LIMIT 10
  `).all(userId, pattern, pattern);

  res.json({ documents, conversations });
});

export default router;
