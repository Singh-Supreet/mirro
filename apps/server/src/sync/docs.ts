import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import { nanoid } from 'nanoid';
import { applyOps, objectsMap, readObjects, type BoardEvent, type BoardObject, type Op } from '@mirro/shared';
import type { Config } from '../config';
import { toBytes, type Db } from '../db';
import type { Bus } from './bus';

/** Origin used when applying persisted state on load (never re-persisted). */
export const LOAD_ORIGIN = Symbol('load');
/** Origin used for updates relayed from another instance via Redis (never re-persisted or re-published). */
export const REMOTE_ORIGIN = Symbol('remote');

/** A live client connection to a board (implemented by the WebSocket layer). */
export interface Conn {
  send(data: Uint8Array): void;
  /** Awareness client ids this connection controls (removed when it closes). */
  awarenessIds: Set<number>;
}

export interface BoardDoc {
  id: string;
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  conns: Set<Conn>;
  lastUsed: number;
  /** Unflushed updates (merged and written as one row per flush). */
  pending: Uint8Array[];
  flushTimer: NodeJS.Timeout | null;
  writeChain: Promise<unknown>;
  waiters: (() => void)[];
  compacting: boolean;
  rowsSinceSnapshot: number;
}

type Listener = (board: BoardDoc, msg: { type: 'update' | 'awareness' | 'event'; data: Uint8Array | string; origin: unknown }) => void;

/**
 * Owns the in-memory Y.Doc for every active board.
 *
 * Write path: any change to a doc (WebSocket client, REST API, AI worker,
 * restore) fires doc.on('update'). We (1) fan it out to local sockets,
 * (2) publish it to other instances, (3) append it to board_updates.
 * Load path: latest snapshot + every update row after it.
 */
export class DocManager {
  private docs = new Map<string, BoardDoc>();
  private loading = new Map<string, Promise<BoardDoc>>();
  private listeners: Listener[] = [];
  private gcTimer: NodeJS.Timeout;

  constructor(private db: Db, private bus: Bus, private config: Config) {
    this.gcTimer = setInterval(() => this.unloadIdle().catch((e) => console.error('[docs] gc', e)), 15_000);
    this.gcTimer.unref();
  }

  /** Register a fan-out listener (the WebSocket layer). */
  onMessage(l: Listener) {
    this.listeners.push(l);
  }

  loaded(boardId: string) {
    return this.docs.get(boardId);
  }

  /** Get (loading once, even under concurrent callers) the live doc for a board. */
  get(boardId: string): Promise<BoardDoc> {
    const d = this.docs.get(boardId);
    if (d) {
      d.lastUsed = Date.now();
      return Promise.resolve(d);
    }
    let p = this.loading.get(boardId);
    if (!p) {
      p = this.load(boardId).finally(() => this.loading.delete(boardId));
      this.loading.set(boardId, p);
    }
    return p;
  }

