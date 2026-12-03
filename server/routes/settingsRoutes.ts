import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import db from '../db/database.ts';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.ts';
import { executeAllEvaluationTasks } from '../services/evaluationRunner.ts';
import {
  checkOllamaHealth,
  getTodayTokenUsage,
  testOllamaConnectivityAndGeneration,
} from '../services/ollamaGateway.ts';
import { recordAuditLog, validateOllamaUrl } from '../services/security.ts';

const router = Router();
router.use(requireAuth);

const SettingsUpdateSchema = z.object({
  workspace_name: z.string().trim().min(1).max(80).optional(),
  language: z.enum(['en', 'es', 'fr', 'de']).optional(),
  default_page: z.enum(['dashboard', 'documents', 'chat', 'graph', 'settings']).optional(),
  ollama_base_url: z.string().trim().min(1).max(250).optional(),
  primary_model: z.string().trim().min(1).max(100).optional(),
  verification_model: z.string().trim().min(1).max(100).optional(),
  fallback_model: z.string().trim().min(1).max(100).optional(),
  embedding_model: z.string().trim().min(1).max(100).optional(),
  temperature: z.number().min(0).max(1.5).optional(),
  max_tokens: z.number().int().min(128).max(8192).optional(),
  context_window: z.number().int().min(2048).max(32768).optional(),
  max_upload_mb: z.number().int().min(1).max(50).optional(),
  ocr_enabled: z.boolean().optional(),
  chunk_size: z.number().int().min(250).max(2500).optional(),
  chunk_overlap: z.number().int().min(0).max(800).optional(),
  retrieval_top_k: z.number().int().min(1).max(16).optional(),
  token_budget_daily: z.number().int().min(1000).max(10_000_000).optional(),
  graph_layout: z.enum(['force', 'hierarchical', 'radial']).optional(),
  graph_show_concepts: z.boolean().optional(),
  graph_show_entities: z.boolean().optional(),
  graph_show_topics: z.boolean().optional(),
  graph_animate: z.boolean().optional(),
  notify_upload: z.boolean().optional(),
  notify_processing: z.boolean().optional(),
  notify_errors: z.boolean().optional(),
  theme: z.enum(['light', 'dark', 'system']).optional(),
  show_verification_panel: z.boolean().optional(),
  strict_grounding: z.boolean().optional(),
});

function formatSettingsRow(row: Record<string, unknown>) {
  return {
    ...row,
    ocr_enabled: Boolean(row.ocr_enabled),
    graph_show_concepts: Boolean(row.graph_show_concepts),
    graph_show_entities: Boolean(row.graph_show_entities),
    graph_show_topics: Boolean(row.graph_show_topics),
    graph_animate: Boolean(row.graph_animate),
    notify_upload: Boolean(row.notify_upload),
    notify_processing: Boolean(row.notify_processing),
    notify_errors: Boolean(row.notify_errors),
    show_verification_panel: Boolean(row.show_verification_panel),
    strict_grounding: Boolean(row.strict_grounding),
  };
}

router.get('/', (req: AuthenticatedRequest, res) => {
  const userId = req.user!.id;
  const row = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(userId) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: 'Settings record not found' });
    return;
  }

  const promptVersions = db.prepare('SELECT id, name, version, stage, schema_name, created_at FROM prompt_versions').all();
  const recentExecutions = db.prepare(`
    SELECT id, workflow_id, stage, model_name, prompt_version, duration_ms, prompt_tokens,
           completion_tokens, token_source, validation_outcome, error_message, created_at
    FROM model_executions
    WHERE user_id = ?
    ORDER BY created_at DESC
    LIMIT 25
  `).all(userId);
  const recentAuditLogs = db.prepare(`
    SELECT id, workflow_id, action, entity_type, entity_id, status, details_json, created_at
    FROM audit_logs
    WHERE user_id = ?
    ORDER BY created_at DESC
    LIMIT 30
  `).all(userId);
  const evaluationRuns = db.prepare(`
    SELECT task_number, task_name, test_input, expected_behavior, actual_behavior, status, explanation,
           backend_evidence_json, db_evidence_json, executed_at
    FROM evaluation_runs
    WHERE user_id = ?
    ORDER BY task_number ASC
  `).all(userId);

  res.json({
    settings: formatSettingsRow(row),
    todayTokenUsage: getTodayTokenUsage(userId),
    promptVersions,
    recentExecutions,
    recentAuditLogs,
    evaluationRuns,
  });
});

