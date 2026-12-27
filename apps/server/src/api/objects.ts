import { Router } from 'express';
import { newId, readObject, sanitizeFields, type BoardObject } from '@mirro/shared';
import { HttpError, requireAuth, userOf } from '../auth';
import type { Ctx } from '../ctx';
import { ah } from './util';

/**
 * REST access to board objects. Every write is a Yjs transaction on the SAME
 * live Y.Doc the WebSocket clients are synced to, so browsers see it instantly
 * and it lands in the same persisted update log.
 */
export function objectRoutes(ctx: Ctx) {
  const r = Router();
  r.use(requireAuth);
  const touch = (boardId: string) => ctx.db.query('UPDATE boards SET updated_at = now() WHERE id = $1', [boardId]).catch(() => {});

  r.get('/boards/:boardId/objects', ctx.perms.require('viewer'), ah(async (req, res) => {
    res.json({ objects: await ctx.docs.objects(req.params.boardId) });
  }));

  r.get('/boards/:boardId/objects/:objectId', ctx.perms.require('viewer'), ah(async (req, res) => {
    const board = await ctx.docs.get(req.params.boardId);
    const o = readObject(board.doc, req.params.objectId);
    if (!o) throw new HttpError(404, 'object not found');
    res.json(o);
  }));

  r.post('/boards/:boardId/objects', ctx.perms.require('editor'), ah(async (req, res) => {
    const u = userOf(req);
    const boardId = req.params.boardId;
    const items: unknown[] = Array.isArray(req.body?.objects) ? req.body.objects : [req.body];
    if (items.length > 5000) throw new HttpError(400, 'too many objects in one request');
    const created: BoardObject[] = [];
    for (const it of items) {
      let fields: Record<string, unknown>;
      try {
        fields = sanitizeFields((it ?? {}) as Record<string, unknown>, false);
      } catch (e: any) {
        throw new HttpError(400, e.message);
      }
      const id = typeof (it as any)?.id === 'string' && (it as any).id.length <= 64 ? (it as any).id : newId();
      created.push({ ...(fields as any), id, z: fields.z ?? Date.now() + created.length, createdBy: u.id });
    }
    await ctx.docs.applyOps(boardId, created.map((object) => ({ op: 'create' as const, object })), { kind: 'api', userId: u.id });
    void touch(boardId);
    if (Array.isArray(req.body?.objects)) res.json({ ids: created.map((o) => o.id) });
    else res.json({ id: created[0].id });
  }));

  r.patch('/boards/:boardId/objects/:objectId', ctx.perms.require('editor'), ah(async (req, res) => {
    const u = userOf(req);
    const { boardId, objectId } = req.params;
    let set: Record<string, unknown>;
    try {
      set = sanitizeFields(req.body ?? {}, true);
    } catch (e: any) {
      throw new HttpError(400, e.message);
    }
    const board = await ctx.docs.get(boardId);
    if (!readObject(board.doc, objectId)) throw new HttpError(404, 'object not found');
    await ctx.docs.applyOps(boardId, [{ op: 'update', id: objectId, set }], { kind: 'api', userId: u.id });
    void touch(boardId);
    res.json({ ok: true, object: readObject(board.doc, objectId) });
  }));

  r.delete('/boards/:boardId/objects/:objectId', ctx.perms.require('editor'), ah(async (req, res) => {
    const u = userOf(req);
    const { boardId, objectId } = req.params;
    const inv = await ctx.docs.applyOps(boardId, [{ op: 'delete', id: objectId }], { kind: 'api', userId: u.id });
    if (!inv.length) throw new HttpError(404, 'object not found');
    res.json({ ok: true });
  }));

  // ---- version history ----
  r.get('/boards/:boardId/versions', ctx.perms.require('viewer'), ah(async (req, res) => {
    const { rows } = await ctx.db.query(
      `SELECT v.id, v.label, v.object_count, v.created_at, u.name AS created_by_name
       FROM board_versions v LEFT JOIN users u ON u.id = v.created_by
       WHERE v.board_id = $1 ORDER BY v.created_at DESC LIMIT 100`, [req.params.boardId]);
    res.json({ versions: rows });
  }));

  r.post('/boards/:boardId/versions', ctx.perms.require('editor'), ah(async (req, res) => {
    const u = userOf(req);
    const label = typeof req.body?.label === 'string' && req.body.label.trim() ? req.body.label.trim() : `Saved by ${u.name}`;
    res.json(await ctx.docs.createVersion(req.params.boardId, label, u.id));
  }));

  r.post('/boards/:boardId/versions/:versionId/restore', ctx.perms.require('editor'), ah(async (req, res) => {
    const u = userOf(req);
    res.json(await ctx.docs.restoreVersion(req.params.boardId, req.params.versionId, u));
  }));

  /** Diagnostics: storage state of a board (useful in the walkthrough). */
  r.get('/boards/:boardId/storage', ctx.perms.require('viewer'), ah(async (req, res) => {
    const id = req.params.boardId;
    const [{ rows: s }, { rows: u }, { rows: v }] = await Promise.all([
      ctx.db.query('SELECT upto_id, length(data) AS bytes, updated_at FROM board_snapshots WHERE board_id = $1', [id]),
      ctx.db.query('SELECT count(*)::int AS n, COALESCE(sum(length(data)),0)::int AS bytes FROM board_updates WHERE board_id = $1', [id]),
      ctx.db.query('SELECT count(*)::int AS n FROM board_versions WHERE board_id = $1', [id]),
    ]);
    res.json({ snapshot: s[0] ?? null, pending_updates: u[0], versions: v[0].n, instance: ctx.config.instanceId });
  }));

  r.post('/boards/:boardId/compact', ctx.perms.require('editor'), ah(async (req, res) => {
    await ctx.docs.flush(req.params.boardId);
    res.json(await ctx.docs.compact(req.params.boardId));
  }));

  return r;
}
