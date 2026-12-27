import { Router } from 'express';
import { nanoid } from 'nanoid';
import { buildTemplate, isRole, roleAtLeast, roleRank, type Op, type TemplateName } from '@mirro/shared';
import { colorFor, HttpError, requireAuth, userOf } from '../auth';
import type { Ctx } from '../ctx';
import { roleOf } from '../permissions';
import { ah, str } from './util';

export async function createBoard(ctx: Ctx, workspaceId: string, name: string, userId: string, template?: string) {
  const id = 'b_' + nanoid(12);
  await ctx.db.query('INSERT INTO boards (id, workspace_id, name, created_by) VALUES ($1,$2,$3,$4)', [id, workspaceId, name, userId]);
  await ctx.db.query('INSERT INTO board_members (board_id, user_id, role) VALUES ($1,$2,$3)', [id, userId, 'owner']);
  if (template && ['retro', 'journey', 'brainstorm'].includes(template)) {
    const ops: Op[] = buildTemplate(template as TemplateName, 0, 0).map((object) => ({ op: 'create', object: { ...object, createdBy: userId } }));
    await ctx.docs.applyOps(id, ops, { kind: 'template', userId });
  }
  return id;
}

export function workspaceRoutes(ctx: Ctx) {
  const r = Router();
  r.use(requireAuth);

  // ---- workspaces ----
  r.get('/workspaces', ah(async (req, res) => {
    const u = userOf(req);
    const { rows } = await ctx.db.query(
      `SELECT w.id, w.name, w.owner_id, wm.role FROM workspaces w
       JOIN workspace_members wm ON wm.workspace_id = w.id WHERE wm.user_id = $1 ORDER BY w.created_at`, [u.id]);
    res.json({ workspaces: rows });
  }));

  r.post('/workspaces', ah(async (req, res) => {
    const u = userOf(req);
    const id = 'w_' + nanoid(10);
    const name = str(req.body.name, 'name', 120);
    await ctx.db.query('INSERT INTO workspaces (id, name, owner_id) VALUES ($1,$2,$3)', [id, name, u.id]);
    await ctx.db.query('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1,$2,$3)', [id, u.id, 'owner']);
    res.json({ id, name, role: 'owner' });
  }));

  r.get('/workspaces/:workspaceId/members', ah(async (req, res) => {
    const u = userOf(req);
    if (!(await ctx.perms.workspaceRole(u.id, req.params.workspaceId))) throw new HttpError(404, 'workspace not found');
    const { rows } = await ctx.db.query(
      `SELECT u.id, u.name, u.email, wm.role FROM workspace_members wm JOIN users u ON u.id = wm.user_id
       WHERE wm.workspace_id = $1 ORDER BY u.name`, [req.params.workspaceId]);
    res.json({ members: rows.map((m) => ({ ...m, color: colorFor(m.id) })) });
  }));

  r.post('/workspaces/:workspaceId/members', ah(async (req, res) => {
    const u = userOf(req);
    const wsId = req.params.workspaceId;
    if ((await ctx.perms.workspaceRole(u.id, wsId)) !== 'owner') throw new HttpError(403, 'only the workspace owner can add members');
    const role = req.body.role ?? 'editor';
    if (!isRole(role) || role === 'owner') throw new HttpError(400, 'invalid role');
    const target = await userByEmail(ctx, str(req.body.email, 'email'));
    await ctx.db.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1,$2,$3)
       ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role`, [wsId, target.id, role]);
    ctx.perms.invalidate();
    res.json({ ok: true });
  }));

  // ---- boards ----
  r.get('/boards', ah(async (req, res) => {
    const u = userOf(req);
    const { rows } = await ctx.db.query(
      `SELECT b.id, b.name, b.workspace_id, b.updated_at, b.created_at, w.name AS workspace_name,
              COALESCE(bm.role, wm.role) AS role
       FROM boards b JOIN workspaces w ON w.id = b.workspace_id
       LEFT JOIN board_members bm ON bm.board_id = b.id AND bm.user_id = $1
       LEFT JOIN workspace_members wm ON wm.workspace_id = b.workspace_id AND wm.user_id = $1
       WHERE bm.user_id IS NOT NULL OR wm.user_id IS NOT NULL
       ORDER BY b.updated_at DESC`, [u.id]);
    res.json({ boards: rows });
  }));

  r.post('/workspaces/:workspaceId/boards', ah(async (req, res) => {
    const u = userOf(req);
    const role = await ctx.perms.workspaceRole(u.id, req.params.workspaceId);
    if (!roleAtLeast(role, 'editor')) throw new HttpError(403, 'requires editor role in workspace');
    const name = typeof req.body.name === 'string' && req.body.name.trim() ? req.body.name.trim().slice(0, 120) : 'Untitled board';
    const id = await createBoard(ctx, req.params.workspaceId, name, u.id, req.body.template);
    res.json({ id, name });
  }));

  r.get('/boards/:boardId', ctx.perms.require('viewer'), ah(async (req, res) => {
    const { rows } = await ctx.db.query(
      'SELECT b.id, b.name, b.workspace_id, w.name AS workspace_name FROM boards b JOIN workspaces w ON w.id = b.workspace_id WHERE b.id = $1',
      [req.params.boardId]);
    if (!rows[0]) throw new HttpError(404, 'board not found');
    res.json({ board: rows[0], role: roleOf(req) });
  }));

  r.patch('/boards/:boardId', ctx.perms.require('editor'), ah(async (req, res) => {
    const name = str(req.body.name, 'name', 120);
    await ctx.db.query('UPDATE boards SET name = $1, updated_at = now() WHERE id = $2', [name, req.params.boardId]);
    res.json({ ok: true });
  }));

  r.delete('/boards/:boardId', ctx.perms.require('owner'), ah(async (req, res) => {
    const id = req.params.boardId;
    await ctx.db.query('DELETE FROM boards WHERE id = $1', [id]);
    await ctx.db.query('DELETE FROM board_updates WHERE board_id = $1', [id]);
    await ctx.db.query('DELETE FROM board_snapshots WHERE board_id = $1', [id]);
    await ctx.db.query('DELETE FROM board_versions WHERE board_id = $1', [id]);
    ctx.perms.invalidate(id);
    res.json({ ok: true });
  }));

  // ---- board members ----
  r.get('/boards/:boardId/members', ctx.perms.require('viewer'), ah(async (req, res) => {
    const { rows } = await ctx.db.query(
      `SELECT u.id, u.name, u.email, m.role, m.src FROM (
         SELECT user_id, role, 'board' AS src FROM board_members WHERE board_id = $1
         UNION ALL
         SELECT wm.user_id, wm.role, 'workspace' AS src FROM boards b JOIN workspace_members wm ON wm.workspace_id = b.workspace_id WHERE b.id = $1
       ) m JOIN users u ON u.id = m.user_id`, [req.params.boardId]);
    const best = new Map<string, any>();
    for (const m of rows) if (!best.has(m.id) || roleRank(m.role) > roleRank(best.get(m.id).role)) best.set(m.id, m);
    res.json({ members: [...best.values()].map((m) => ({ id: m.id, name: m.name, email: m.email, role: m.role, color: colorFor(m.id) })) });
  }));

  r.post('/boards/:boardId/members', ctx.perms.require('owner'), ah(async (req, res) => {
    const role = req.body.role ?? 'editor';
    if (!isRole(role)) throw new HttpError(400, 'invalid role');
    const target = await userByEmail(ctx, str(req.body.email, 'email'));
    await ctx.db.query(
      `INSERT INTO board_members (board_id, user_id, role) VALUES ($1,$2,$3)
       ON CONFLICT (board_id, user_id) DO UPDATE SET role = EXCLUDED.role`, [req.params.boardId, target.id, role]);
    ctx.perms.invalidate(req.params.boardId);
    res.json({ ok: true });
  }));

  r.delete('/boards/:boardId/members/:userId', ctx.perms.require('owner'), ah(async (req, res) => {
    if (req.params.userId === userOf(req).id) throw new HttpError(400, 'owners cannot remove themselves');
    await ctx.db.query('DELETE FROM board_members WHERE board_id = $1 AND user_id = $2', [req.params.boardId, req.params.userId]);
    ctx.perms.invalidate(req.params.boardId);
    res.json({ ok: true });
  }));

  // ---- share links ----
  r.get('/boards/:boardId/shares', ctx.perms.require('owner'), ah(async (req, res) => {
    const { rows } = await ctx.db.query(
      'SELECT token, role, created_at FROM share_links WHERE board_id = $1 AND NOT revoked ORDER BY created_at DESC', [req.params.boardId]);
    res.json({ shares: rows });
  }));

  r.post('/boards/:boardId/shares', ctx.perms.require('owner'), ah(async (req, res) => {
    const role = req.body.role ?? 'viewer';
    if (!isRole(role) || role === 'owner') throw new HttpError(400, 'share links can grant editor, commenter or viewer');
    const token = nanoid(24);
    await ctx.db.query('INSERT INTO share_links (token, board_id, role, created_by) VALUES ($1,$2,$3,$4)', [token, req.params.boardId, role, userOf(req).id]);
    res.json({ token, role, path: `/join/${token}` });
  }));

  r.delete('/boards/:boardId/shares/:token', ctx.perms.require('owner'), ah(async (req, res) => {
    await ctx.db.query('UPDATE share_links SET revoked = true WHERE token = $1 AND board_id = $2', [req.params.token, req.params.boardId]);
    res.json({ ok: true });
  }));

  r.get('/share/:token', ah(async (req, res) => {
    const { rows } = await ctx.db.query(
      `SELECT s.role, s.board_id, b.name FROM share_links s JOIN boards b ON b.id = s.board_id WHERE s.token = $1 AND NOT s.revoked`, [req.params.token]);
    if (!rows[0]) throw new HttpError(404, 'link is invalid or revoked');
    res.json({ board_id: rows[0].board_id, board_name: rows[0].name, role: rows[0].role });
  }));

  r.post('/share/:token/join', ah(async (req, res) => {
    const u = userOf(req);
    const { rows } = await ctx.db.query('SELECT role, board_id FROM share_links WHERE token = $1 AND NOT revoked', [req.params.token]);
    if (!rows[0]) throw new HttpError(404, 'link is invalid or revoked');
    const { board_id, role } = rows[0];
    const current = await ctx.perms.boardRole(u.id, board_id);
    if (roleRank(current) < roleRank(role)) {
      // a share link never downgrades an existing member
      await ctx.db.query(
        `INSERT INTO board_members (board_id, user_id, role) VALUES ($1,$2,$3)
         ON CONFLICT (board_id, user_id) DO UPDATE SET role = EXCLUDED.role`, [board_id, u.id, role]);
      ctx.perms.invalidate(board_id);
    }
    res.json({ board_id, role: roleRank(current) > roleRank(role) ? current : role });
  }));

  return r;
}

async function userByEmail(ctx: Ctx, email: string) {
  const { rows } = await ctx.db.query('SELECT id, name FROM users WHERE email = $1', [email.toLowerCase()]);
  if (!rows[0]) throw new HttpError(404, 'no user with that email (they need to sign up first, or use a share link)');
  return rows[0] as { id: string; name: string };
}
