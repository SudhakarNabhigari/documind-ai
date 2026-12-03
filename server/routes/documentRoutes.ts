import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import * as XLSX from 'xlsx';
import db, { UPLOADS_DIR } from '../db/database.ts';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.ts';
import {
  enqueueUploadedDocument,
  retryDocumentProcessing,
} from '../services/documentProcessor.ts';
import { rebuildUserKnowledgeGraph } from '../services/knowledgeGraphBuilder.ts';
import { createRateLimiter, recordAuditLog, resolveConfinedPath } from '../services/security.ts';

const router = Router();
router.use(requireAuth);

const uploadLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 30, keyPrefix: 'upload' });

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024,
    files: 10,
  },
});

router.get('/', (req: AuthenticatedRequest, res) => {
  const userId = req.user!.id;
  const search = String(req.query.search || '').trim().toLowerCase();
  const format = String(req.query.format || 'all').trim().toLowerCase();
  const status = String(req.query.status || 'all').trim().toLowerCase();
  const sort = String(req.query.sort || 'date_desc').trim().toLowerCase();

  let orderBy = 'uploaded_at DESC';
  if (sort === 'date_asc') orderBy = 'uploaded_at ASC';
  else if (sort === 'name_asc') orderBy = 'LOWER(original_filename) ASC';
  else if (sort === 'name_desc') orderBy = 'LOWER(original_filename) DESC';
  else if (sort === 'size_desc') orderBy = 'file_size DESC';
  else if (sort === 'size_asc') orderBy = 'file_size ASC';

  const conditions: string[] = ['user_id = ?'];
  const params: Array<string> = [userId];

  if (search) {
    conditions.push('LOWER(original_filename) LIKE ?');
    params.push(`%${search}%`);
  }
  if (format && format !== 'all') {
    conditions.push('LOWER(detected_format) = ?');
    params.push(format);
  }
  if (status && status !== 'all') {
    conditions.push('LOWER(processing_status) = ?');
    params.push(status);
  }

  const rows = db.prepare(`
    SELECT id, original_filename, mime_type, detected_format, file_size, page_count,
           processing_status, processing_stage, extraction_status, indexing_status,
           ocr_used, is_scanned_pdf, ocr_progress, pages_processed, pages_failed,
           failed_pages_json, error_details, metadata_json, uploaded_at, processed_at
    FROM documents
    WHERE ${conditions.join(' AND ')}
    ORDER BY ${orderBy}
  `).all(...params);

  const formats = db.prepare(`
    SELECT DISTINCT detected_format FROM documents WHERE user_id = ? ORDER BY detected_format ASC
  `).all(userId) as Array<{ detected_format: string }>;

  res.json({
    documents: rows,
    availableFormats: formats.map((f) => f.detected_format),
  });
});

router.post('/upload', uploadLimiter, upload.array('files', 10), async (req: AuthenticatedRequest, res) => {
  const files = (req.files as Express.Multer.File[] | undefined) || [];
  if (files.length === 0) {
    res.status(400).json({ error: 'No files were attached to the upload request.' });
    return;
  }

  const results: Array<{
    filename: string;
    ok: boolean;
    documentId?: string;
    status?: string;
    processingStage?: string;
    error?: string;
  }> = [];

  for (const file of files) {
    try {
      const outcome = await enqueueUploadedDocument({
        userId: req.user!.id,
        originalFilename: path.basename(file.originalname || 'untitled'),
        mimeType: file.mimetype || 'application/octet-stream',
        buffer: file.buffer,
        ipAddress: req.ip || null,
      });

      results.push({
        filename: file.originalname,
        ok: true,
        documentId: outcome.documentId,
        status: outcome.status,
        processingStage: outcome.processingStage,
      });
    } catch (err) {
      results.push({
        filename: file.originalname,
        ok: false,
        status: 'rejected',
        error: err instanceof Error ? err.message : 'Upload validation failed',
      });
    }
  }

  const anySuccess = results.some((r) => r.ok);
  res.status(anySuccess ? 202 : 400).json({ results });
});

router.get('/:id/status', (req: AuthenticatedRequest, res) => {
  const doc = db.prepare(`
    SELECT id, original_filename, detected_format, file_size, page_count,
           processing_status, processing_stage, extraction_status, indexing_status,
           ocr_used, is_scanned_pdf, ocr_progress, pages_processed, pages_failed,
           failed_pages_json, error_details, uploaded_at, processed_at
    FROM documents
    WHERE id = ? AND user_id = ?
  `).get(req.params.id, req.user!.id);

  if (!doc) {
    res.status(404).json({ error: 'Document not found' });
    return;
  }

  res.json({ document: doc });
});

