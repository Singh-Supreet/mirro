import { nanoid } from 'nanoid';
import type { BoardEvent, BoardObject, Op } from '@mirro/shared';
import type { Db } from '../db';
import { callLlmJson, type LlmFn } from './llm';
import { TASKS, TaskError, type JobKind, type TaskInput } from './tasks';

/**
 * What the worker needs from the realtime server. Inline mode implements this
 * with the in-process DocManager; separate-process mode implements it over the
 * server's internal HTTP API. Either way the edit is one Yjs transaction on
 * the live board doc, broadcast to every client like a human edit.
 */
export interface AiHost {
  objects(boardId: string): Promise<BoardObject[]>;
  applyOps(boardId: string, ops: Op[], origin: { kind: string; jobId: string }): Promise<Op[]>;
  emit(boardId: string, ev: BoardEvent): void | Promise<void>;
  addComment(boardId: string, objectId: string | null, body: string): Promise<string>;
}

export interface JobRow {
  id: string;
  board_id: string;
  user_id: string;
  kind: JobKind;
  input: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  progress: number;
  message: string | null;
  result: string | null;
  undo_ops: string | null;
  redo_ops: string | null;
  undone: boolean;
  created_at: string;
}

export function publicJob(j: JobRow) {
  return {
    id: j.id, board_id: j.board_id, user_id: j.user_id, kind: j.kind, status: j.status, progress: j.progress,
    message: j.message, undone: j.undone, created_at: j.created_at,
    result: j.result ? JSON.parse(j.result) : null,
    undoable: j.status === 'done' && !!j.undo_ops && !j.undone,
    redoable: j.status === 'done' && j.undone && !!j.redo_ops,
  };
}

export async function enqueueJob(db: Db, j: { boardId: string; userId: string; kind: JobKind; input: TaskInput }): Promise<JobRow> {
  const id = 'j_' + nanoid(12);
  const { rows } = await db.query<JobRow>(
    `INSERT INTO ai_jobs (id, board_id, user_id, kind, input, status, progress, message)
     VALUES ($1,$2,$3,$4,$5,'queued',0,'Queued') RETURNING *`,
    [id, j.boardId, j.userId, j.kind, JSON.stringify(j.input ?? {})]);
  return rows[0];
}

/**
 * Claim the oldest queued job atomically. FOR UPDATE SKIP LOCKED lets several
 * worker processes poll the same table without ever running a job twice.
 * Jobs stuck in "running" for 5 minutes (crashed worker) are re-queued.
 */
async function claim(db: Db, workerId: string): Promise<JobRow | null> {
  await db.query(
    `UPDATE ai_jobs SET status = 'queued', locked_by = NULL WHERE status = 'running' AND updated_at < now() - interval '5 minutes'`);
  const { rows } = await db.query<JobRow>(
    `UPDATE ai_jobs SET status = 'running', locked_by = $1, progress = 5, message = 'Starting…', updated_at = now()
     WHERE id = (SELECT id FROM ai_jobs WHERE status = 'queued' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING *`, [workerId]);
  return rows[0] ?? null;
}

export async function runJob(db: Db, host: AiHost, job: JobRow, llm: LlmFn = callLlmJson) {
  const progress = async (pct: number, message: string) => {
    await db.query('UPDATE ai_jobs SET progress = $1, message = $2, updated_at = now() WHERE id = $3', [pct, message, job.id]);
    await host.emit(job.board_id, { kind: 'job', jobId: job.id, status: 'running', progress: pct, message });
  };
  try {
    await progress(10, 'Reading the board…');
    const objects = await host.objects(job.board_id);
    const result = await TASKS[job.kind]({ jobId: job.id, input: JSON.parse(job.input || '{}'), objects, llm, progress });
    await progress(85, 'Applying changes for everyone…');
    // The AI result lands as ONE CRDT transaction; we keep its inverse for undo.
    const undo = result.ops.length ? await host.applyOps(job.board_id, result.ops, { kind: 'ai', jobId: job.id }) : [];
    const commentIds: string[] = [];
    for (const c of result.comments ?? []) commentIds.push(await host.addComment(job.board_id, c.object_id, c.body));
    const message = result.message + (result.usedFallback ? ' (offline heuristic — no LLM response)' : '');
    await db.query(
      `UPDATE ai_jobs SET status = 'done', progress = 100, message = $1, result = $2, undo_ops = $3, updated_at = now() WHERE id = $4`,
      [message, JSON.stringify({ ...((result.data as object) ?? {}), commentIds, comments: result.comments ?? [], usedFallback: result.usedFallback }),
        JSON.stringify(undo), job.id]);
    await host.emit(job.board_id, { kind: 'job', jobId: job.id, status: 'done', progress: 100, message });
  } catch (e: any) {
    const message = e instanceof TaskError ? e.message : `Failed: ${e?.message ?? e}`;
    if (!(e instanceof TaskError)) console.error('[worker] job failed', job.id, e);
    await db.query(`UPDATE ai_jobs SET status = 'failed', message = $1, updated_at = now() WHERE id = $2`, [message, job.id]);
    await host.emit(job.board_id, { kind: 'job', jobId: job.id, status: 'failed', progress: 100, message });
  }
}

export function startWorker(db: Db, host: AiHost, opts: { workerId: string; concurrency?: number; pollMs?: number }) {
  let stopped = false;
  let active = 0;
  let wake: (() => void) | null = null;
  const max = opts.concurrency ?? 3;
  const loop = async () => {
    while (!stopped) {
      if (active < max) {
        let job: JobRow | null = null;
        try {
          job = await claim(db, opts.workerId);
        } catch (e) {
          console.error('[worker] claim failed', e);
        }
        if (job) {
          active++;
          void runJob(db, host, job).finally(() => {
            active--;
            wake?.();
          });
          continue;
        }
      }
      await new Promise<void>((r) => {
        wake = r;
        setTimeout(r, opts.pollMs ?? 700).unref?.();
      });
      wake = null;
    }
  };
  void loop();
  return {
    kick: () => wake?.(),
    stop: () => {
      stopped = true;
      wake?.();
    },
  };
}
