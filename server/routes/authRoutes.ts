import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { Router } from 'express';
import { z } from 'zod';
import db, { UPLOADS_DIR } from '../db/database.ts';
import {
  createRateLimiter,
  generateSessionToken,
  hashPassword,
  hashToken,
  recordAuditLog,
  resolveConfinedPath,
  verifyPassword,
} from '../services/security.ts';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.ts';

const router = Router();
const authLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 25, keyPrefix: 'auth' });

const RegisterSchema = z.object({
  username: z.string().trim().min(3, 'Username must be at least 3 characters').max(40).regex(/^[a-zA-Z0-9_.-]+$/, 'Username may contain letters, numbers, underscores, dots, or hyphens'),
  email: z.string().trim().email('Valid email address required').max(120),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
});

const LoginSchema = z.object({
  identifier: z.string().trim().min(1, 'Username or email is required').max(120),
  password: z.string().min(1, 'Password is required').max(128),
});

const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8, 'New password must be at least 8 characters').max(128),
});

const ProfileSchema = z.object({
  username: z.string().trim().min(3).max(40).regex(/^[a-zA-Z0-9_.-]+$/),
  email: z.string().trim().email().max(120),
  avatar_url: z.string().trim().max(500).nullable().optional(),
});

function setSessionCookie(req: { secure?: boolean; headers: Record<string, unknown> }, res: { setHeader: (k: string, v: string) => void }, token: string, maxAgeSeconds: number): void {
  const isHttps = Boolean(req.secure) || req.headers['x-forwarded-proto'] === 'https';
  const parts = [
    `documind_session=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttps) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req: { secure?: boolean; headers: Record<string, unknown> }, res: { setHeader: (k: string, v: string) => void }): void {
  const isHttps = Boolean(req.secure) || req.headers['x-forwarded-proto'] === 'https';
  const parts = [
    'documind_session=',
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
  ];
  if (isHttps) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

router.post('/register', authLimiter, (req, res) => {
  const parsed = RegisterSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid registration data' });
    return;
  }

  const { username, email, password } = parsed.data;
  const emailLower = email.toLowerCase();

  const existing = db
    .prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)')
    .get(username, emailLower) as { id: string } | undefined;

  if (existing) {
    res.status(409).json({ error: 'An account with this username or email already exists.' });
    return;
  }

  const userId = `usr_${crypto.randomUUID()}`;
  const passwordHash = hashPassword(password);
  const token = generateSessionToken();
  const tokenHash = hashToken(token);
  const sessionId = `ses_${crypto.randomUUID()}`;
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

  db.exec('BEGIN;');
  try {
    db.prepare(`
      INSERT INTO users (id, username, email, password_hash, role)
      VALUES (?, ?, ?, ?, 'user')
    `).run(userId, username, emailLower, passwordHash);

    db.prepare(`
      INSERT INTO user_settings (user_id, ollama_base_url, primary_model, verification_model, fallback_model)
      VALUES (?, ?, 'llama3.2:3b', 'qwen2.5:3b', 'gemma3:4b')
    `).run(userId, process.env.OLLAMA_BASE_URL || 'http://localhost:11434');

    db.prepare(`
      INSERT INTO sessions (id, user_id, token_hash, user_agent, ip_address, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(sessionId, userId, tokenHash, req.headers['user-agent'] || null, req.ip || null, expiresAt);

    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    console.error('Register transaction failed:', err);
    res.status(500).json({ error: 'Could not create account' });
    return;
  }

  recordAuditLog({
    userId,
    workflowId: `wf_${crypto.randomUUID()}`,
    action: 'user_register',
    entityType: 'user',
    entityId: userId,
    status: 'success',
    details: { username },
    ipAddress: req.ip || null,
  });

  setSessionCookie(req, res, token, 7 * 24 * 60 * 60);
  res.status(201).json({
    token,
    user: { id: userId, username, email: emailLower, role: 'user', avatar_url: null },
  });
});

