import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readObjects } from '@mirro/shared';
import { connectClient, startServer, waitFor } from './helpers';

let s: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => { s = await startServer(); });
afterAll(async () => { await s.close(); });

const session = async () => (await s.api('POST', '/api/eval/session')).body;

describe('eval hooks + objects', () => {
  it('session returns the exact shape', async () => {
    const r = await s.api('POST', '/api/eval/session');
    expect(r.status).toBe(200);
    for (const k of ['board_id', 'owner_token', 'editor_token', 'commenter_token', 'viewer_token']) expect(typeof r.body[k]).toBe('string');
  });

  it('create, list, patch through the CRDT', async () => {
    const e = await session();
    const c = await s.api('POST', `/api/boards/${e.board_id}/objects`, e.editor_token, { type: 'sticky', x: 10, y: 20, w: 100, h: 100, text: 'hi' });
    expect(c.status).toBe(200);
    expect(typeof c.body.id).toBe('string');
    const p = await s.api('PATCH', `/api/boards/${e.board_id}/objects/${c.body.id}`, e.editor_token, { x: 55, text: 'moved' });
    expect(p.status).toBe(200);
    const l = await s.api('GET', `/api/boards/${e.board_id}/objects`, e.viewer_token);
    expect(l.body.objects).toHaveLength(1);
    expect(l.body.objects[0]).toMatchObject({ id: c.body.id, type: 'sticky', x: 55, y: 20, w: 100, h: 100, text: 'moved' });
  });

  it('rejects invalid objects', async () => {
    const e = await session();
    expect((await s.api('POST', `/api/boards/${e.board_id}/objects`, e.editor_token, { type: 'blob' })).status).toBe(400);
    expect((await s.api('PATCH', `/api/boards/${e.board_id}/objects/nope`, e.editor_token, { x: 1 })).status).toBe(404);
  });
});

describe('roles enforced server-side', () => {
  it('viewer and commenter cannot write, owner/editor can, outsiders cannot see', async () => {
    const e = await session();
    const other = await session();
    const body = { type: 'rect', x: 0, y: 0, w: 10, h: 10, text: '' };
    expect((await s.api('POST', `/api/boards/${e.board_id}/objects`, e.viewer_token, body)).status).toBe(403);
    expect((await s.api('POST', `/api/boards/${e.board_id}/objects`, e.commenter_token, body)).status).toBe(403);
    expect((await s.api('POST', `/api/boards/${e.board_id}/objects`, e.owner_token, body)).status).toBe(200);
    expect((await s.api('GET', `/api/boards/${e.board_id}/objects`, other.owner_token)).status).toBe(404);
    expect((await s.api('GET', `/api/boards/${e.board_id}/objects`)).status).toBe(401);
    // commenter can comment, viewer cannot
    expect((await s.api('POST', `/api/boards/${e.board_id}/comments`, e.commenter_token, { body: 'ok' })).status).toBe(200);
    expect((await s.api('POST', `/api/boards/${e.board_id}/comments`, e.viewer_token, { body: 'no' })).status).toBe(403);
    // only owner manages share links
    expect((await s.api('POST', `/api/boards/${e.board_id}/shares`, e.editor_token, { role: 'viewer' })).status).toBe(403);
  });

  it('share link grants its role', async () => {
    const e = await session();
    const reg = await s.api('POST', '/api/auth/register', undefined, { email: `x${Date.now()}@t.io`, name: 'Sam', password: 'secret1' });
    const link = await s.api('POST', `/api/boards/${e.board_id}/shares`, e.owner_token, { role: 'editor' });
    expect((await s.api('GET', `/api/boards/${e.board_id}/objects`, reg.body.token)).status).toBe(404);
    const j = await s.api('POST', `/api/share/${link.body.token}/join`, reg.body.token);
    expect(j.body).toMatchObject({ board_id: e.board_id, role: 'editor' });
    expect((await s.api('POST', `/api/boards/${e.board_id}/objects`, reg.body.token, { type: 'text', text: 'x' })).status).toBe(200);
  });
});

describe('concurrency', () => {
  it('50 parallel creates from 2 users on a cold board are all kept', async () => {
    const e = await session();
    const reqs = Array.from({ length: 50 }, (_, i) =>
      s.api('POST', `/api/boards/${e.board_id}/objects`, i % 2 ? e.editor_token : e.owner_token, { type: 'sticky', x: i * 10, y: 0, w: 50, h: 50, text: `n${i}` }));
    const res = await Promise.all(reqs);
    expect(res.every((r) => r.status === 200)).toBe(true);
    const l = await s.api('GET', `/api/boards/${e.board_id}/objects`, e.viewer_token);
    expect(l.body.objects).toHaveLength(50);
  });
});

