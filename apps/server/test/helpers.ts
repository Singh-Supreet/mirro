import WebSocket from 'ws';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { createMirro } from '../src/app';

export async function startServer(over: Record<string, unknown> = {}) {
  const mirro = await createMirro({ dataDir: 'memory', databaseUrl: '', redisUrl: '', evalHooks: true, compactEvery: 50, llm: { apiKey: '' } as any, ...over } as any);
  const port = await mirro.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const api = async (method: string, path: string, token?: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, body: json };
  };
  return { mirro, port, base, api, close: () => mirro.close() };
}

export function connectClient(port: number, boardId: string, token: string) {
  const doc = new Y.Doc();
  const provider = new WebsocketProvider(`ws://127.0.0.1:${port}/sync`, boardId, doc, {
    params: { token },
    WebSocketPolyfill: WebSocket as any,
    disableBc: true,
  });
  const synced = new Promise<void>((resolve) => {
    if (provider.synced) resolve();
    provider.on('sync', (s: boolean) => s && resolve());
  });
  return { doc, provider, synced, destroy: () => { provider.destroy(); doc.destroy(); } };
}

export async function waitFor(pred: () => boolean | Promise<boolean>, ms = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('waitFor timed out');
}