  private async load(boardId: string): Promise<BoardDoc> {
    const doc = new Y.Doc();
    const awareness = new awarenessProtocol.Awareness(doc);
    awareness.setLocalState(null);
    const board: BoardDoc = {
      id: boardId, doc, awareness, conns: new Set(), lastUsed: Date.now(),
      pending: [], waiters: [], compacting: false, flushTimer: null, writeChain: Promise.resolve(), rowsSinceSnapshot: 0,
    };

    // Subscribe BEFORE reading the DB so no update from another instance falls in the gap.
    // Yjs updates are idempotent and commutative, so receiving one twice is harmless.
    const early: [string, Uint8Array | string][] = [];
    let ready = false;
    await this.bus.subscribe(boardId, (kind, data) => {
      if (!ready) return void early.push([kind, data]);
      this.onRemote(board, kind, data);
    });

    const { rows: snap } = await this.db.query<{ data: unknown; upto_id: string }>(
      'SELECT data, upto_id FROM board_snapshots WHERE board_id = $1', [boardId]);
    const upto = snap[0] ? Number(snap[0].upto_id) : 0;
    const { rows: ups } = await this.db.query<{ id: string; data: unknown }>(
      'SELECT id, data FROM board_updates WHERE board_id = $1 AND id > $2 ORDER BY id', [boardId, upto]);
    const updates = [...(snap[0] ? [toBytes(snap[0].data)] : []), ...ups.map((r) => toBytes(r.data))];
    if (updates.length) Y.applyUpdate(doc, Y.mergeUpdates(updates), LOAD_ORIGIN);
    board.rowsSinceSnapshot = ups.length;

    doc.on('update', (update: Uint8Array, origin: unknown) => this.onLocalUpdate(board, update, origin));
    awareness.on('update', ({ added, updated, removed }: any, origin: unknown) => {
      const changed = [...added, ...updated, ...removed];
      if (origin && typeof origin === 'object' && 'awarenessIds' in (origin as object)) {
        const ids = (origin as Conn).awarenessIds;
        added.forEach((id: number) => ids.add(id));
        removed.forEach((id: number) => ids.delete(id));
      }
      const data = awarenessProtocol.encodeAwarenessUpdate(awareness, changed);
      this.emit(board, { type: 'awareness', data, origin });
      if (origin !== REMOTE_ORIGIN) this.bus.publish(boardId, 'awareness', data);
    });

    this.docs.set(boardId, board);
    ready = true;
    for (const [k, d] of early) this.onRemote(board, k as any, d);
    if (board.rowsSinceSnapshot >= this.config.compactEvery) this.compactInBackground(boardId);
    return board;
  }

  private onRemote(board: BoardDoc, kind: string, data: Uint8Array | string) {
    if (kind === 'update') Y.applyUpdate(board.doc, data as Uint8Array, REMOTE_ORIGIN);
    else if (kind === 'awareness') awarenessProtocol.applyAwarenessUpdate(board.awareness, data as Uint8Array, REMOTE_ORIGIN);
    else if (kind === 'event') this.emit(board, { type: 'event', data, origin: REMOTE_ORIGIN });
  }

  private onLocalUpdate(board: BoardDoc, update: Uint8Array, origin: unknown) {
    board.lastUsed = Date.now();
    this.emit(board, { type: 'update', data: update, origin });
    if (origin === REMOTE_ORIGIN || origin === LOAD_ORIGIN) return; // persisted by the instance that produced it
    this.bus.publish(board.id, 'update', update);
    board.pending.push(update);
    if (!board.flushTimer) board.flushTimer = setTimeout(() => void this.flush(board.id), 20);
  }

  private emit(board: BoardDoc, msg: Parameters<Listener>[1]) {
    for (const l of this.listeners) l(board, msg);
  }

  /**
   * Resolves once every update applied so far is durable in board_updates.
   * Concurrent callers (e.g. 20 REST writes arriving together) share ONE
   * batched INSERT instead of one each.
   */
  durable(boardId: string): Promise<void> {
    const board = this.docs.get(boardId);
    if (!board) return Promise.resolve();
    if (!board.pending.length) return board.writeChain.then(() => {});
    return new Promise<void>((resolve) => {
      board.waiters.push(resolve);
      if (!board.flushTimer) board.flushTimer = setTimeout(() => void this.flush(boardId), 8);
    });
  }

  /** Write pending updates as one merged row (serialised per board). */
  flush(boardId: string): Promise<void> {
    const board = this.docs.get(boardId);
    if (!board) return Promise.resolve();
    if (board.flushTimer) {
      clearTimeout(board.flushTimer);
      board.flushTimer = null;
    }
    const batch = board.pending.splice(0);
    const waiters = board.waiters.splice(0);
    const p = board.writeChain.then(async () => {
      if (batch.length) {
        await this.db.query('INSERT INTO board_updates (board_id, data) VALUES ($1, $2)', [boardId, Buffer.from(Y.mergeUpdates(batch))]);
        board.rowsSinceSnapshot++;
      }
    });
    board.writeChain = p.then(
      () => {
        waiters.forEach((w) => w());
        if (board.rowsSinceSnapshot >= this.config.compactEvery) this.compactInBackground(boardId);
      },
      (e) => {
        console.error('[docs] flush failed, re-queueing', e);
        board.pending.unshift(...batch); // retry; never drop edits
        board.waiters.unshift(...waiters);
        if (!board.flushTimer) board.flushTimer = setTimeout(() => void this.flush(boardId), 1000);
      },
    );
    return p.catch(() => {});
  }

