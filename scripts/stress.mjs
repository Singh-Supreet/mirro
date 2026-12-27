#!/usr/bin/env node
/**
 * Stress / convergence check against a running Mirro (local or deployed).
 *
 *   node scripts/stress.mjs [baseUrl] [--clients 6] [--rest 200] [--edits 50]
 *
 * 1. POST /api/eval/session (server needs EVAL_HOOKS=1)
 * 2. N realtime clients (y-websocket) each create + move objects concurrently
 * 3. owner + editor fire REST creates/patches in parallel at the same time
 * 4. a viewer client tries to write (must be ignored)
 * 5. verifies every client and the REST API converge to the same object set
 *    and that no edit was lost.
 */
import WebSocket from 'ws';
process.setMaxListeners(100);
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';

const args = process.argv.slice(2);
const base = (args.find((a) => a.startsWith('http')) ?? 'http://localhost:8787').replace(/\/$/, '');
const opt = (name, d) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : d;
};
const CLIENTS = opt('clients', 6), REST = opt('rest', 200), EDITS = opt('edits', 50);
const wsBase = base.replace(/^http/, 'ws') + '/sync';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const call = async (method, path, token, body) => {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`);
  return res.json();
};

const t0 = Date.now();
const s = await call('POST', '/api/eval/session');
console.log(`board ${s.board_id} on ${base}`);

function client(token) {
  const doc = new Y.Doc();
  const provider = new WebsocketProvider(wsBase, s.board_id, doc, { params: { token }, WebSocketPolyfill: WebSocket, disableBc: true });
  const synced = new Promise((r) => provider.on('sync', (ok) => ok && r()));
  return { doc, provider, synced, objects: () => doc.getMap('objects') };
}
const clients = Array.from({ length: CLIENTS }, (_, i) => client(i % 2 ? s.editor_token : s.owner_token));
const viewer = client(s.viewer_token);
await Promise.all([...clients, viewer].map((c) => c.synced));
console.log(`${CLIENTS} editors + 1 viewer connected in ${Date.now() - t0} ms`);

const expected = new Set();
const realtime = clients.map(async (c, ci) => {
  for (let i = 0; i < EDITS; i++) {
    const id = `ws-${ci}-${i}`;
    expected.add(id);
    c.doc.transact(() => {
      const m = new Y.Map();
      for (const [k, v] of Object.entries({ type: 'sticky', x: ci * 300, y: i * 20, w: 180, h: 180, text: `client ${ci} #${i}`, z: Date.now() })) m.set(k, v);
      c.objects().set(id, m);
    });
    // everybody also drags the same shared object → same-field conflict
    const shared = c.objects().get('ws-0-0');
    if (shared) c.doc.transact(() => shared.set('x', ci * 1000 + i));
    await sleep(Math.random() * 15);
  }
});
const rest = (async () => {
  const jobs = [];
  for (let i = 0; i < REST; i++) {
    const token = i % 2 ? s.owner_token : s.editor_token;
    jobs.push(call('POST', `/api/boards/${s.board_id}/objects`, token, { type: i % 3 ? 'rect' : 'sticky', x: i * 5, y: 3000, w: 120, h: 80, text: `rest ${i}` })
      .then(async (r) => {
        expected.add(r.id);
        await call('PATCH', `/api/boards/${s.board_id}/objects/${r.id}`, token, { text: `rest ${i} patched` });
      }));
    if (jobs.length % 25 === 0) await Promise.all(jobs.splice(0));
  }
  await Promise.all(jobs);
})();
viewer.doc.transact(() => viewer.objects().set('viewer-write', new Y.Map([['type', 'rect']])));
const tEdits = Date.now();
await Promise.all([...realtime, rest]);
console.log(`${CLIENTS * EDITS} realtime + ${REST} REST creates (+${REST} patches) issued in ${Date.now() - tEdits} ms`);

// wait for convergence
const want = expected.size;
let server;
for (let i = 0; i < 100; i++) {
  server = (await call('GET', `/api/boards/${s.board_id}/objects`, s.viewer_token)).objects;
  const sizes = clients.map((c) => c.objects().size);
  if (server.length === want && sizes.every((n) => n === want)) break;
  await sleep(200);
}
const ids = new Set(server.map((o) => o.id));
const missing = [...expected].filter((id) => !ids.has(id));
const fingerprints = clients.map((c) => JSON.stringify([...c.objects().entries()].map(([id, m]) => [id, m.get('x'), m.get('text')]).sort()));
const serverFp = JSON.stringify(server.map((o) => [o.id, o.x, o.text]).sort());
const converged = fingerprints.every((f) => f === serverFp);
const patched = server.filter((o) => String(o.text).startsWith('rest ')).every((o) => o.text.endsWith('patched'));

console.log(`expected ${want}, server has ${server.length}, missing ${missing.length}`);
console.log(`all ${CLIENTS} clients identical to server: ${converged}`);
console.log(`all REST patches applied: ${patched}`);
console.log(`viewer write rejected: ${!ids.has('viewer-write')}`);
console.log(`shared object final x (same on every replica): ${server.find((o) => o.id === 'ws-0-0')?.x}`);
const ok = missing.length === 0 && converged && patched && !ids.has('viewer-write');
console.log(ok ? 'PASS' : 'FAIL');
[...clients, viewer].forEach((c) => c.provider.destroy());
process.exit(ok ? 0 : 1);