router.put('/', (req: AuthenticatedRequest, res) => {
  const parsed = SettingsUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid settings payload' });
    return;
  }

  const data = { ...parsed.data };
  if (data.ollama_base_url) {
    const check = validateOllamaUrl(data.ollama_base_url);
    if (!check.valid || !check.normalized) {
      res.status(400).json({ error: check.error || 'Invalid Ollama URL' });
      return;
    }
    data.ollama_base_url = check.normalized;
  }

  interface SettingsDbRow {
    workspace_name: string;
    language: string;
    default_page: string;
    ollama_base_url: string;
    primary_model: string;
    verification_model: string;
    fallback_model: string;
    embedding_model: string;
    temperature: number;
    max_tokens: number;
    context_window: number;
    max_upload_mb: number;
    ocr_enabled: number;
    chunk_size: number;
    chunk_overlap: number;
    retrieval_top_k: number;
    token_budget_daily: number;
    graph_layout: string;
    graph_show_concepts: number;
    graph_show_entities: number;
    graph_show_topics: number;
    graph_animate: number;
    notify_upload: number;
    notify_processing: number;
    notify_errors: number;
    theme: string;
    show_verification_panel: number;
    strict_grounding: number;
  }

  const existing = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(req.user!.id) as unknown as SettingsDbRow;
  const merged = {
    workspace_name: data.workspace_name ?? existing.workspace_name,
    language: data.language ?? existing.language,
    default_page: data.default_page ?? existing.default_page,
    ollama_base_url: data.ollama_base_url ?? existing.ollama_base_url,
    primary_model: data.primary_model ?? existing.primary_model,
    verification_model: data.verification_model ?? existing.verification_model,
    fallback_model: data.fallback_model ?? existing.fallback_model,
    embedding_model: data.embedding_model ?? existing.embedding_model,
    temperature: data.temperature ?? existing.temperature,
    max_tokens: data.max_tokens ?? existing.max_tokens,
    context_window: data.context_window ?? existing.context_window,
    max_upload_mb: data.max_upload_mb ?? existing.max_upload_mb,
    ocr_enabled: data.ocr_enabled !== undefined ? (data.ocr_enabled ? 1 : 0) : existing.ocr_enabled,
    chunk_size: data.chunk_size ?? existing.chunk_size,
    chunk_overlap: data.chunk_overlap ?? existing.chunk_overlap,
    retrieval_top_k: data.retrieval_top_k ?? existing.retrieval_top_k,
    token_budget_daily: data.token_budget_daily ?? existing.token_budget_daily,
    graph_layout: data.graph_layout ?? existing.graph_layout,
    graph_show_concepts: data.graph_show_concepts !== undefined ? (data.graph_show_concepts ? 1 : 0) : existing.graph_show_concepts,
    graph_show_entities: data.graph_show_entities !== undefined ? (data.graph_show_entities ? 1 : 0) : existing.graph_show_entities,
    graph_show_topics: data.graph_show_topics !== undefined ? (data.graph_show_topics ? 1 : 0) : existing.graph_show_topics,
    graph_animate: data.graph_animate !== undefined ? (data.graph_animate ? 1 : 0) : existing.graph_animate,
    notify_upload: data.notify_upload !== undefined ? (data.notify_upload ? 1 : 0) : existing.notify_upload,
    notify_processing: data.notify_processing !== undefined ? (data.notify_processing ? 1 : 0) : existing.notify_processing,
    notify_errors: data.notify_errors !== undefined ? (data.notify_errors ? 1 : 0) : existing.notify_errors,
    theme: data.theme ?? existing.theme,
    show_verification_panel: data.show_verification_panel !== undefined ? (data.show_verification_panel ? 1 : 0) : existing.show_verification_panel,
    strict_grounding: data.strict_grounding !== undefined ? (data.strict_grounding ? 1 : 0) : existing.strict_grounding,
  };

  db.prepare(`
    UPDATE user_settings SET
      workspace_name = ?, language = ?, default_page = ?, ollama_base_url = ?,
      primary_model = ?, verification_model = ?, fallback_model = ?, embedding_model = ?,
      temperature = ?, max_tokens = ?, context_window = ?, max_upload_mb = ?, ocr_enabled = ?,
      chunk_size = ?, chunk_overlap = ?, retrieval_top_k = ?, token_budget_daily = ?,
      graph_layout = ?, graph_show_concepts = ?, graph_show_entities = ?, graph_show_topics = ?, graph_animate = ?,
      notify_upload = ?, notify_processing = ?, notify_errors = ?, theme = ?,
      show_verification_panel = ?, strict_grounding = ?, updated_at = datetime('now')
    WHERE user_id = ?
  `).run(
    merged.workspace_name,
    merged.language,
    merged.default_page,
    merged.ollama_base_url,
    merged.primary_model,
    merged.verification_model,
    merged.fallback_model,
    merged.embedding_model,
    merged.temperature,
    merged.max_tokens,
    merged.context_window,
    merged.max_upload_mb,
    merged.ocr_enabled,
    merged.chunk_size,
    merged.chunk_overlap,
    merged.retrieval_top_k,
    merged.token_budget_daily,
    merged.graph_layout,
    merged.graph_show_concepts,
    merged.graph_show_entities,
    merged.graph_show_topics,
    merged.graph_animate,
    merged.notify_upload,
    merged.notify_processing,
    merged.notify_errors,
    merged.theme,
    merged.show_verification_panel,
    merged.strict_grounding,
    req.user!.id
  );

  recordAuditLog({
    userId: req.user!.id,
    workflowId: `wf_${crypto.randomUUID()}`,
    action: 'settings_updated',
    entityType: 'user_settings',
    entityId: req.user!.id,
    status: 'success',
    ipAddress: req.ip || null,
  });

  const updated = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(req.user!.id) as Record<string, unknown>;
  res.json({ settings: formatSettingsRow(updated) });
});