  private compactInBackground(boardId: string) {
    const board = this.docs.get(boardId);
    if (!board || board.compacting) return;
    board.compacting = true;
    this.compact(boardId)
      .catch((e) => console.error('[docs] compact failed', e))
      .finally(() => (board.compacting = false));
  }

  /**
   * Snapshot compaction. Done from the DATABASE, not from memory: merge the
   * current snapshot with every update row up to max(id) into a fresh doc,
   * store that as the new snapshot and delete the rows it covers. Because it
   * only folds rows that are already durable, it is safe with several server
   * instances writing to the same board. An advisory lock serialises compactions.
   */
  async compact(boardId: string): Promise<{ merged: number }> {
    const merged = await this.db.tx(async (q) => {
      await q.query('SELECT pg_advisory_xact_lock(hashtext($1))', [boardId]);
      const { rows: snap } = await q.query<{ data: unknown; upto_id: string }>(
        'SELECT data, upto_id FROM board_snapshots WHERE board_id = $1', [boardId]);
      const upto = snap[0] ? Number(snap[0].upto_id) : 0;
      const { rows } = await q.query<{ id: string; data: unknown }>(
        'SELECT id, data FROM board_updates WHERE board_id = $1 AND id > $2 ORDER BY id', [boardId, upto]);
      if (!rows.length) return 0;
      const tmp = new Y.Doc();
      if (snap[0]) Y.applyUpdate(tmp, toBytes(snap[0].data));
      for (const r of rows) Y.applyUpdate(tmp, toBytes(r.data));
      const state = Y.encodeStateAsUpdate(tmp); // garbage-collected: deleted content is dropped
      const maxId = Number(rows[rows.length - 1].id);
      await q.query(
        `INSERT INTO board_snapshots (board_id, data, upto_id, updated_at) VALUES ($1,$2,$3, now())
         ON CONFLICT (board_id) DO UPDATE SET data = EXCLUDED.data, upto_id = EXCLUDED.upto_id, updated_at = now()
         WHERE board_snapshots.upto_id < EXCLUDED.upto_id`,
        [boardId, Buffer.from(state), maxId]);
      await q.query('DELETE FROM board_updates WHERE board_id = $1 AND id <= $2', [boardId, maxId]);

      // Auto-version: at most one every versionEveryMs while the board is being edited.
      const { rows: last } = await q.query<{ created_at: Date }>(
        'SELECT created_at FROM board_versions WHERE board_id = $1 ORDER BY created_at DESC LIMIT 1', [boardId]);
      if (!last[0] || Date.now() - new Date(last[0].created_at).getTime() > this.config.versionEveryMs) {
        await q.query(
          'INSERT INTO board_versions (id, board_id, label, data, object_count, created_by) VALUES ($1,$2,$3,$4,$5,$6)',
          ['v_' + nanoid(10), boardId, 'Auto-save', Buffer.from(state), objectsMap(tmp).size, null]);
      }
      tmp.destroy();
      return rows.length;
    });
    const board = this.docs.get(boardId);
    if (board) board.rowsSinceSnapshot = 0;
    return { merged };
  }

  /** Apply ops as one CRDT transaction on the live doc; returns inverse ops. */
  async applyOps(boardId: string, ops: Op[], origin: unknown): Promise<Op[]> {
    const board = await this.get(boardId);
    const inverse = applyOps(board.doc, ops, origin);
    await this.durable(boardId);
    return inverse;
  }

