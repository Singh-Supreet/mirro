import type { IncomingMessage, Server } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import { canEdit, type Role } from '@mirro/shared';
import { verifyToken } from '../auth';
import type { Permissions } from '../permissions';
import { DocManager, type BoardDoc, type Conn } from './docs';
export type { Conn };

export const MSG_SYNC = 0;
export const MSG_AWARENESS = 1;
export const MSG_QUERY_AWARENESS = 3;
/** Custom: server → client JSON board event (comments changed, AI job progress, restore...). */
export const MSG_EVENT = 7;

class WsConn implements Conn {
  awarenessIds = new Set<number>();
  alive = true;
  constructor(public ws: WebSocket, public userId: string, public role: Role) {}
  send(data: Uint8Array) {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(data, (err) => err && this.ws.terminate());
  }
}

/**
 * y-websocket compatible sync endpoint: ws(s)://host/sync/<boardId>?token=JWT
 *
 * Permission enforcement happens HERE, on the server: a connection whose role
 * is below editor may read (sync step 1 → we send our state) and publish
 * presence (awareness), but every Yjs update it sends (sync step 2 / update)
 * is dropped before touching the document.
 */
export function attachSync(server: Server, docs: DocManager, perms: Permissions) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 32 * 1024 * 1024,
    // Compress large frames: the initial sync of a 2,000-object board is ~375 KB raw, much smaller deflated (level 1: cheap on a small CPU).
    perMessageDeflate: { threshold: 1024, zlibDeflateOptions: { level: 1 } },
  });

  docs.onMessage((board, msg) => {
    if (msg.type === 'update') {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeUpdate(enc, msg.data as Uint8Array);
      const buf = encoding.toUint8Array(enc);
      for (const c of board.conns) if (c !== msg.origin) c.send(buf);
    } else if (msg.type === 'awareness') {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_AWARENESS);
      encoding.writeVarUint8Array(enc, msg.data as Uint8Array);
      const buf = encoding.toUint8Array(enc);
      for (const c of board.conns) c.send(buf);
    } else if (msg.type === 'event') {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_EVENT);
      encoding.writeVarString(enc, msg.data as string);
      const buf = encoding.toUint8Array(enc);
      for (const c of board.conns) c.send(buf);
    }
  });

  server.on('upgrade', async (req: IncomingMessage, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const m = url.pathname.match(/^\/sync\/([^/]+)$/);
    if (!m) return; // not ours (vite HMR etc.)
    const boardId = decodeURIComponent(m[1]);
    const user = verifyToken(url.searchParams.get('token'));
    const reject = (code: number, text: string) => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (!user) return reject(401, 'Unauthorized');
    let role: Role | null;
    try {
      role = await perms.boardRole(user.id, boardId);
    } catch {
      return reject(500, 'Error');
    }
    if (!role) return reject(403, 'Forbidden');
    wss.handleUpgrade(req, socket, head, (ws) => void setupConnection(ws, boardId, user.id, role!));
  });

  async function setupConnection(ws: WebSocket, boardId: string, userId: string, role: Role) {
    ws.binaryType = 'arraybuffer';
    const conn = new WsConn(ws, userId, role);
    (ws as any).__conn = conn;
    const queued: Uint8Array[] = [];
    let board: BoardDoc | null = null;
    ws.on('message', (data: ArrayBuffer) => {
      const u8 = new Uint8Array(data);
      if (!board) queued.push(u8);
      else handleMessage(board, conn, u8);
    });
    ws.on('pong', () => (conn.alive = true));
    ws.on('close', () => {
      if (!board) return;
      board.conns.delete(conn);
      awarenessProtocol.removeAwarenessStates(board.awareness, [...conn.awarenessIds], null);
      board.lastUsed = Date.now();
    });
    try {
      board = await docs.get(boardId);
    } catch (e) {
      console.error('[sync] load failed', e);
      ws.close(1011, 'load failed');
      return;
    }
    board.conns.add(conn);
    // Sync step 1: ask the client for what we are missing; it replies with step 2.
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeSyncStep1(enc, board.doc);
    conn.send(encoding.toUint8Array(enc));
    const states = board.awareness.getStates();
    if (states.size > 0) {
      const a = encoding.createEncoder();
      encoding.writeVarUint(a, MSG_AWARENESS);
      encoding.writeVarUint8Array(a, awarenessProtocol.encodeAwarenessUpdate(board.awareness, [...states.keys()]));
      conn.send(encoding.toUint8Array(a));
    }
    for (const q of queued.splice(0)) handleMessage(board, conn, q);
  }

  function handleMessage(board: BoardDoc, conn: WsConn, data: Uint8Array) {
    try {
      const decoder = decoding.createDecoder(data);
      const enc = encoding.createEncoder();
      const type = decoding.readVarUint(decoder);
      if (type === MSG_SYNC) {
        encoding.writeVarUint(enc, MSG_SYNC);
        const sub = decoding.readVarUint(decoder);
        if (sub === syncProtocol.messageYjsSyncStep1) {
          syncProtocol.readSyncStep1(decoder, enc, board.doc);
        } else if (sub === syncProtocol.messageYjsSyncStep2 || sub === syncProtocol.messageYjsUpdate) {
          const update = decoding.readVarUint8Array(decoder);
          if (canEdit(conn.role)) {
            // origin = conn: the update is not echoed back to its sender
            Y.applyUpdate(board.doc, update, conn);
          }
          // read-only roles: silently dropped (enforced server-side)
        }
        if (encoding.length(enc) > 1) conn.send(encoding.toUint8Array(enc));
      } else if (type === MSG_AWARENESS) {
        awarenessProtocol.applyAwarenessUpdate(board.awareness, decoding.readVarUint8Array(decoder), conn);
      } else if (type === MSG_QUERY_AWARENESS) {
        const a = encoding.createEncoder();
        encoding.writeVarUint(a, MSG_AWARENESS);
        encoding.writeVarUint8Array(a, awarenessProtocol.encodeAwarenessUpdate(board.awareness, [...board.awareness.getStates().keys()]));
        conn.send(encoding.toUint8Array(a));
      }
    } catch (e) {
      console.error('[sync] bad message', e);
    }
  }

  // Heartbeat: drop dead sockets so presence disappears promptly.
  const hb = setInterval(() => {
    for (const ws of wss.clients) {
      const c = (ws as any).__conn as WsConn | undefined;
      if (c && !c.alive) { ws.terminate(); continue; }
      if (c) c.alive = false;
      ws.ping();
    }
  }, 30_000);
  hb.unref();

  return wss;
}
