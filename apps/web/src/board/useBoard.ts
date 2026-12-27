import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as decoding from 'lib0/decoding';
import { applyOps, objectsMap, ymapToObject, type BoardEvent, type BoardObject, type Op, type PresenceState, type Role } from '@mirro/shared';
import { api, getToken, wsUrl } from '../api';
import type { Me } from '../auth';

/** Transaction origin for this user's own edits — the only origin our UndoManager tracks. */
export const LOCAL = { kind: 'local' };
const MSG_EVENT = 7;

export interface RemoteUser extends PresenceState {
  clientId: number;
}

export type ConnStatus = 'connecting' | 'connected' | 'disconnected';

export function useBoard(boardId: string, me: Me, role: Role | null, onEvent: (e: BoardEvent) => void) {
  const [objects, setObjects] = useState<Map<string, BoardObject>>(new Map());
  const [status, setStatus] = useState<ConnStatus>('connecting');
  const [synced, setSynced] = useState(false);
  const [remote, setRemote] = useState<RemoteUser[]>([]);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const eventRef = useRef(onEvent);
  eventRef.current = onEvent;

  const doc = useMemo(() => new Y.Doc(), [boardId]);
  const ref = useRef<{ provider: WebsocketProvider; undo: Y.UndoManager } | null>(null);

  useEffect(() => {
    if (!role) return;
    const ymap = objectsMap(doc);

    // Offline-first: the doc is also persisted in IndexedDB. Edits made while
    // disconnected live there and in memory; on reconnect y-websocket's sync
    // step exchanges state vectors and the CRDT merges both sides.
    const idb = new IndexeddbPersistence(`mirro:${boardId}:${me.id}`, doc);
    const provider = new WebsocketProvider(wsUrl(), boardId, doc, {
      params: { token: getToken() ?? '' },
      maxBackoffTime: 4000,
    });
    // custom server → client JSON events (comments changed, AI progress, restore)
    (provider as any).messageHandlers[MSG_EVENT] = (_enc: unknown, decoder: decoding.Decoder) => {
      try {
        eventRef.current(JSON.parse(decoding.readVarString(decoder)));
      } catch {}
    };

    // Per-user undo: only transactions with origin LOCAL are captured, so Ctrl+Z
    // never reverts another person's (or the AI's) work.
    const undo = new Y.UndoManager(ymap, { trackedOrigins: new Set([LOCAL]), captureTimeout: 500 });
    const syncUndo = () => {
      setCanUndo(undo.undoStack.length > 0);
      setCanRedo(undo.redoStack.length > 0);
    };
    undo.on('stack-item-added', (e: any) => {
      e.stackItem.meta.set('t', Date.now());
      syncUndo();
    });
    undo.on('stack-item-popped', syncUndo);
    undo.on('stack-cleared', syncUndo);
    ref.current = { provider, undo };

    // Incremental object state: only objects touched by a transaction are re-read.
    let pending = new Set<string>();
    let raf = 0;
    const flush = () => {
      raf = 0;
      const ids = pending;
      pending = new Set();
      setObjects((prev) => {
        const next = new Map(prev);
        for (const id of ids) {
          const m = ymap.get(id);
          if (m) next.set(id, ymapToObject(id, m));
          else next.delete(id);
        }
        return next;
      });
    };
    const observer = (events: Y.YEvent<any>[]) => {
      for (const ev of events) {
        if (ev.target === ymap) ev.changes.keys.forEach((_c, k) => pending.add(k));
        else if (ev.path.length) pending.add(String(ev.path[0]));
      }
      if (!raf) raf = requestAnimationFrame(flush);
    };
    ymap.observeDeep(observer);
    const loadAll = () => {
      const all = new Map<string, BoardObject>();
      ymap.forEach((m, id) => all.set(id, ymapToObject(id, m)));
      setObjects(all);
    };
    loadAll();
    idb.on('synced', loadAll);

    provider.on('status', ({ status }: { status: ConnStatus }) => setStatus(status));
    provider.on('sync', (s: boolean) => {
      if (s) {
        setSynced(true);
        loadAll();
      }
    });

    const aw = provider.awareness;
    aw.setLocalState({ user: { id: me.id, name: me.name, color: me.color, role }, cursor: null, selection: [] } satisfies PresenceState);
    const onAw = () => {
      const list: RemoteUser[] = [];
      aw.getStates().forEach((st, clientId) => {
        if (clientId !== aw.clientID && st?.user) list.push({ ...(st as PresenceState), clientId });
      });
      setRemote(list);
    };
    aw.on('change', onAw);

    return () => {
      ymap.unobserveDeep(observer);
      if (raf) cancelAnimationFrame(raf);
      aw.off('change', onAw);
      undo.destroy();
      provider.destroy();
      idb.destroy();
      ref.current = null;
    };
  }, [doc, boardId, me.id, role]);

  /** Apply ops as this user's edit (one transaction → one undo step, synced to all). */
  const apply = useCallback((ops: Op[]) => applyOps(doc, ops, LOCAL), [doc]);
  const transact = useCallback((fn: () => void) => doc.transact(fn, LOCAL), [doc]);
  const stopCapturing = useCallback(() => ref.current?.undo.stopCapturing(), []);

  const lastLocalEditAt = () => {
    const s = ref.current?.undo.undoStack;
    return s?.length ? (s[s.length - 1].meta.get('t') as number) ?? 0 : 0;
  };
  const undo = useCallback(() => ref.current?.undo.undo(), []);
  const redo = useCallback(() => ref.current?.undo.redo(), []);

  const throttle = useRef(0);
  const setCursor = useCallback((cursor: { x: number; y: number } | null) => {
    const now = performance.now();
    if (cursor && now - throttle.current < 30) return;
    throttle.current = now;
    ref.current?.provider.awareness.setLocalStateField('cursor', cursor);
  }, []);
  const setSelectionPresence = useCallback((ids: string[]) => {
    ref.current?.provider.awareness.setLocalStateField('selection', ids);
  }, []);

  return { doc, objects, status, synced, remote, apply, transact, undo, redo, canUndo, canRedo, stopCapturing, lastLocalEditAt, setCursor, setSelectionPresence };
}

export type BoardApi = ReturnType<typeof useBoard>;

/** Run an AI job and return its id (progress arrives over the socket). */
export const startAiJob = (boardId: string, kind: string, body: unknown) =>
  api<{ job: { id: string } }>('POST', `/boards/${boardId}/ai/${kind}`, body).then((r) => r.job.id);
