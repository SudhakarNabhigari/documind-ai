import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import db, { DB_PATH } from './server/db/database.ts';
import authRoutes from './server/routes/authRoutes.ts';
import chatRoutes from './server/routes/chatRoutes.ts';
import dashboardRoutes from './server/routes/dashboardRoutes.ts';
import documentRoutes from './server/routes/documentRoutes.ts';
import graphRoutes from './server/routes/graphRoutes.ts';
import settingsRoutes from './server/routes/settingsRoutes.ts';

async function startServer(): Promise<void> {
  const app = express();
  const port = Number(process.env.PORT || 3000);

  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

    const origin = req.headers.origin;
    if (origin && req.path.startsWith('/api/')) {
      const host = (req.headers['x-forwarded-host'] || req.headers.host || '').toString().split(',')[0].trim();
      let allowed = false;
      try {
        const originParsed = new URL(origin);
        if (host && originParsed.host === host) {
          allowed = true;
        } else if (process.env.APP_URL) {
          const appParsed = new URL(process.env.APP_URL);
          if (originParsed.origin === appParsed.origin) {
            allowed = true;
          }
        }
      } catch {
        allowed = false;
      }

      if (!allowed) {
        res.status(403).json({ error: 'Cross-origin API request rejected by CORS policy' });
        return;
      }

      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');

      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    next();
  });
  app.use(express.json({ limit: '2mb' }));

  app.get('/api/health', (_req, res) => {
    try {
      const row = db.prepare('SELECT 1 AS ok').get() as { ok: number };
      res.json({
        status: row?.ok === 1 ? 'ok' : 'degraded',
        database: path.basename(DB_PATH),
        runtime: 'node-express-sqlite',
      });
    } catch {
      res.status(503).json({ status: 'unavailable', error: 'Database connection failed' });
    }
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/dashboard', dashboardRoutes);
  app.use('/api/documents', documentRoutes);
  app.use('/api/chat', chatRoutes);
  app.use('/api/graph', graphRoutes);
  app.use('/api/settings', settingsRoutes);

  // Ensure API 404s return JSON, never SPA HTML
  app.use('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(500).send('Frontend build missing. Run npm run build.');
      }
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`DocuMind AI server running on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start DocuMind AI server:', err);
  process.exit(1);
});
