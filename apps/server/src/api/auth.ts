import { Router } from 'express';
import { nanoid } from 'nanoid';
import { colorFor, createUser, HttpError, requireAuth, signToken, userOf, verifyPassword } from '../auth';
import type { Ctx } from '../ctx';
import { ah, str } from './util';

export function authRoutes(ctx: Ctx) {
  const r = Router();

  r.post('/auth/register', ah(async (req, res) => {
    const email = str(req.body.email, 'email', 200).toLowerCase();
    const password = str(req.body.password, 'password', 200);
    if (!/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, 'invalid email');
    if (password.length < 6) throw new HttpError(400, 'password must be at least 6 characters');
    const name = typeof req.body.name === 'string' && req.body.name.trim() ? req.body.name.trim() : email.split('@')[0];
    const { rows } = await ctx.db.query('SELECT 1 FROM users WHERE email = $1', [email]);
    if (rows.length) throw new HttpError(409, 'email already registered');
    const user = await ctx.db.tx(async (q) => {
      const u = await createUser(q, { email, name, password });
      // every new user gets a personal workspace
      const wsId = 'w_' + nanoid(10);
      await q.query('INSERT INTO workspaces (id, name, owner_id) VALUES ($1,$2,$3)', [wsId, `${u.name}'s workspace`, u.id]);
      await q.query('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1,$2,$3)', [wsId, u.id, 'owner']);
      return u;
    });
    res.json({ token: signToken(user), user: { ...user, color: colorFor(user.id) } });
  }));

  r.post('/auth/login', ah(async (req, res) => {
    const email = str(req.body.email, 'email', 200).toLowerCase();
    const password = str(req.body.password, 'password', 200);
    const { rows } = await ctx.db.query('SELECT id, name, email, password_hash FROM users WHERE email = $1', [email]);
    if (!rows[0] || !(await verifyPassword(password, rows[0].password_hash))) throw new HttpError(401, 'invalid email or password');
    const user = { id: rows[0].id, name: rows[0].name, email: rows[0].email };
    res.json({ token: signToken(user), user: { ...user, color: colorFor(user.id) } });
  }));

  r.get('/me', requireAuth, ah(async (req, res) => {
    const u = userOf(req);
    const { rows } = await ctx.db.query('SELECT id, name, email FROM users WHERE id = $1', [u.id]);
    if (!rows[0]) throw new HttpError(401, 'user no longer exists');
    res.json({ user: { ...rows[0], color: colorFor(u.id) } });
  }));

  return r;
}
