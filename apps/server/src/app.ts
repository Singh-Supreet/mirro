import http from 'node:http';
import { existsSync } from 'node:fs';
import path from 'node:path';
import express from 'express';
import compression from 'compression';
import { config as defaultConfig, type Config } from './config';
import { openDb } from './db';
import { Permissions } from './permissions';
import { createBus } from './sync/bus';
import { DocManager } from './sync/docs';
import { attachSync } from './sync/ws';
import type { Ctx } from './ctx';
import { authRoutes } from './api/auth';
import { workspaceRoutes } from './api/workspaces';
import { objectRoutes } from './api/objects';
import { commentRoutes } from './api/comments';
import { aiRoutes, localHost } from './api/ai';
import { evalRoutes } from './api/eval';
import { errorHandler } from './api/util';
import { startWorker } from './ai/jobs';
import { seedDemo } from './seed';

export async function createMirro(overrides: Partial<Config> = {}) {
  const config: Config = { ...defaultConfig, ...overrides, llm: { ...defaultConfig.llm, ...(overrides.llm ?? {}) } };
  const db = await openDb({ databaseUrl: config.databaseUrl, dataDir: config.dataDir });
  const bus = await createBus(config.redisUrl, config.instanceId);
  const perms = new Permissions(db);
  const docs = new DocManager(db, bus, config);
  const ctx: Ctx = { config, db, perms, docs, bus };
  if (config.seedDemo) {
    const boardId = await seedDemo(ctx);
    if (boardId) console.log(`[mirro] demo accounts created (board ${boardId})`);
  }

  const app = express();
  app.set('trust proxy', true);
  app.disable('x-powered-by');
  app.use(compression());
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
  app.use(express.json({ limit: '5mb' }));

  const worker = config.workerMode === 'inline' ? startWorker(db, localHost(ctx), { workerId: `inline-${config.instanceId}` }) : null;

  app.get('/api/health', (_req, res) => res.json({ ok: true, instance: config.instanceId, db: db.kind, redis: bus.enabled, eval: config.evalHooks, demo: config.seedDemo }));
  const api = express.Router();
  if (config.evalHooks) api.use(evalRoutes(ctx));
  api.use(authRoutes(ctx));
  api.use(aiRoutes(ctx, () => worker?.kick()));
  api.use(objectRoutes(ctx));
  api.use(commentRoutes(ctx));
  api.use(workspaceRoutes(ctx));
  api.use((_req, res) => res.status(404).json({ error: 'not found' }));
  app.use('/api', api);

  // Serve the built web client (single origin in production).
  const webDist = config.webDist || path.resolve(process.cwd(), '../web/dist');
  const altDist = path.resolve(process.cwd(), 'apps/web/dist');
  const dist = existsSync(webDist) ? webDist : existsSync(altDist) ? altDist : null;
  if (dist) {
    app.use(express.static(dist, { index: false, maxAge: '1h' }));
    app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
  }
  app.use(errorHandler);

  const server = http.createServer(app);
  attachSync(server, docs, perms);

  return {
    ctx,
    app,
    server,
    listen(port = config.port) {
      return new Promise<number>((resolve) => server.listen(port, () => resolve((server.address() as any).port)));
    },
    async close() {
      worker?.stop();
      await new Promise((r) => server.close(r));
      server.closeAllConnections?.();
      await docs.closeAll();
      await bus.close();
      await db.close();
    },
  };
}
