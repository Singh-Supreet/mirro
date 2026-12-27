import { describe, expect, it } from 'vitest';
import { readObjects } from '@mirro/shared';
import { config } from '../src/config';
import { openDb } from '../src/db';
import { DocManager } from '../src/sync/docs';
import type { Bus, BusHandler } from '../src/sync/bus';

/** In-memory stand-in for Redis pub/sub connecting several instances. */
function linkedBuses(n: number): Bus[] {
  const subs: Map<string, BusHandler>[] = Array.from({ length: n }, () => new Map());
  return subs.map((mine, i) => ({
    enabled: true,
    publish(boardId, kind, data) {
      // async delivery, like a real network hop
      subs.forEach((s, j) => j !== i && setTimeout(() => s.get(boardId)?.(kind, data), 5));
    },
    async subscribe(boardId, h) { mine.set(boardId, h); },
    async unsubscribe(boardId) { mine.delete(boardId); },
    async close() {},
  }));
}

describe('two server instances (Redis fan-out)', () => {
  it('edits on either instance reach the other, persist once, and survive compaction', async () => {
    const db = await openDb({ dataDir: 'memory' });
    const [busA, busB] = linkedBuses(2);
    const cfg = { ...config, compactEvery: 10_000, docIdleMs: 0 };
    const A = new DocManager(db, busA, cfg);
    const B = new DocManager(db, busB, cfg);
    const board = 'b_multi';
    await A.get(board);
    await B.get(board);

    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < 40; i++) {
      const mgr = i % 2 ? A : B;
      writes.push(mgr.applyOps(board, [{ op: 'create', object: { id: `o${i}`, type: 'sticky', x: i, y: 0, w: 10, h: 10, text: `${i}` } }], 'test'));
    }
    await Promise.all(writes);
    // concurrent edit of the same field from both instances converges to one value
    await Promise.all([
      A.applyOps(board, [{ op: 'update', id: 'o0', set: { text: 'from A' } }], 'test'),
      B.applyOps(board, [{ op: 'update', id: 'o0', set: { text: 'from B' } }], 'test'),
    ]);
    await new Promise((r) => setTimeout(r, 100));
    const a = readObjects((await A.get(board)).doc);
    const b = readObjects((await B.get(board)).doc);
    expect(a).toHaveLength(40);
    expect(b).toHaveLength(40);
    expect(a.find((o) => o.id === 'o0')!.text).toBe(b.find((o) => o.id === 'o0')!.text);

    // both instances compact concurrently; a fresh third instance loads everything from the DB
    await Promise.all([A.compact(board), B.compact(board)]);
    const C = new DocManager(db, linkedBuses(1)[0], cfg);
    const c = readObjects((await C.get(board)).doc);
    expect(c).toHaveLength(40);
    expect(c.find((o) => o.id === 'o0')!.text).toBe(a.find((o) => o.id === 'o0')!.text);
    const { rows } = await db.query('SELECT count(*)::int AS n FROM board_updates WHERE board_id = $1', [board]);
    expect(rows[0].n).toBe(0);
    await Promise.all([A.closeAll(), B.closeAll(), C.closeAll()]);
    await db.close();
  });
});