router.post('/login', authLimiter, (req, res) => {
  const parsed = LoginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid credentials' });
    return;
  }

  const { identifier, password } = parsed.data;
  const user = db.prepare(`
    SELECT id, username, email, password_hash, role, avatar_url
    FROM users
    WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)
  `).get(identifier, identifier) as {
    id: string;
    username: string;
    email: string;
    password_hash: string;
    role: string;
    avatar_url: string | null;
  } | undefined;

  if (!user || !verifyPassword(password, user.password_hash)) {
    recordAuditLog({
      userId: user?.id ?? null,
      workflowId: `wf_${crypto.randomUUID()}`,
      action: 'user_login',
      entityType: 'session',
      status: 'failed',
      details: { identifier },
      ipAddress: req.ip || null,
    });
    res.status(401).json({ error: 'Invalid username/email or password' });
    return;
  }

  const token = generateSessionToken();
  const tokenHash = hashToken(token);
  const sessionId = `ses_${crypto.randomUUID()}`;
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

  db.prepare(`
    INSERT INTO sessions (id, user_id, token_hash, user_agent, ip_address, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(sessionId, user.id, tokenHash, req.headers['user-agent'] || null, req.ip || null, expiresAt);

  recordAuditLog({
    userId: user.id,
    workflowId: `wf_${crypto.randomUUID()}`,
    action: 'user_login',
    entityType: 'session',
    entityId: sessionId,
    status: 'success',
    ipAddress: req.ip || null,
  });

  setSessionCookie(req, res, token, 7 * 24 * 60 * 60);
  res.json({
    token,
    user: {
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role,
      avatar_url: user.avatar_url,
    },
  });
});

router.post('/logout', requireAuth, (req: AuthenticatedRequest, res) => {
  if (req.sessionId) {
    db.prepare("UPDATE sessions SET revoked_at = datetime('now') WHERE id = ?").run(req.sessionId);
  }
  recordAuditLog({
    userId: req.user?.id,
    workflowId: `wf_${crypto.randomUUID()}`,
    action: 'user_logout',
    entityType: 'session',
    entityId: req.sessionId,
    status: 'success',
    ipAddress: req.ip || null,
  });
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

router.get('/me', requireAuth, (req: AuthenticatedRequest, res) => {
  res.json({ user: req.user, sessionId: req.sessionId });
});

router.get('/sessions', requireAuth, (req: AuthenticatedRequest, res) => {
  const rows = db.prepare(`
    SELECT id, user_agent, ip_address, expires_at, created_at, revoked_at
    FROM sessions
    WHERE user_id = ?
    ORDER BY created_at DESC
    LIMIT 20
  `).all(req.user!.id) as Array<{
    id: string;
    user_agent: string | null;
    ip_address: string | null;
    expires_at: string;
    created_at: string;
    revoked_at: string | null;
  }>;

  res.json({
    sessions: rows.map((s) => ({
      ...s,
      is_current: s.id === req.sessionId,
    })),
  });
});

router.post('/change-password', requireAuth, (req: AuthenticatedRequest, res) => {
  const parsed = ChangePasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid password payload' });
    return;
  }

  const user = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user!.id) as { password_hash: string } | undefined;
  if (!user || !verifyPassword(parsed.data.currentPassword, user.password_hash)) {
    res.status(400).json({ error: 'Current password is incorrect' });
    return;
  }

  const newHash = hashPassword(parsed.data.newPassword);
  db.prepare("UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?").run(newHash, req.user!.id);
  db.prepare("UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ? AND id != ?").run(req.user!.id, req.sessionId!);

  recordAuditLog({
    userId: req.user!.id,
    workflowId: `wf_${crypto.randomUUID()}`,
    action: 'change_password',
    entityType: 'user',
    entityId: req.user!.id,
    status: 'success',
    ipAddress: req.ip || null,
  });

  res.json({ ok: true, message: 'Password updated and other active sessions revoked.' });
});

router.patch('/profile', requireAuth, (req: AuthenticatedRequest, res) => {
  const parsed = ProfileSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid profile data' });
    return;
  }

  const { username, email, avatar_url } = parsed.data;
  const emailLower = email.toLowerCase();

  if (avatar_url) {
    const allowedAvatar = avatar_url.startsWith('https://') || avatar_url.startsWith('/src/assets/');
    if (!allowedAvatar) {
      res.status(400).json({ error: 'Profile photo URL must use https:// or an app asset path' });
      return;
    }
  }

  const conflict = db.prepare(`
    SELECT id FROM users
    WHERE (LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)) AND id != ?
  `).get(username, emailLower, req.user!.id) as { id: string } | undefined;

  if (conflict) {
    res.status(409).json({ error: 'Username or email is already in use by another account' });
    return;
  }

  db.prepare(`
    UPDATE users
    SET username = ?, email = ?, avatar_url = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(username, emailLower, avatar_url ?? null, req.user!.id);

  recordAuditLog({
    userId: req.user!.id,
    workflowId: `wf_${crypto.randomUUID()}`,
    action: 'update_profile',
    entityType: 'user',
    entityId: req.user!.id,
    status: 'success',
    ipAddress: req.ip || null,
  });

  res.json({
    user: {
      id: req.user!.id,
      username,
      email: emailLower,
      role: req.user!.role,
      avatar_url: avatar_url ?? null,
    },
  });
});

router.post('/sessions/:id/revoke', requireAuth, (req: AuthenticatedRequest, res) => {
  const info = db
    .prepare("UPDATE sessions SET revoked_at = datetime('now') WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
    .run(req.params.id, req.user!.id);

  if (info.changes === 0) {
    res.status(404).json({ error: 'Active session not found' });
    return;
  }

  recordAuditLog({
    userId: req.user!.id,
    workflowId: `wf_${crypto.randomUUID()}`,
    action: 'session_revoked',
    entityType: 'session',
    entityId: String(req.params.id),
    status: 'success',
    ipAddress: req.ip || null,
  });

  res.json({ ok: true });
});

router.delete('/account', requireAuth, async (req: AuthenticatedRequest, res) => {
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!password) {
    res.status(400).json({ error: 'Current password is required to delete your account' });
    return;
  }

  const user = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user!.id) as { password_hash: string } | undefined;
  if (!user || !verifyPassword(password, user.password_hash)) {
    res.status(401).json({ error: 'Password verification failed' });
    return;
  }

  try {
    const userDir = resolveConfinedPath(UPLOADS_DIR, req.user!.id);
    await fs.rm(userDir, { recursive: true, force: true }).catch(() => {});
  } catch {
    // ignore missing upload directory
  }

  db.prepare('DELETE FROM users WHERE id = ?').run(req.user!.id);
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

export default router;
