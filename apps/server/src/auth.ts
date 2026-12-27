import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { NextFunction, Request, Response } from 'express';
import { nanoid } from 'nanoid';
import { config } from './config';
import type { Queryable } from './db';

export interface AuthUser {
  id: string;
  name: string;
  email?: string;
}

export const hashPassword = (pw: string) => bcrypt.hash(pw, 8);
export const verifyPassword = (pw: string, hash: string) => bcrypt.compare(pw, hash);

export function signToken(user: AuthUser): string {
  return jwt.sign({ sub: user.id, name: user.name }, config.jwtSecret, { expiresIn: '30d' });
}

export function verifyToken(token: string | undefined | null): AuthUser | null {
  if (!token) return null;
  try {
    const p = jwt.verify(token, config.jwtSecret) as jwt.JwtPayload;
    if (!p.sub) return null;
    return { id: String(p.sub), name: String(p.name ?? 'User') };
  } catch {
    return null;
  }
}

export function tokenFromRequest(req: Request): string | null {
  const h = req.headers.authorization;
  if (h?.startsWith('Bearer ')) return h.slice(7).trim();
  if (typeof req.query.token === 'string') return req.query.token;
  return null;
}

export function userOf(req: Request): AuthUser {
  const u = (req as any).user as AuthUser | undefined;
  if (!u) throw new HttpError(401, 'unauthorized');
  return u;
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const u = verifyToken(tokenFromRequest(req));
  if (!u) return res.status(401).json({ error: 'unauthorized' });
  (req as any).user = u;
  next();
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function createUser(q: Queryable, input: { email: string; name: string; password: string }): Promise<AuthUser> {
  const id = 'u_' + nanoid(12);
  const email = input.email.trim().toLowerCase();
  await q.query('INSERT INTO users (id, email, name, password_hash) VALUES ($1,$2,$3,$4)', [
    id,
    email,
    input.name.trim().slice(0, 80) || email.split('@')[0],
    await hashPassword(input.password),
  ]);
  return { id, name: input.name, email };
}

const AVATAR_COLORS = ['#E5484D', '#F76B15', '#FFC53D', '#46A758', '#12A594', '#0090FF', '#3E63DD', '#8E4EC6', '#D6409F'];
export function colorFor(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}
