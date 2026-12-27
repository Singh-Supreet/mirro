import { createMirro } from './app';
import { config } from './config';

const mirro = await createMirro();
const port = await mirro.listen(config.port);
console.log(
  `[mirro] listening on :${port} · instance ${config.instanceId} · db=${mirro.ctx.db.kind} · redis=${mirro.ctx.bus.enabled} ` +
    `· eval hooks=${config.evalHooks} · worker=${config.workerMode} · llm=${config.llm.apiKey ? config.llm.model : 'fallback only'}`,
);

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  console.log('[mirro] shutting down, flushing docs…');
  await mirro.close().catch((e) => console.error(e));
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
