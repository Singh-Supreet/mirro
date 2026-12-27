import { Router } from 'express';
import type { Op } from '@mirro/shared';
import { HttpError, requireAuth, userOf } from '../auth';
import type { Ctx } from '../ctx';
import { enqueueJob, publicJob, type AiHost, type JobRow } from '../ai/jobs';
import { JOB_KINDS, type JobKind } from '../ai/tasks';
import { llmEnabled } from '../ai/llm';
import { AI_AUTHOR_ID, insertComment } from './comments';
import { ah } from './util';

/** AiHost backed by the in-process DocManager (inline worker, and the internal API). */
export function localHost(ctx: Ctx): AiHost {
  return {
    objects: (boardId) => ctx.docs.objects(boardId),
    applyOps: (boardId, ops, origin) => ctx.docs.applyOps(boardId, ops, origin),
    emit: (boardId, ev) => ctx.docs.emitEvent(boardId, ev),
    addComment: async (boardId, objectId, body) =>
      (await insertComment(ctx, { boardId, objectId, parentId: null, authorId: AI_AUTHOR_ID, authorName: 'Mirro AI', body })).id,
  };
}

export function aiRoutes(ctx: Ctx, kick: () => void) {
  const r = Router();

  // ---- internal API used by a separately deployed worker ----
  const internal = Router();
  internal.use((req, res, next) => (req.headers['x-internal-secret'] === ctx.config.internalSecret ? next() : res.status(403).json({ error: 'forbidden' })));
  const host = localHost(ctx);
  internal.get('/boards/:boardId/objects', ah(async (req, res) => res.json({ objects: await host.objects(req.params.boardId) })));
  internal.post('/boards/:boardId/apply', ah(async (req, res) =>
    res.json({ inverse: await host.applyOps(req.params.boardId, req.body.ops as Op[], req.body.origin) })));
  internal.post('/boards/:boardId/event', ah(async (req, res) => {
    host.emit(req.params.boardId, req.body);
    res.json({ ok: true });
  }));
  internal.post('/boards/:boardId/comments', ah(async (req, res) =>
    res.json({ id: await host.addComment(req.params.boardId, req.body.object_id ?? null, String(req.body.body ?? '')) })));
  r.use('/internal', internal);

  // ---- public AI API ----
  r.get('/ai/status', (_req, res) => res.json({ llm: llmEnabled(), model: llmEnabled() ? ctx.config.llm.model : null, worker: ctx.config.workerMode }));

  // critique only leaves comments, so commenters may run it; the rest edit the board.
  r.post('/boards/:boardId/ai/:kind', requireAuth, (req, res, next) =>
    ctx.perms.require(req.params.kind === 'critique' ? 'commenter' : 'editor')(req, res, next),
  ah(async (req, res) => {
    const kind = req.params.kind as JobKind;
    if (!JOB_KINDS.includes(kind)) throw new HttpError(404, 'unknown AI action');
    const u = userOf(req);
    const b = req.body ?? {};
    const input = {
      ids: Array.isArray(b.ids) ? b.ids.map(String).slice(0, 2000) : undefined,
      prompt: typeof b.prompt === 'string' ? b.prompt.slice(0, 2000) : undefined,
      x: Number.isFinite(b.x) ? Number(b.x) : undefined,
      y: Number.isFinite(b.y) ? Number(b.y) : undefined,
    };
    const job = await enqueueJob(ctx.db, { boardId: req.params.boardId, userId: u.id, kind, input });
    ctx.docs.emitEvent(req.params.boardId, { kind: 'job', jobId: job.id, status: 'queued', progress: 0, message: 'Queued' });
    kick();
    res.status(202).json({ job: publicJob(job) });
  }));

  r.get('/boards/:boardId/ai/jobs', requireAuth, ctx.perms.require('viewer'), ah(async (req, res) => {
    const { rows } = await ctx.db.query<JobRow>(
      `SELECT j.*, u.name AS user_name FROM ai_jobs j LEFT JOIN users u ON u.id = j.user_id
       WHERE j.board_id = $1 ORDER BY j.created_at DESC LIMIT 30`, [req.params.boardId]);
    res.json({ jobs: rows.map((j: any) => ({ ...publicJob(j), user_name: j.user_name })) });
  }));

  const loadJob = async (jobId: string, userId: string, min: 'viewer' | 'editor') => {
    const { rows } = await ctx.db.query<JobRow>('SELECT * FROM ai_jobs WHERE id = $1', [jobId]);
    const job = rows[0];
    if (!job) throw new HttpError(404, 'job not found');
    const role = await ctx.perms.boardRole(userId, job.board_id);
    if (!role) throw new HttpError(404, 'job not found');
    if (min === 'editor' && !['editor', 'owner'].includes(role)) throw new HttpError(403, 'requires editor role');
    return job;
  };

  r.get('/ai/jobs/:jobId', requireAuth, ah(async (req, res) => {
    res.json({ job: publicJob(await loadJob(req.params.jobId, userOf(req).id, 'viewer')) });
  }));

  /**
   * Undo an AI result for EVERYONE. Any editor can do it, not only the requester.
   * We apply the stored inverse ops as a new CRDT transaction. Inverse updates
   * carry `expect` values, so a field a human changed after the AI ran is left alone.
   * The claim (UPDATE … WHERE undone = false) makes concurrent clicks safe.
   */
  r.post('/ai/jobs/:jobId/undo', requireAuth, ah(async (req, res) => {
    const u = userOf(req);
    const job = await loadJob(req.params.jobId, u.id, 'editor');
    const { rows } = await ctx.db.query<JobRow>(
      `UPDATE ai_jobs SET undone = true, updated_at = now() WHERE id = $1 AND status = 'done' AND NOT undone RETURNING *`, [job.id]);
    if (!rows[0]) throw new HttpError(409, 'nothing to undo');
    const redo = await ctx.docs.applyOps(job.board_id, JSON.parse(rows[0].undo_ops || '[]'), { kind: 'ai-undo', jobId: job.id, userId: u.id });
    const result = rows[0].result ? JSON.parse(rows[0].result) : {};
    if (result.commentIds?.length) {
      await ctx.db.query('DELETE FROM comments WHERE id = ANY($1) OR parent_id = ANY($1)', [result.commentIds]);
      ctx.docs.emitEvent(job.board_id, { kind: 'comments' });
    }
    await ctx.db.query('UPDATE ai_jobs SET redo_ops = $1 WHERE id = $2', [JSON.stringify(redo), job.id]);
    ctx.docs.emitEvent(job.board_id, { kind: 'job', jobId: job.id, status: 'undone', progress: 100, message: `Undone by ${u.name}` });
    res.json({ ok: true, changed: redo.length });
  }));

  r.post('/ai/jobs/:jobId/redo', requireAuth, ah(async (req, res) => {
    const u = userOf(req);
    const job = await loadJob(req.params.jobId, u.id, 'editor');
    const { rows } = await ctx.db.query<JobRow>(
      `UPDATE ai_jobs SET undone = false, updated_at = now() WHERE id = $1 AND status = 'done' AND undone RETURNING *`, [job.id]);
    if (!rows[0]) throw new HttpError(409, 'nothing to redo');
    const undo = await ctx.docs.applyOps(job.board_id, JSON.parse(rows[0].redo_ops || '[]'), { kind: 'ai-redo', jobId: job.id, userId: u.id });
    const result = rows[0].result ? JSON.parse(rows[0].result) : {};
    if (result.comments?.length) {
      const ids: string[] = [];
      for (const c of result.comments) ids.push(await localHost(ctx).addComment(job.board_id, c.object_id, c.body));
      await ctx.db.query('UPDATE ai_jobs SET result = $1 WHERE id = $2', [JSON.stringify({ ...result, commentIds: ids }), job.id]);
    }
    await ctx.db.query('UPDATE ai_jobs SET undo_ops = $1 WHERE id = $2', [JSON.stringify(undo), job.id]);
    ctx.docs.emitEvent(job.board_id, { kind: 'job', jobId: job.id, status: 'done', progress: 100, message: `Redone by ${u.name}` });
    res.json({ ok: true, changed: undo.length });
  }));

  return r;
}
