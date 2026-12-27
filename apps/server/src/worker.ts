/**
 * Standalone AI worker process (WORKER_MODE=separate on the server).
 * Polls ai_jobs in Postgres, calls the LLM, and applies results through the
 * server's internal API so they become ordinary CRDT edits on the live doc.
 */
import { config } from './config';
import { openDb } from './db';
import { startWorker, type AiHost } from './ai/jobs';

if (!config.databaseUrl) {
  console.error('[worker] DATABASE_URL is required for a separate worker (PGlite is single-process). Use WORKER_MODE=inline instead.');
  process.exit(1);
}

const db = await openDb({ databaseUrl: config.databaseUrl });
const base = config.serverUrl.replace(/\/$/, '') + '/api/internal';
const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-internal-secret': config.internalSecret },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`);
  return res.json() as Promise<any>;
};

const host: AiHost = {
  objects: async (boardId) => (await call('GET', `/boards/${boardId}/objects`)).objects,
  applyOps: async (boardId, ops, origin) => (await call('POST', `/boards/${boardId}/apply`, { ops, origin })).inverse,
  emit: async (boardId, ev) => void (await call('POST', `/boards/${boardId}/event`, ev).catch(() => {})),
  addComment: async (boardId, object_id, body) => (await call('POST', `/boards/${boardId}/comments`, { object_id, body })).id,
};

const w = startWorker(db, host, { workerId: `worker-${config.instanceId}`, concurrency: 4 });
console.log(`[worker] running · server ${config.serverUrl} · llm=${config.llm.apiKey ? config.llm.model : 'fallback only'}`);
const stop = async () => {
  w.stop();
  await db.close();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