router.post('/reset', (req: AuthenticatedRequest, res) => {
  db.prepare('DELETE FROM user_settings WHERE user_id = ?').run(req.user!.id);
  db.prepare(`
    INSERT INTO user_settings (user_id, ollama_base_url, primary_model, verification_model, fallback_model)
    VALUES (?, ?, 'llama3.2:3b', 'qwen2.5:3b', 'gemma3:4b')
  `).run(
    req.user!.id,
    process.env.OLLAMA_BASE_URL || 'http://localhost:11434'
  );
  recordAuditLog({
    userId: req.user!.id,
    workflowId: `wf_${crypto.randomUUID()}`,
    action: 'settings_reset',
    entityType: 'user_settings',
    entityId: req.user!.id,
    status: 'success',
    ipAddress: req.ip || null,
  });
  const updated = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(req.user!.id) as Record<string, unknown>;
  res.json({ settings: formatSettingsRow(updated) });
});

router.get('/ollama-health', async (req: AuthenticatedRequest, res) => {
  const row = db.prepare('SELECT ollama_base_url, primary_model, verification_model, fallback_model, embedding_model FROM user_settings WHERE user_id = ?').get(req.user!.id) as {
    ollama_base_url: string;
    primary_model: string;
    verification_model: string;
    fallback_model: string;
    embedding_model: string;
  };
  const targetUrl = String(req.query.baseUrl || row.ollama_base_url);
  const configuredModels = {
    primary: String(req.query.primary || row.primary_model),
    verification: String(req.query.verification || row.verification_model),
    fallback: String(req.query.fallback || row.fallback_model),
    embedding: String(req.query.embedding || row.embedding_model),
  };

  const report = await checkOllamaHealth(targetUrl, {
    configuredModels,
    requestHost: req.headers.host,
    userId: req.user!.id,
    logFailureAudit: req.query.manual === '1',
  });

  res.json(report);
});

const OllamaTestSchema = z.object({
  baseUrl: z.string().trim().min(1).max(250).optional(),
  primary_model: z.string().trim().min(1).max(100).optional(),
  verification_model: z.string().trim().min(1).max(100).optional(),
  fallback_model: z.string().trim().min(1).max(100).optional(),
  embedding_model: z.string().trim().min(1).max(100).optional(),
});

router.post('/ollama-test', async (req: AuthenticatedRequest, res) => {
  const parsed = OllamaTestSchema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid test payload' });
    return;
  }

  const row = db.prepare('SELECT ollama_base_url, primary_model, verification_model, fallback_model, embedding_model FROM user_settings WHERE user_id = ?').get(req.user!.id) as {
    ollama_base_url: string;
    primary_model: string;
    verification_model: string;
    fallback_model: string;
    embedding_model: string;
  };

  const result = await testOllamaConnectivityAndGeneration({
    baseUrl: parsed.data.baseUrl || row.ollama_base_url,
    configuredModels: {
      primary: parsed.data.primary_model || row.primary_model,
      verification: parsed.data.verification_model || row.verification_model,
      fallback: parsed.data.fallback_model || row.fallback_model,
      embedding: parsed.data.embedding_model || row.embedding_model,
    },
    requestHost: req.headers.host,
    userId: req.user!.id,
  });

  res.json(result);
});

router.post('/run-evaluation', async (req: AuthenticatedRequest, res) => {
  const results = await executeAllEvaluationTasks(req.user!.id);
  recordAuditLog({
    userId: req.user!.id,
    workflowId: `wf_${crypto.randomUUID()}`,
    action: 'ca4_evaluation_executed',
    entityType: 'evaluation',
    status: 'success',
    details: { passed: results.filter((r) => r.status === 'PASS').length, total: results.length },
    ipAddress: req.ip || null,
  });
  res.json({ results });
});

export default router;
