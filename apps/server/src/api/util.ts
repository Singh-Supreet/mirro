import type { NextFunction, Request, Response } from 'express';
import { HttpError } from '../auth';

/** Wrap an async route so thrown errors reach the error middleware. */
export const ah =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res, next).catch(next);

export function str(v: unknown, name: string, max = 500): string {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, `${name} is required`);
  return v.trim().slice(0, max);
}

export function errorHandler(err: any, _req: Request, res: Response, _next: NextFunction) {
  const status = err?.status ?? (err instanceof HttpError ? err.status : 500);
  if (status >= 500) console.error('[api]', err);
  res.status(status).json({ error: err?.message ?? 'internal error' });
}
