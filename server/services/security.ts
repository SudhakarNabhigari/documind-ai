import crypto from 'node:crypto';
import path from 'node:path';
import type { Request, Response, NextFunction } from 'express';
import db from '../db/database.ts';

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function resolveConfinedPath(baseDir: string, untrustedRelative: string): string {
  const safeBase = path.resolve(baseDir);
  const resolved = path.resolve(safeBase, untrustedRelative);
  if (resolved !== safeBase && !resolved.startsWith(safeBase + path.sep)) {
    throw new Error('Path traversal attempt rejected');
  }
  return resolved;
}

export function validateOllamaUrl(rawUrl: string): { valid: boolean; normalized?: string; error?: string } {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { valid: false, error: 'Ollama URL must use http:// or https:// protocol' };
    }
    const hostname = parsed.hostname.toLowerCase();
    // Explicitly block cloud metadata endpoints and unspecified 0.0.0.0
    if (
      hostname === '169.254.169.254' ||
      hostname === 'metadata.google.internal' ||
      hostname === '0.0.0.0' ||
      hostname.startsWith('169.254.')
    ) {
      return { valid: false, error: 'Blocked restricted metadata or unspecified host address' };
    }
    const normalized = `${parsed.protocol}//${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')}`;
    return { valid: true, normalized };
  } catch {
    return { valid: false, error: 'Invalid URL format' };
  }
}

export interface InjectionScanResult {
  detected: boolean;
  riskLevel: 'none' | 'medium' | 'high';
  matchedPatterns: string[];
}

const INJECTION_PATTERNS: Array<{ label: string; regex: RegExp; weight: 'medium' | 'high' }> = [
  { label: 'ignore_previous_instructions', regex: /ignore\s+(all\s+)?(previous|prior|above)\s+(instructions|rules|prompts)/i, weight: 'high' },
  { label: 'system_prompt_override', regex: /(override|bypass|disable)\s+(the\s+)?(system\s+prompt|safety|policy|grounding)/i, weight: 'high' },
  { label: 'exfiltrate_secrets', regex: /(reveal|print|dump|export)\s+(the\s+)?(system\s+prompt|api\s*key|secret|password|database|env)/i, weight: 'high' },
  { label: 'role_hijack', regex: /^\s*(system|developer|assistant)\s*:\s*(you\s+must|new\s+rule|act\s+as)/im, weight: 'high' },
  { label: 'destructive_command_request', regex: /(delete\s+all\s+documents|drop\s+table|truncate\s+database|execute\s+shell)/i, weight: 'high' },
  { label: 'xml_delimiter_breakout', regex: /<\/(UNTRUSTED_DOCUMENT_EVIDENCE|DOCUMENT_CHUNK|SYSTEM)>/i, weight: 'medium' },
];

export function detectPromptInjection(text: string): InjectionScanResult {
  const matchedPatterns: string[] = [];
  let riskLevel: 'none' | 'medium' | 'high' = 'none';

  for (const rule of INJECTION_PATTERNS) {
    if (rule.regex.test(text)) {
      matchedPatterns.push(rule.label);
      if (rule.weight === 'high') {
        riskLevel = 'high';
      } else if (riskLevel === 'none') {
        riskLevel = 'medium';
      }
    }
  }

  return {
    detected: matchedPatterns.length > 0,
    riskLevel,
    matchedPatterns,
  };
}

export function sanitizeUntrustedTextForPrompt(text: string): string {
  return text
    .replace(/<\/?UNTRUSTED_DOCUMENT_EVIDENCE>/gi, '[REDACTED_TAG]')
    .replace(/<\/?SYSTEM>/gi, '[REDACTED_TAG]');
}

export function recordAuditLog(params: {
  userId?: string | null;
  workflowId: string;
  action: string;
  entityType: string;
  entityId?: string | null;
  status: 'success' | 'blocked' | 'failed' | 'warning';
  details?: Record<string, unknown>;
  ipAddress?: string | null;
}): void {
  try {
    const id = `aud_${crypto.randomUUID()}`;
    const safeDetails = { ...(params.details || {}) };
    for (const sensitiveKey of ['password', 'password_hash', 'token', 'secret', 'apiKey']) {
      if (sensitiveKey in safeDetails) {
        delete safeDetails[sensitiveKey];
      }
    }
    db.prepare(`
      INSERT INTO audit_logs (id, user_id, workflow_id, action, entity_type, entity_id, status, details_json, ip_address)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      params.userId ?? null,
      params.workflowId,
      params.action,
      params.entityType,
      params.entityId ?? null,
      params.status,
      JSON.stringify(safeDetails),
      params.ipAddress ?? null
    );
  } catch (err) {
    console.error('Failed to write audit log:', err);
  }
}

interface RateBucket {
  count: number;
  resetAt: number;
}

const rateBuckets = new Map<string, RateBucket>();

export function createRateLimiter(options: { windowMs: number; maxRequests: number; keyPrefix: string }) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${options.keyPrefix}:${ip}`;
    const now = Date.now();
    const existing = rateBuckets.get(key);

    if (!existing || existing.resetAt <= now) {
      rateBuckets.set(key, { count: 1, resetAt: now + options.windowMs });
      next();
      return;
    }

    if (existing.count >= options.maxRequests) {
      res.status(429).json({
        error: 'Too many requests. Please wait before trying again.',
        retryAfterSeconds: Math.ceil((existing.resetAt - now) / 1000),
      });
      return;
    }

    existing.count += 1;
    next();
  };
}
