import { Router } from 'express';
import { nanoid } from 'nanoid';
import { HttpError, requireAuth, userOf } from '../auth';
import type { Ctx } from '../ctx';
import { roleOf } from '../permissions';
import { ah, str } from './util';

export const AI_AUTHOR_ID = 'mirro-ai';

/** Find board members mentioned as @Name, @first-name or @email-local-part. */
export function findMentions(body: string, members: { id: string; name: string; email: string }[]): string[] {
  const lower = body.toLowerCase();
  const out = new Set<string>();
  for (const m of members) {
    const handles = [m.name, m.name.split(/\s+/)[0], m.name.replace(/\s+/g, ''), m.email?.split('@')[0]]
      .filter(Boolean).map((h) => '@' + h.toLowerCase());
    for (const h of handles) {
      const i = lower.indexOf(h);
      if (i >= 0 && !/[a-z0-9]/.test(lower[i + h.length] ?? '')) out.add(m.id);
    }
  }
  return [...out];
}

export async function boardMembers(ctx: Ctx, boardId: string) {
  const { rows } = await ctx.db.query(
    `SELECT DISTINCT u.id, u.name, u.email FROM users u WHERE u.id IN (
       SELECT user_id FROM board_members WHERE board_id = $1
       UNION SELECT wm.user_id FROM boards b JOIN workspace_members wm ON wm.workspace_id = b.workspace_id WHERE b.id = $1)`,
    [boardId]);
  return rows as { id: string; name: string; email: string }[];
}

export async function insertComment(
  ctx: Ctx,
  c: { boardId: string; objectId: string | null; parentId: string | null; authorId: string; authorName: string; body: string },
) {
  const id = 'c_' + nanoid(12);
  await ctx.db.query(
    'INSERT INTO comments (id, board_id, object_id, parent_id, author_id, body) VALUES ($1,$2,$3,$4,$5,$6)',
    [id, c.boardId, c.objectId, c.parentId, c.authorId, c.body]);

  // Notifications: @mentions, plus the author of the thread being replied to.
  const members = await boardMembers(ctx, c.boardId);
  const notify = new Map<string, string>();
  for (const uid of findMentions(c.body, members)) notify.set(uid, 'mention');
  if (c.parentId) {
    const { rows } = await ctx.db.query('SELECT author_id FROM comments WHERE id = $1', [c.parentId]);
    if (rows[0] && !notify.has(rows[0].author_id)) notify.set(rows[0].author_id, 'reply');
  }
  notify.delete(c.authorId);
  const { rows: b } = await ctx.db.query('SELECT name FROM boards WHERE id = $1', [c.boardId]);
  for (const [uid, kind] of notify) {
    if (!members.some((m) => m.id === uid)) continue;
    await ctx.db.query('INSERT INTO notifications (id, user_id, board_id, kind, payload) VALUES ($1,$2,$3,$4,$5)', [
      'n_' + nanoid(12), uid, c.boardId, kind,
      JSON.stringify({ comment_id: id, object_id: c.objectId, author: c.authorName, board_name: b[0]?.name ?? '', excerpt: c.body.slice(0, 140) }),
    ]);
  }
  ctx.docs.emitEvent(c.boardId, { kind: 'comments' });
  return { id, notified: [...notify.keys()] };
}

export function commentRoutes(ctx: Ctx) {
  const r = Router();
  r.use(requireAuth);

  r.get('/boards/:boardId/comments', ctx.perms.require('viewer'), ah(async (req, res) => {
    const { rows } = await ctx.db.query(
      `SELECT c.id, c.object_id, c.parent_id, c.author_id, c.body, c.resolved, c.created_at,
              COALESCE(u.name, CASE WHEN c.author_id = '${AI_AUTHOR_ID}' THEN 'Mirro AI' ELSE 'Unknown' END) AS author_name
       FROM comments c LEFT JOIN users u ON u.id = c.author_id
       WHERE c.board_id = $1 ORDER BY c.created_at`, [req.params.boardId]);
    res.json({ comments: rows });
  }));

  r.post('/boards/:boardId/comments', ctx.perms.require('commenter'), ah(async (req, res) => {
    const u = userOf(req);
    const body = str(req.body.body, 'body', 4000);
    const parentId = typeof req.body.parent_id === 'string' ? req.body.parent_id : null;
    let objectId = typeof req.body.object_id === 'string' ? req.body.object_id : null;
    if (parentId) {
      const { rows } = await ctx.db.query('SELECT object_id FROM comments WHERE id = $1 AND board_id = $2', [parentId, req.params.boardId]);
      if (!rows[0]) throw new HttpError(404, 'parent comment not found');
      objectId = rows[0].object_id;
    }
    res.json(await insertComment(ctx, { boardId: req.params.boardId, objectId, parentId, authorId: u.id, authorName: u.name, body }));
  }));

  r.patch('/boards/:boardId/comments/:commentId', ctx.perms.require('commenter'), ah(async (req, res) => {
    const u = userOf(req);
    const { rows } = await ctx.db.query('SELECT author_id FROM comments WHERE id = $1 AND board_id = $2', [req.params.commentId, req.params.boardId]);
    if (!rows[0]) throw new HttpError(404, 'comment not found');
    if (typeof req.body.resolved === 'boolean') {
      await ctx.db.query('UPDATE comments SET resolved = $1 WHERE id = $2 OR parent_id = $2', [req.body.resolved, req.params.commentId]);
    }
    if (typeof req.body.body === 'string') {
      if (rows[0].author_id !== u.id) throw new HttpError(403, 'only the author can edit a comment');
      await ctx.db.query('UPDATE comments SET body = $1 WHERE id = $2', [req.body.body.slice(0, 4000), req.params.commentId]);
    }
    ctx.docs.emitEvent(req.params.boardId, { kind: 'comments' });
    res.json({ ok: true });
  }));

  r.delete('/boards/:boardId/comments/:commentId', ctx.perms.require('commenter'), ah(async (req, res) => {
    const u = userOf(req);
    const { rows } = await ctx.db.query('SELECT author_id FROM comments WHERE id = $1 AND board_id = $2', [req.params.commentId, req.params.boardId]);
    if (!rows[0]) throw new HttpError(404, 'comment not found');
    if (rows[0].author_id !== u.id && roleOf(req) !== 'owner') throw new HttpError(403, 'only the author or the board owner can delete');
    await ctx.db.query('DELETE FROM comments WHERE id = $1 OR parent_id = $1', [req.params.commentId]);
    ctx.docs.emitEvent(req.params.boardId, { kind: 'comments' });
    res.json({ ok: true });
  }));

  // ---- notifications ----
  r.get('/notifications', ah(async (req, res) => {
    const u = userOf(req);
    const { rows } = await ctx.db.query(
      'SELECT id, board_id, kind, payload, read, created_at FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50', [u.id]);
    res.json({
      notifications: rows.map((n) => ({ ...n, payload: JSON.parse(n.payload) })),
      unread: rows.filter((n) => !n.read).length,
    });
  }));

  r.post('/notifications/read', ah(async (req, res) => {
    const u = userOf(req);
    if (Array.isArray(req.body?.ids) && req.body.ids.length) {
      await ctx.db.query('UPDATE notifications SET read = true WHERE user_id = $1 AND id = ANY($2)', [u.id, req.body.ids.map(String)]);
    } else {
      await ctx.db.query('UPDATE notifications SET read = true WHERE user_id = $1', [u.id]);
    }
    res.json({ ok: true });
  }));

  return r;
}
