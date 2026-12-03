import type { Request, Response, NextFunction } from 'express';
import db from '../db/database.ts';
import { hashToken } from '../services/security.ts';

export interface AuthenticatedUser {
  id: string;
  username: string;
  email: string;
  role: string;
  avatar_url: string | null;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser;
  sessionId?: string;
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function extractAuthToken(req: Request): { token: string | null; viaCookie: boolean } {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return { token, viaCookie: false };
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.documind_session) {
    return { token: cookies.documind_session, viaCookie: true };
  }
  return { token: null, viaCookie: false };
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const { token, viaCookie } = extractAuthToken(req);

  if (!token) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  // CSRF defense on mutating requests when authenticated via cookie
  const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase());
  if (viaCookie && isMutation) {
    const requestedWith = req.headers['x-requested-with'];
    const origin = req.headers.origin;
    const host = (req.headers['x-forwarded-host'] || req.headers.host || '').toString().split(',')[0].trim();
    let originValid = false;
    if (origin && host) {
      try {
        originValid = new URL(origin).host === host;
      } catch {
        originValid = false;
      }
    }
    if (requestedWith !== 'DocuMind' && !originValid) {
      res.status(403).json({ error: 'Invalid request origin for authenticated mutation' });
      return;
    }
  }

  const tokenHash = hashToken(token);
  const row = db.prepare(`
    SELECT s.id AS session_id, s.expires_at, s.revoked_at,
           u.id, u.username, u.email, u.role, u.avatar_url
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(tokenHash) as {
    session_id: string;
    expires_at: string;
    revoked_at: string | null;
    id: string;
    username: string;
    email: string;
    role: string;
    avatar_url: string | null;
  } | undefined;

  if (!row || row.revoked_at !== null || new Date(row.expires_at).getTime() <= Date.now()) {
    res.status(401).json({ error: 'Session is invalid or expired' });
    return;
  }

  req.user = {
    id: row.id,
    username: row.username,
    email: row.email,
    role: row.role,
    avatar_url: row.avatar_url,
  };
  req.sessionId = row.session_id;
  next();
}
