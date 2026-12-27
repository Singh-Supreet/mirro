import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { applyOps, readObject, readObjects, sanitizeFields } from './ops';

const sticky = (id: string, x = 0) => ({ id, type: 'sticky' as const, x, y: 0, w: 100, h: 100, text: id });

describe('applyOps', () => {
  it('create returns delete inverse; undo removes it', () => {
    const doc = new Y.Doc();
    const inv = applyOps(doc, [{ op: 'create', object: sticky('a') }], 'test');
    expect(readObjects(doc)).toHaveLength(1);
    expect(inv).toEqual([{ op: 'delete', id: 'a' }]);
    applyOps(doc, inv, 'undo');
    expect(readObjects(doc)).toHaveLength(0);
  });

  it('update inverse restores previous values', () => {
    const doc = new Y.Doc();
    applyOps(doc, [{ op: 'create', object: sticky('a', 10) }], 'u');
    const inv = applyOps(doc, [{ op: 'update', id: 'a', set: { x: 500 } }], 'ai');
    expect(readObject(doc, 'a')!.x).toBe(500);
    applyOps(doc, inv, 'undo');
    expect(readObject(doc, 'a')!.x).toBe(10);
  });

  it('undo with expect keeps a later human edit', () => {
    const doc = new Y.Doc();
    applyOps(doc, [{ op: 'create', object: sticky('a', 10) }], 'u');
    const inv = applyOps(doc, [{ op: 'update', id: 'a', set: { x: 500, y: 300 } }], 'ai');
    applyOps(doc, [{ op: 'update', id: 'a', set: { x: 777 } }], 'human');
    applyOps(doc, inv, 'undo');
    const a = readObject(doc, 'a')!;
    expect(a.x).toBe(777); // human change survives
    expect(a.y).toBe(0); // untouched-by-human AI change reverted
  });

  it('undo then redo round-trips', () => {
    const doc = new Y.Doc();
    const inv = applyOps(doc, [{ op: 'create', object: sticky('a') }, { op: 'create', object: sticky('b') }], 'ai');
    const redo = applyOps(doc, inv, 'undo');
    expect(readObjects(doc)).toHaveLength(0);
    applyOps(doc, redo, 'redo');
    expect(readObjects(doc).map((o) => o.id).sort()).toEqual(['a', 'b']);
  });

  it('concurrent edits to different fields both survive', () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    applyOps(a, [{ op: 'create', object: sticky('s') }], 'x');
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    applyOps(a, [{ op: 'update', id: 's', set: { x: 99 } }], 'x');
    applyOps(b, [{ op: 'update', id: 's', set: { text: 'hello' } }], 'x');
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(readObject(a, 's')).toEqual(readObject(b, 's'));
    expect(readObject(a, 's')!.x).toBe(99);
    expect(readObject(a, 's')!.text).toBe('hello');
  });
});

describe('sanitizeFields', () => {
  it('rejects bad type and fills defaults', () => {
    expect(() => sanitizeFields({ type: 'blob' }, false)).toThrow();
    const f = sanitizeFields({ type: 'sticky', x: '5' }, false);
    expect(f).toMatchObject({ type: 'sticky', x: 5, y: 0, w: 180, h: 180, text: '' });
  });
});
