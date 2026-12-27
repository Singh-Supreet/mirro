import { describe, expect, it } from 'vitest';
import type { BoardObject } from '@mirro/shared';
import { parseJsonLoose } from '../src/ai/llm';
import { runCluster, runDiagram, runSummary } from '../src/ai/tasks';

const notes: BoardObject[] = ['a', 'b', 'c', 'd'].map((id, i) => ({ id, type: 'sticky', x: i * 200, y: 0, w: 180, h: 180, text: `note ${id}` }));
const ctx = (llm: (s: string, u: string) => Promise<unknown>, input = {}) => ({
  jobId: 'j1', input, objects: notes, llm, progress: async () => {},
});

describe('AI tasks with a model response', () => {
  it('uses the model themes and puts unassigned notes in Other', async () => {
    const r = await runCluster(ctx(async () => ({ themes: [{ label: 'Speed', note_ids: ['a', 'b', 'zzz'] }, { label: 'People', note_ids: ['c'] }] })));
    expect(r.usedFallback).toBe(false);
    const frames = r.ops.filter((o) => o.op === 'create').map((o: any) => o.object.text);
    expect(frames).toEqual(['Speed', 'People', 'Other']);
    expect(r.ops.filter((o) => o.op === 'update')).toHaveLength(4);
  });

  it('falls back when the model returns junk', async () => {
    const r = await runCluster(ctx(async () => ({ nope: true })));
    expect(r.usedFallback).toBe(true);
    const d = await runDiagram(ctx(async () => null, { prompt: 'url shortener' }));
    expect(d.usedFallback).toBe(true);
    expect(d.ops.some((o: any) => o.object?.type === 'connector')).toBe(true);
  });

  it('builds diagrams from model nodes/edges, dropping dangling edges', async () => {
    const r = await runDiagram(ctx(async () => ({
      title: 'Test', nodes: [{ id: 'x', label: 'API', kind: 'service' }, { id: 'y', label: 'DB', kind: 'database' }],
      edges: [{ from: 'x', to: 'y', label: 'SQL' }, { from: 'x', to: 'ghost' }],
    }), { prompt: 'p', x: 5000, y: 5000 }));
    const objs = r.ops.map((o: any) => o.object);
    expect(objs.filter((o) => o.type === 'connector')).toHaveLength(1);
    expect(objs.find((o) => o.text === 'DB').type).toBe('ellipse');
  });

  it('summary uses model action items', async () => {
    const r = await runSummary(ctx(async () => ({ summary: 'We discussed notes.', themes: ['Notes'], action_items: [{ text: 'Ship it', owner: 'Ana' }] })));
    expect(r.ops.some((o: any) => o.object?.text === 'Ship it\n— Ana')).toBe(true);
  });

  it('parses fenced or chatty JSON', () => {
    expect(parseJsonLoose('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonLoose('Sure! {"a":2} hope that helps')).toEqual({ a: 2 });
    expect(parseJsonLoose('no json')).toBeNull();
  });
});
