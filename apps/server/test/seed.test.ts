import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_EMAIL, DEMO_PASSWORD, seedDemo } from '../src/seed';
import { startServer } from './helpers';

let s: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => { s = await startServer({ seedDemo: true }); });
afterAll(async () => { await s.close(); });

const login = async (role: string) => (await s.api('POST', '/api/auth/login', undefined, { email: DEMO_EMAIL(role), password: DEMO_PASSWORD })).body;

describe('demo logins', () => {
  it('each role can log in and sees the shared retro board with that role', async () => {
    for (const role of ['owner', 'editor', 'commenter', 'viewer']) {
      const { token } = await login(role);
      expect(typeof token).toBe('string');
      const { boards } = (await s.api('GET', '/api/boards', token)).body;
      const demo = boards.find((b: any) => b.name === 'Sprint retro (demo)');
      expect(demo?.role).toBe(role);
      const { objects } = (await s.api('GET', `/api/boards/${demo.id}/objects`, token)).body;
      expect(objects.length).toBeGreaterThan(5);
    }
  });

  it('roles are enforced for the demo accounts', async () => {
    const viewer = await login('viewer');
    const editor = await login('editor');
    const { boards } = (await s.api('GET', '/api/boards', editor.token)).body;
    const id = boards.find((b: any) => b.name === 'Sprint retro (demo)').id;
    expect((await s.api('POST', `/api/boards/${id}/objects`, viewer.token, { type: 'sticky', x: 0, y: 0, text: 'no' })).status).toBe(403);
    expect((await s.api('POST', `/api/boards/${id}/objects`, editor.token, { type: 'sticky', x: 0, y: 0, text: 'yes' })).status).toBe(200);
  });

  it('seeding again is a no-op', async () => {
    expect(await seedDemo(s.mirro.ctx)).toBeNull();
    const { rows } = await s.mirro.ctx.db.query("SELECT count(*)::int AS n FROM users WHERE email LIKE '%@mirro.demo'");
    expect(rows[0].n).toBe(4);
  });
});
