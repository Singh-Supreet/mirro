import type { NextFunction, Request, Response } from 'express';
import { isRole, roleAtLeast, roleRank, type Role } from '@mirro/shared';
import type { Db } from './db';
import { userOf } from './auth';

/**
 * Effective role on a board = the higher of the explicit board membership and
 * the workspace membership. Cached briefly because the sync server and the
 * REST API both check it on hot paths (many users hitting one board at once).
 */
export class Permissions {
  private cache = new Map<string, { role: Role | null; at: number }>();
  constructor(private db: Db, private ttlMs = 3000) {}

  async boardRole(userId: string, boardId: string): Promise<Role | null> {
    const key = userId + '|' + boardId;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.role;
    const { rows } = await this.db.query<{ role: string }>(
      `SELECT bm.role FROM board_members bm WHERE bm.board_id = $1 AND bm.user_id = $2
       UNION ALL
       SELECT wm.role FROM boards b JOIN workspace_members wm ON wm.workspace_id = b.workspace_id
       WHERE b.id = $1 AND wm.user_id = $2`,
      [boardId, userId],
    );
    let best: Role | null = null;
    for (const r of rows) if (isRole(r.role) && roleRank(r.role) > roleRank(best)) best = r.role;
    this.cache.set(key, { role: best, at: Date.now() });
    if (this.cache.size > 50_000) this.cache.clear();
    return best;
  }

  async workspaceRole(userId: string, workspaceId: string): Promise<Role | null> {
    const { rows } = await this.db.query<{ role: string }>(
      'SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
      [workspaceId, userId],
    );
    return rows[0] && isRole(rows[0].role) ? rows[0].role : null;
  }

  invalidate(boardId?: string) {
    if (!boardId) return this.cache.clear();
    for (const k of this.cache.keys()) if (k.endsWith('|' + boardId)) this.cache.delete(k);
  }

  /** Express middleware: 404 if the board is invisible to the user, 403 if the role is too low. */
  require(min: Role, param = 'boardId') {
    return async (req: Request, res: Response, next: NextFunction) => {
      try {
        const user = userOf(req);
        const boardId = req.params[param];
        const role = await this.boardRole(user.id, boardId);
        if (!role) return res.status(404).json({ error: 'board not found' });
        if (!roleAtLeast(role, min)) return res.status(403).json({ error: `requires ${min} role`, role });
        (req as any).role = role;
        next();
      } catch (e) {
        next(e);
      }
    };
  }
}

export const roleOf = (req: Request): Role => (req as any).role;
