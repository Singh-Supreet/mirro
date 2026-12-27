import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer, waitFor } from './helpers';

let s: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => { s = await startServer(); });
afterAll(async () => { await s.close(); });

const session = async () => (await s.api('POST', '/api/eval/session')).body;
async function runJob(boardId: string, token: string, kind: string, body: unknown) {
  const r = await s.api('POST', `/api/boards/${boardId}/ai/${kind}`, token, body);
  expect(r.status).toBe(202);
  let job: any;
  await waitFor(async () => {
    job = (await s.api('GET', `/api/ai/jobs/${r.body.job.id}`, token)).body.job;
    return job.status === 'done' || job.status === 'failed';
  }, 10000);
  return job;
}

describe('AI facilitator (fallback, no LLM key)', () => {
  it('cluster → frames + moved notes; undo keeps a later human move; redo works', async () => {
    const e = await session();
    const texts = ['slow deploy pipeline', 'deploy breaks often', 'great team spirit', 'team lunch was fun', 'flaky tests in CI', 'tests take too long'];
    const ids: string[] = [];
    for (const [i, t] of texts.entries()) ids.push((await s.api('POST', `/api/boards/${e.board_id}/objects`, e.editor_token, { type: 'sticky', x: i * 300, y: 0, text: t })).body.id);
    const job = await runJob(e.board_id, e.editor_token, 'cluster', { ids });
    expect(job.status).toBe('done');
    expect(job.undoable).toBe(true);
    let objs = (await s.api('GET', `/api/boards/${e.board_id}/objects`, e.viewer_token)).body.objects;
    const frames = objs.filter((o: any) => o.type === 'frame');
    expect(frames.length).toBeGreaterThanOrEqual(2);
    const movedByAi = objs.find((o: any) => o.id === ids[1]);
    expect(movedByAi.x).not.toBe(300);

    // a human moves one note after the AI did
    await s.api('PATCH', `/api/boards/${e.board_id}/objects/${ids[0]}`, e.owner_token, { x: 12345 });
    // a DIFFERENT editor (the owner) undoes the AI job
    expect((await s.api('POST', `/api/ai/jobs/${job.id}/undo`, e.owner_token)).status).toBe(200);
    objs = (await s.api('GET', `/api/boards/${e.board_id}/objects`, e.viewer_token)).body.objects;
    expect(objs.filter((o: any) => o.type === 'frame')).toHaveLength(0);
    expect(objs.find((o: any) => o.id === ids[0]).x).toBe(12345); // human edit kept
    expect(objs.find((o: any) => o.id === ids[1]).x).toBe(300); // AI move reverted
    expect((await s.api('POST', `/api/ai/jobs/${job.id}/undo`, e.owner_token)).status).toBe(409);
    expect((await s.api('POST', `/api/ai/jobs/${job.id}/undo`, e.viewer_token)).status).toBe(403);

    expect((await s.api('POST', `/api/ai/jobs/${job.id}/redo`, e.editor_token)).status).toBe(200);
    objs = (await s.api('GET', `/api/boards/${e.board_id}/objects`, e.viewer_token)).body.objects;
    expect(objs.filter((o: any) => o.type === 'frame').length).toBe(frames.length);
  });

  it('text to diagram creates shapes and connectors bound to them', async () => {
    const e = await session();
    const job = await runJob(e.board_id, e.editor_token, 'diagram', { prompt: 'draw the architecture of a URL shortener', x: 0, y: 0 });
    expect(job.status).toBe('done');
    const objs = (await s.api('GET', `/api/boards/${e.board_id}/objects`, e.viewer_token)).body.objects;
    const shapes = objs.filter((o: any) => o.type === 'rect' || o.type === 'ellipse');
    const conns = objs.filter((o: any) => o.type === 'connector');
    expect(shapes.length).toBeGreaterThanOrEqual(5);
    expect(conns.length).toBeGreaterThanOrEqual(4);
    const ids = new Set(shapes.map((o: any) => o.id));
    expect(conns.every((c: any) => ids.has(c.from) && ids.has(c.to))).toBe(true);
  });

  it('summary adds a summary frame with action items', async () => {
    const e = await session();
    for (const t of ['We need to fix the login bug', 'Customers love the new UI', 'Schedule a design review', 'UI feels faster']) {
      await s.api('POST', `/api/boards/${e.board_id}/objects`, e.editor_token, { type: 'sticky', text: t });
    }
    const job = await runJob(e.board_id, e.editor_token, 'summary', {});
    expect(job.status).toBe('done');
    expect(job.result.action_items.length).toBeGreaterThanOrEqual(2);
    const objs = (await s.api('GET', `/api/boards/${e.board_id}/objects`, e.viewer_token)).body.objects;
    expect(objs.some((o: any) => o.type === 'frame' && o.text === 'AI board summary')).toBe(true);
  });

  it('critique leaves comments; undo removes them; commenter may run it', async () => {
    const e = await session();
    await runJob(e.board_id, e.editor_token, 'diagram', { prompt: 'url shortener' });
    const job = await runJob(e.board_id, e.commenter_token, 'critique', {});
    expect(job.status).toBe('done');
    let comments = (await s.api('GET', `/api/boards/${e.board_id}/comments`, e.viewer_token)).body.comments;
    expect(comments.length).toBeGreaterThanOrEqual(2);
    expect(comments.every((c: any) => c.author_name === 'Mirro AI')).toBe(true);
    await s.api('POST', `/api/ai/jobs/${job.id}/undo`, e.editor_token);
    comments = (await s.api('GET', `/api/boards/${e.board_id}/comments`, e.viewer_token)).body.comments;
    expect(comments).toHaveLength(0);
  });

  it('clustering with fewer than 2 notes fails gracefully; viewers cannot run AI', async () => {
    const e = await session();
    const job = await runJob(e.board_id, e.editor_token, 'cluster', { ids: [] });
    expect(job.status).toBe('failed');
    expect(job.message).toMatch(/at least 2/);
    expect((await s.api('POST', `/api/boards/${e.board_id}/ai/summary`, e.viewer_token, {})).status).toBe(403);
  });
});
