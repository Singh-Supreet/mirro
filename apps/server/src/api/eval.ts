import { Router } from 'express';
import { nanoid } from 'nanoid';
import { createUser, signToken } from '../auth';
import type { Ctx } from '../ctx';
import { ah } from './util';

/**
 * Automated-test hooks (enabled only with EVAL_HOOKS=1).
 * POST /api/eval/session → a fresh board with one user per role.
 */
export function evalRoutes(ctx: Ctx) {
  const r = Router();
  r.post('/eval/session', ah(async (req, res) => {
    const tag = nanoid(8).toLowerCase();
    const out = await ctx.db.tx(async (q) => {
      const roles = ['owner', 'editor', 'commenter', 'viewer'] as const;
      const users: Record<string, { id: string; name: string }> = {};
      for (const role of roles) {
        users[role] = await createUser(q, {
          email: `eval-${role}-${tag}@mirro.test`,
          name: `${role[0].toUpperCase()}${role.slice(1)} ${tag.slice(0, 4)}`,
          password: nanoid(16),
        });
      }
      const wsId = 'w_' + nanoid(10);
      const boardId = 'b_' + nanoid(12);
      await q.query('INSERT INTO workspaces (id, name, owner_id) VALUES ($1,$2,$3)', [wsId, `Eval ${tag}`, users.owner.id]);
      await q.query('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1,$2,$3)', [wsId, users.owner.id, 'owner']);
      await q.query('INSERT INTO boards (id, workspace_id, name, created_by) VALUES ($1,$2,$3,$4)', [boardId, wsId, `Eval board ${tag}`, users.owner.id]);
      for (const role of roles) {
        await q.query('INSERT INTO board_members (board_id, user_id, role) VALUES ($1,$2,$3)', [boardId, users[role].id, role]);
      }
      return { boardId, users };
    });
    const base = `${req.protocol}://${req.get('host')}`;
    const tokens = Object.fromEntries(Object.entries(out.users).map(([role, u]) => [`${role}_token`, signToken(u)]));
    res.json({
      board_id: out.boardId,
      ...tokens,
      // extras (not required by the brief): direct browser links per role
      board_url: `${base}/board/${out.boardId}`,
      urls: Object.fromEntries(Object.entries(tokens).map(([k, t]) => [k.replace('_token', ''), `${base}/board/${out.boardId}?token=${t}`])),
    });
  }));
  return r;
}