router.post('/:id/retry', async (req: AuthenticatedRequest, res) => {
  try {
    const outcome = await retryDocumentProcessing({
      documentId: String(req.params.id),
      userId: req.user!.id,
      ipAddress: req.ip || null,
    });
    res.status(202).json({
      ok: true,
      documentId: outcome.documentId,
      status: outcome.status,
      processingStage: outcome.processingStage,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to retry document processing';
    const statusCode = msg === 'Document not found' ? 404 : 400;
    res.status(statusCode).json({ error: msg });
  }
});

router.get('/:id/preview-data', async (req: AuthenticatedRequest, res) => {
  const doc = db.prepare(`
    SELECT id, user_id, original_filename, stored_filename, mime_type, detected_format,
           file_size, page_count, processing_status, processing_stage, extraction_status, indexing_status,
           ocr_used, is_scanned_pdf, ocr_progress, pages_processed, pages_failed, failed_pages_json,
           error_details, uploaded_at, processed_at
    FROM documents
    WHERE id = ? AND user_id = ?
  `).get(req.params.id, req.user!.id) as {
    id: string;
    user_id: string;
    original_filename: string;
    stored_filename: string;
    mime_type: string;
    detected_format: string;
    file_size: number;
    page_count: number;
    processing_status: string;
    processing_stage: string;
    extraction_status: string;
    indexing_status: string;
    ocr_used: number;
    is_scanned_pdf: number;
    ocr_progress: number;
    pages_processed: number;
    pages_failed: number;
    failed_pages_json: string;
    error_details: string | null;
    uploaded_at: string;
    processed_at: string | null;
  } | undefined;

  if (!doc) {
    res.status(404).json({ error: 'Document not found' });
    return;
  }

  const segments = db.prepare(`
    SELECT id, source_location, location_type, location_index, normalized_text, char_count
    FROM document_texts
    WHERE document_id = ?
    ORDER BY location_index ASC
  `).all(doc.id);

  const chunkRow = db.prepare('SELECT COUNT(*) as cnt FROM document_chunks WHERE document_id = ?').get(doc.id) as { cnt: number };

  let sheets: Array<{ name: string; rows: string[][] }> = [];
  if (['xlsx', 'xls', 'ods', 'csv'].includes(doc.detected_format)) {
    try {
      const userDir = resolveConfinedPath(UPLOADS_DIR, req.user!.id);
      const filePath = resolveConfinedPath(userDir, doc.stored_filename);
      const buf = await fs.readFile(filePath);
      const wb = XLSX.read(buf, { type: 'buffer' });
      sheets = wb.SheetNames.map((name) => {
        const ws = wb.Sheets[name];
        const rawRows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '' });
        const boundedRows = rawRows.slice(0, 200).map((r) =>
          (Array.isArray(r) ? r : []).slice(0, 25).map((cell) => String(cell ?? ''))
        );
        return { name, rows: boundedRows };
      });
    } catch {
      sheets = [];
    }
  }

  res.json({
    document: doc,
    chunkCount: chunkRow.cnt,
    segments,
    sheets,
  });
});

router.get('/:id/file', async (req: AuthenticatedRequest, res) => {
  const doc = db.prepare(`
    SELECT original_filename, stored_filename, mime_type, detected_format
    FROM documents
    WHERE id = ? AND user_id = ?
  `).get(req.params.id, req.user!.id) as {
    original_filename: string;
    stored_filename: string;
    mime_type: string;
    detected_format: string;
  } | undefined;

  if (!doc) {
    res.status(404).json({ error: 'Document not found' });
    return;
  }

  try {
    const userDir = resolveConfinedPath(UPLOADS_DIR, req.user!.id);
    const filePath = resolveConfinedPath(userDir, doc.stored_filename);
    const buf = await fs.readFile(filePath);
    const isDownload = req.query.download === '1';

    const contentTypeMap: Record<string, string> = {
      pdf: 'application/pdf',
      png: 'image/png',
      jpeg: 'image/jpeg',
      webp: 'image/webp',
      tiff: 'image/tiff',
      txt: 'text/plain; charset=utf-8',
      md: 'text/markdown; charset=utf-8',
      json: 'application/json; charset=utf-8',
      csv: 'text/csv; charset=utf-8',
    };

    const safeFilename = doc.original_filename.replace(/["\r\n]/g, '_');
    res.setHeader('Content-Type', contentTypeMap[doc.detected_format] || doc.mime_type || 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `${isDownload ? 'attachment' : 'inline'}; filename="${safeFilename}"`);
    res.send(buf);
  } catch {
    res.status(404).json({ error: 'Stored file not found on disk' });
  }
});

router.delete('/:id', async (req: AuthenticatedRequest, res) => {
  const doc = db.prepare(`
    SELECT id, original_filename, stored_filename
    FROM documents
    WHERE id = ? AND user_id = ?
  `).get(req.params.id, req.user!.id) as { id: string; original_filename: string; stored_filename: string } | undefined;

  if (!doc) {
    res.status(404).json({ error: 'Document not found' });
    return;
  }

  try {
    const userDir = resolveConfinedPath(UPLOADS_DIR, req.user!.id);
    const filePath = resolveConfinedPath(userDir, doc.stored_filename);
    await fs.unlink(filePath).catch(() => {});
  } catch {
    // Ignore file missing on disk when cleaning up DB row
  }

  db.prepare('DELETE FROM documents WHERE id = ? AND user_id = ?').run(doc.id, req.user!.id);
  rebuildUserKnowledgeGraph(req.user!.id);

  recordAuditLog({
    userId: req.user!.id,
    workflowId: `wf_${crypto.randomUUID()}`,
    action: 'document_deleted',
    entityType: 'document',
    entityId: doc.id,
    status: 'success',
    details: { filename: doc.original_filename },
    ipAddress: req.ip || null,
  });

  res.json({ ok: true });
});

export default router;