  async objects(boardId: string): Promise<BoardObject[]> {
    return readObjects((await this.get(boardId)).doc);
  }

  /** Send a JSON event to every client of this board, on every instance. */
  emitEvent(boardId: string, event: BoardEvent) {
    const data = JSON.stringify(event);
    const board = this.docs.get(boardId);
    if (board) this.emit(board, { type: 'event', data, origin: null });
    this.bus.publish(boardId, 'event', data);
  }

  // ---- Version history ------------------------------------------------------

  async createVersion(boardId: string, label: string, userId: string | null) {
    const board = await this.get(boardId);
    await this.flush(boardId);
    const id = 'v_' + nanoid(10);
    await this.db.query(
      'INSERT INTO board_versions (id, board_id, label, data, object_count, created_by) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, boardId, label.slice(0, 120) || 'Version', Buffer.from(Y.encodeStateAsUpdate(board.doc)), objectsMap(board.doc).size, userId]);
    this.emitEvent(boardId, { kind: 'versions' });
    return { id };
  }

  /**
   * Restore = a NEW forward edit that makes the live doc equal the version.
   * We do not rewind CRDT history (that would fight with connected and
   * offline clients); instead we diff version vs live and apply the
   * creates/updates/deletes as one transaction, broadcast like any edit.
   * A "Before restore" version is saved first so a restore can itself be undone.
   */
  async restoreVersion(boardId: string, versionId: string, user: { id: string; name: string }) {
    const { rows } = await this.db.query<{ data: unknown }>(
      'SELECT data FROM board_versions WHERE id = $1 AND board_id = $2', [versionId, boardId]);
    if (!rows[0]) throw Object.assign(new Error('version not found'), { status: 404 });
    await this.createVersion(boardId, `Before restore (by ${user.name})`, user.id);
    const tmp = new Y.Doc();
    Y.applyUpdate(tmp, toBytes(rows[0].data));
    const target = new Map(readObjects(tmp).map((o) => [o.id, o]));
    tmp.destroy();
    const board = await this.get(boardId);
    const live = new Map(readObjects(board.doc).map((o) => [o.id, o]));
    const ops: Op[] = [];
    for (const id of live.keys()) if (!target.has(id)) ops.push({ op: 'delete', id });
    for (const [id, t] of target) {
      const l = live.get(id);
      if (!l) { ops.push({ op: 'create', object: t }); continue; }
      const set: Record<string, unknown> = {};
      for (const k of new Set([...Object.keys(t), ...Object.keys(l)])) {
        if (k === 'id') continue;
        if (t[k] !== l[k]) set[k] = t[k] ?? null;
      }
      if (Object.keys(set).length) ops.push({ op: 'update', id, set });
    }
    await this.applyOps(boardId, ops, { kind: 'restore', userId: user.id });
    this.emitEvent(boardId, { kind: 'restored', versionId, by: user.name });
    this.emitEvent(boardId, { kind: 'versions' });
    return { changed: ops.length };
  }

  // ---- Lifecycle ------------------------------------------------------------

  private async unload(boardId: string) {
    const board = this.docs.get(boardId);
    if (!board) return;
    await this.flush(boardId);
    await board.writeChain;
    if (board.rowsSinceSnapshot > 0) await this.compact(boardId).catch(() => {});
    if (board.conns.size > 0 || board.pending.length) return; // someone came back meanwhile
    this.docs.delete(boardId);
    await this.bus.unsubscribe(boardId).catch(() => {});
    board.awareness.destroy();
    board.doc.destroy();
  }

  async unloadIdle() {
    const now = Date.now();
    for (const [id, b] of this.docs) {
      if (b.conns.size === 0 && now - b.lastUsed > this.config.docIdleMs) await this.unload(id);
    }
  }

  async closeAll() {
    clearInterval(this.gcTimer);
    for (const id of [...this.docs.keys()]) {
      await this.flush(id);
      await this.docs.get(id)?.writeChain;
    }
  }
}
