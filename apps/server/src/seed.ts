import { nanoid } from 'nanoid';
import { buildTemplate, ROLES, type Op } from '@mirro/shared';
import { createUser } from './auth';
import type { Ctx } from './ctx';

/** Shared demo password for the public test logins (documented in the README). */
export const DEMO_PASSWORD = 'mirro-demo';
export const DEMO_EMAIL = (role: string) => `${role}@mirro.demo`;

/**
 * Creates four demo accounts (one per role) that share a "Demo team" workspace
 * and a retro board, so a reviewer can log in as any role. Idempotent and safe
 * when several instances boot at once (advisory lock + existence check).
 */
export async function seedDemo(ctx: Ctx): Promise<string | null> {
  const created = await ctx.db.tx(async (q) => {
    await q.query('SELECT pg_advisory_xact_lock(424242)');
    const existing = await q.query('SELECT id FROM users WHERE email = $1', [DEMO_EMAIL('owner')]);
    if (existing.rows.length) return null;
    const users: Record<string, { id: string }> = {};
    for (const role of ROLES) {
      users[role] = await createUser(q, {
        email: DEMO_EMAIL(role),
        name: `${role[0].toUpperCase()}${role.slice(1)} Demo`,
        password: DEMO_PASSWORD,
      });
    }
    const wsId = 'w_' + nanoid(10);
    const boardId = 'b_' + nanoid(12);
    await q.query('INSERT INTO workspaces (id, name, owner_id) VALUES ($1,$2,$3)', [wsId, 'Demo team', users.owner.id]);
    for (const role of ROLES) {
      await q.query('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1,$2,$3)', [wsId, users[role].id, role]);
    }
    await q.query('INSERT INTO boards (id, workspace_id, name, created_by) VALUES ($1,$2,$3,$4)', [boardId, wsId, 'Sprint retro (demo)', users.owner.id]);
    for (const role of ROLES) {
      await q.query('INSERT INTO board_members (board_id, user_id, role) VALUES ($1,$2,$3)', [boardId, users[role].id, role]);
    }
    return { boardId, ownerId: users.owner.id };
  });
  if (!created) return null;
  const ops: Op[] = buildTemplate('retro', 0, 0).map((object) => ({ op: 'create', object: { ...object, createdBy: created.ownerId } }));
  await ctx.docs.applyOps(created.boardId, ops, { kind: 'template', userId: created.ownerId });
  return created.boardId;
}