describe('websocket sync', () => {
  it('clients converge, REST writes appear live, viewer writes are dropped', async () => {
    const e = await session();
    const a = connectClient(s.port, e.board_id, e.editor_token);
    const b = connectClient(s.port, e.board_id, e.owner_token);
    const v = connectClient(s.port, e.board_id, e.viewer_token);
    await Promise.all([a.synced, b.synced, v.synced]);

    const { applyOps } = await import('@mirro/shared');
    applyOps(a.doc, [{ op: 'create', object: { id: 'from-a', type: 'sticky', x: 0, y: 0, w: 1, h: 1, text: 'a' } }], 'local');
    applyOps(b.doc, [{ op: 'create', object: { id: 'from-b', type: 'rect', x: 0, y: 0, w: 1, h: 1, text: 'b' } }], 'local');
    await s.api('POST', `/api/boards/${e.board_id}/objects`, e.editor_token, { id: 'from-rest', type: 'text', text: 'rest' });
    applyOps(v.doc, [{ op: 'create', object: { id: 'from-viewer', type: 'rect', x: 0, y: 0, w: 1, h: 1, text: 'v' } }], 'local');

    const ids = (d: any) => readObjects(d).map((o) => o.id).sort();
    await waitFor(() => ids(a.doc).length === 3 && ids(b.doc).length === 3);
    expect(ids(a.doc)).toEqual(['from-a', 'from-b', 'from-rest']);
    expect(ids(b.doc)).toEqual(ids(a.doc));
    await new Promise((r) => setTimeout(r, 200));
    const server = await s.api('GET', `/api/boards/${e.board_id}/objects`, e.viewer_token);
    expect(server.body.objects.map((o: any) => o.id).sort()).toEqual(['from-a', 'from-b', 'from-rest']);
    [a, b, v].forEach((c) => c.destroy());
  });

  it('offline edits merge on reconnect', async () => {
    const e = await session();
    const a = connectClient(s.port, e.board_id, e.editor_token);
    await a.synced;
    const { applyOps } = await import('@mirro/shared');
    applyOps(a.doc, [{ op: 'create', object: { id: 's1', type: 'sticky', x: 0, y: 0, w: 1, h: 1, text: 'one' } }], 'local');
    await waitFor(async () => (await s.api('GET', `/api/boards/${e.board_id}/objects`, e.viewer_token)).body.objects.length === 1);
    a.provider.disconnect();
    // while offline: local edit + a concurrent server-side edit on the same object
    applyOps(a.doc, [{ op: 'update', id: 's1', set: { text: 'offline text' } }], 'local');
    await s.api('PATCH', `/api/boards/${e.board_id}/objects/s1`, e.owner_token, { x: 999 });
    a.provider.connect();
    await waitFor(async () => {
      const o = (await s.api('GET', `/api/boards/${e.board_id}/objects`, e.viewer_token)).body.objects[0];
      return o.text === 'offline text' && o.x === 999;
    });
    await waitFor(() => readObjects(a.doc)[0].x === 999);
    a.destroy();
  });
});

describe('persistence + history', () => {
  it('survives compaction and reload; restore returns to a version', async () => {
    const e = await session();
    for (let i = 0; i < 60; i++) await s.api('POST', `/api/boards/${e.board_id}/objects`, e.editor_token, { id: `o${i}`, type: 'sticky', text: `${i}` });
    await s.api('POST', `/api/boards/${e.board_id}/compact`, e.editor_token);
    const st = await s.api('GET', `/api/boards/${e.board_id}/storage`, e.viewer_token);
    expect(st.body.snapshot).not.toBeNull();
    const v = await s.api('POST', `/api/boards/${e.board_id}/versions`, e.editor_token, { label: 'sixty' });
    await s.api('PATCH', `/api/boards/${e.board_id}/objects/o1`, e.editor_token, { text: 'changed' });
    await s.api('DELETE', `/api/boards/${e.board_id}/objects/o2`, e.editor_token);
    await s.api('POST', `/api/boards/${e.board_id}/objects`, e.editor_token, { id: 'extra', type: 'rect' });

    // force reload from the database
    await (s.mirro.ctx.docs as any).unload(e.board_id);
    expect(s.mirro.ctx.docs.loaded(e.board_id)).toBeUndefined();
    let objs = (await s.api('GET', `/api/boards/${e.board_id}/objects`, e.viewer_token)).body.objects;
    expect(objs).toHaveLength(60);
    expect(objs.find((o: any) => o.id === 'o1').text).toBe('changed');

    const r = await s.api('POST', `/api/boards/${e.board_id}/versions/${v.body.id}/restore`, e.editor_token);
    expect(r.status).toBe(200);
    objs = (await s.api('GET', `/api/boards/${e.board_id}/objects`, e.viewer_token)).body.objects;
    expect(objs).toHaveLength(60);
    expect(objs.find((o: any) => o.id === 'o1').text).toBe('1');
    expect(objs.find((o: any) => o.id === 'extra')).toBeUndefined();
    const versions = (await s.api('GET', `/api/boards/${e.board_id}/versions`, e.viewer_token)).body.versions;
    expect(versions.some((x: any) => x.label.startsWith('Before restore'))).toBe(true);
    expect((await s.api('POST', `/api/boards/${e.board_id}/versions/${v.body.id}/restore`, e.viewer_token)).status).toBe(403);
  });
});

describe('comments', () => {
  it('threads, mentions and notifications', async () => {
    const e = await session();
    const members = (await s.api('GET', `/api/boards/${e.board_id}/members`, e.owner_token)).body.members;
    const editor = members.find((m: any) => m.role === 'editor');
    const obj = await s.api('POST', `/api/boards/${e.board_id}/objects`, e.owner_token, { type: 'sticky', text: 'x' });
    const c = await s.api('POST', `/api/boards/${e.board_id}/comments`, e.owner_token, { object_id: obj.body.id, body: `@${editor.name} please check` });
    expect(c.body.notified).toEqual([editor.id]);
    const n = await s.api('GET', '/api/notifications', e.editor_token);
    expect(n.body.unread).toBe(1);
    expect(n.body.notifications[0]).toMatchObject({ kind: 'mention', board_id: e.board_id });
    await s.api('POST', `/api/boards/${e.board_id}/comments`, e.commenter_token, { parent_id: c.body.id, body: 'replying' });
    const owner = await s.api('GET', '/api/notifications', e.owner_token);
    expect(owner.body.notifications[0].kind).toBe('reply');
    const list = await s.api('GET', `/api/boards/${e.board_id}/comments`, e.viewer_token);
    expect(list.body.comments).toHaveLength(2);
    expect(list.body.comments[1].object_id).toBe(obj.body.id);
  });
});
