import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

// Load .env (repo root or apps/server) without overriding real environment variables.
for (const file of [path.resolve(process.cwd(), '.env'), path.resolve(process.cwd(), '../../.env')]) {
  if (!existsSync(file)) continue;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const env = process.env;

export const config = {
  port: Number(env.PORT ?? 8787),
  /** Postgres connection string. When unset an embedded Postgres (PGlite) is used. */
  databaseUrl: env.DATABASE_URL ?? '',
  /** PGlite data dir; "memory" for an in-memory DB (tests). */
  dataDir: env.DATA_DIR ?? '.data/pglite',
  jwtSecret: env.JWT_SECRET ?? 'dev-insecure-secret-change-me',
  /** Enables /api/eval/* test hooks. */
  evalHooks: env.EVAL_HOOKS === '1' || env.EVAL_HOOKS === 'true',
  /** Create the four public demo logins (owner/editor/commenter/viewer@mirro.demo) on startup. */
  seedDemo: env.SEED_DEMO === '1' || env.SEED_DEMO === 'true',
  redisUrl: env.REDIS_URL ?? '',
  instanceId: env.INSTANCE_ID ?? randomBytes(4).toString('hex'),
  /** OpenAI-compatible chat completions endpoint (Gemini, Groq, OpenRouter...). */
  llm: {
    baseUrl: (env.LLM_BASE_URL ?? 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/$/, ''),
    apiKey: env.LLM_API_KEY ?? env.GEMINI_API_KEY ?? '',
    model: env.LLM_MODEL ?? 'gemini-3.5-flash-lite',
    timeoutMs: Number(env.LLM_TIMEOUT_MS ?? 45000),
  },
  /** inline: AI worker runs inside the server process; separate: run `npm run worker`. */
  workerMode: (env.WORKER_MODE ?? 'inline') as 'inline' | 'separate' | 'off',
  /** Shared secret the separate worker uses to apply edits through the server. */
  internalSecret: env.INTERNAL_SECRET ?? 'dev-internal-secret',
  /** Where a separate worker reaches the server. */
  serverUrl: env.SERVER_URL ?? `http://localhost:${env.PORT ?? 8787}`,
  /** Compact the update log into a snapshot after this many rows. */
  compactEvery: Number(env.COMPACT_EVERY ?? 200),
  /** Auto-record a version at most this often while a board is being edited. */
  versionEveryMs: Number(env.VERSION_EVERY_MS ?? 10 * 60 * 1000),
  /** Unload idle docs from memory after this long without connections. */
  docIdleMs: Number(env.DOC_IDLE_MS ?? 60_000),
  webDist: env.WEB_DIST ?? '',
};

export type Config = typeof config;
