import { bounds, type BoardObject, type Op } from '@mirro/shared';
import { clusterFallback, critiqueFallback, diagramFallback, guessKind, summaryFallback, type DiagramSpec } from './fallback';
import { layoutClusters, layoutDiagram, layoutSummary } from './layout';
import type { LlmFn } from './llm';

export type JobKind = 'cluster' | 'diagram' | 'summary' | 'critique';
export const JOB_KINDS: JobKind[] = ['cluster', 'diagram', 'summary', 'critique'];

export interface TaskInput {
  ids?: string[];
  prompt?: string;
  x?: number;
  y?: number;
}

export interface TaskContext {
  jobId: string;
  input: TaskInput;
  objects: BoardObject[];
  llm: LlmFn;
  progress(pct: number, message: string): Promise<void>;
}

export interface TaskResult {
  ops: Op[];
  comments?: { object_id: string | null; body: string }[];
  message: string;
  usedFallback: boolean;
  data?: unknown;
}

const clip = (s: unknown, n: number) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

export class TaskError extends Error {}

// ---------------------------------------------------------------------------

export async function runCluster(t: TaskContext): Promise<TaskResult> {
  const want = new Set(t.input.ids ?? []);
  let notes = t.objects.filter((o) => o.type === 'sticky' && (want.size === 0 || want.has(o.id)));
  notes = notes.filter((n) => clip(n.text, 500));
  if (notes.length < 2) throw new TaskError('Select at least 2 sticky notes with text to cluster.');
  await t.progress(20, `Reading ${notes.length} sticky notes…`);
  const list = notes.map((n) => ({ id: n.id, text: clip(n.text, 300) }));
  const raw: any = await t.llm(
    'You are a workshop facilitator. Group sticky notes into coherent themes with short, specific labels (2-4 words).',
    `Group these ${list.length} sticky notes into between 2 and ${Math.min(8, Math.max(2, Math.ceil(list.length / 2)))} themes.\n` +
      `Return {"themes":[{"label":"...","note_ids":["..."]}]}. Use every note id exactly once.\n\nNotes:\n` +
      list.map((n) => `${n.id}: ${n.text}`).join('\n'),
  );
  await t.progress(70, 'Arranging themes on the canvas…');
  let themes = validateThemes(raw, list.map((n) => n.id));
  const usedFallback = !themes;
  if (!themes) themes = clusterFallback(list);
  const ops = layoutClusters(themes, notes, `ai:${t.jobId}`);
  return {
    ops,
    usedFallback,
    message: `Clustered ${notes.length} notes into ${themes.length} themes: ${themes.map((x) => x.label).join(', ')}`,
    data: { themes: themes.map((x) => ({ label: x.label, count: x.note_ids.length })) },
  };
}

function validateThemes(raw: any, ids: string[]): { label: string; note_ids: string[] }[] | null {
  if (!raw || !Array.isArray(raw.themes) || !raw.themes.length) return null;
  const valid = new Set(ids);
  const seen = new Set<string>();
  const out: { label: string; note_ids: string[] }[] = [];
  for (const th of raw.themes) {
    const note_ids = (Array.isArray(th?.note_ids) ? th.note_ids : []).map(String).filter((id: string) => valid.has(id) && !seen.has(id));
    note_ids.forEach((id: string) => seen.add(id));
    if (note_ids.length) out.push({ label: clip(th.label, 60) || 'Theme', note_ids });
  }
  const missing = ids.filter((id) => !seen.has(id));
  if (missing.length) out.push({ label: 'Other', note_ids: missing });
  return out.length ? out : null;
}

// ---------------------------------------------------------------------------

export async function runDiagram(t: TaskContext): Promise<TaskResult> {
  const prompt = clip(t.input.prompt, 2000);
  if (!prompt) throw new TaskError('Describe the diagram you want, e.g. "draw the architecture of a URL shortener".');
  await t.progress(20, 'Designing the diagram…');
  const raw: any = await t.llm(
    'You are a senior software architect who draws clear system diagrams.',
    `Create a diagram for: "${prompt}".\nReturn {"title":"...","nodes":[{"id":"short_id","label":"Component name\\noptional detail","kind":"client|service|database|cache|queue|worker|external|storage"}],` +
      `"edges":[{"from":"id","to":"id","label":"short protocol or action"}]}.\nUse 5-14 nodes. Edges point in the direction of requests/data flow.`,
  );
  await t.progress(65, 'Laying out shapes and connectors…');
  let spec = validateDiagram(raw);
  const usedFallback = !spec;
  if (!spec) spec = diagramFallback(prompt);
  const center = { x: Number.isFinite(t.input.x) ? t.input.x! : 0, y: Number.isFinite(t.input.y) ? t.input.y! : 0 };
  let { ops } = layoutDiagram(spec, center, `ai:${t.jobId}`);
  // Don't draw over existing content: if the target area is occupied, move the diagram to the right of it.
  const created = ops.flatMap((o) => (o.op === 'create' && o.object.type !== 'connector' ? [o.object] : []));
  const area = bounds(created);
  const existing = t.objects.filter((o) => o.type !== 'connector');
  const overlaps = existing.some((o) => o.x < area.x + area.w && o.x + o.w > area.x && o.y < area.y + area.h && o.y + o.h > area.y);
  if (overlaps) {
    const b = bounds(existing);
    const dx = b.x + b.w + 200 - area.x, dy = b.y - area.y;
    ops = ops.map((o) => (o.op === 'create' ? { ...o, object: { ...o.object, x: o.object.x + dx, y: o.object.y + dy } } : o));
  }
  return {
    ops,
    usedFallback,
    message: `Drew "${spec.title}" with ${spec.nodes.length} shapes and ${spec.edges.length} connectors`,
    data: { title: spec.title },
  };
}

function validateDiagram(raw: any): DiagramSpec | null {
  if (!raw || !Array.isArray(raw.nodes) || raw.nodes.length < 2) return null;
  const nodes = raw.nodes.slice(0, 30).map((n: any, i: number) => ({
    id: clip(n?.id ?? `n${i}`, 40) || `n${i}`,
    label: String(n?.label ?? n?.name ?? `Node ${i + 1}`).slice(0, 120),
    kind: ['client', 'service', 'database', 'cache', 'queue', 'worker', 'external', 'storage'].includes(n?.kind) ? n.kind : guessKind(String(n?.label ?? '')),
  }));
  const ids = new Set(nodes.map((n: any) => n.id));
  if (ids.size !== nodes.length) return null;
  const edges = (Array.isArray(raw.edges) ? raw.edges : [])
    .map((e: any) => ({ from: String(e?.from ?? ''), to: String(e?.to ?? ''), label: clip(e?.label, 40) }))
    .filter((e: any) => ids.has(e.from) && ids.has(e.to));
  return { title: clip(raw.title, 80) || 'Diagram', nodes, edges };
}

// ---------------------------------------------------------------------------

export function describeBoard(objects: BoardObject[], max = 400): string {
  const byId = new Map(objects.map((o) => [o.id, o]));
  const frames = objects.filter((o) => o.type === 'frame');
  const inFrame = (o: BoardObject) =>
    frames.find((f) => f.id !== o.id && o.x + o.w / 2 >= f.x && o.x + o.w / 2 <= f.x + f.w && o.y + o.h / 2 >= f.y && o.y + o.h / 2 <= f.y + f.h);
  const lines: string[] = [];
  for (const o of objects.slice(0, max)) {
    if (o.type === 'connector') {
      const a = byId.get(String(o.from)), b = byId.get(String(o.to));
      if (a && b) lines.push(`[arrow] "${clip(a.text, 40)}" -> "${clip(b.text, 40)}"${o.text ? ` (${clip(o.text, 30)})` : ''}`);
      continue;
    }
    if (o.type === 'frame') continue;
    const text = clip(o.text, 200);
    if (!text) continue;
    const f = inFrame(o);
    lines.push(`[${o.type} id=${o.id}${f ? ` in "${clip(f.text, 40)}"` : ''}] ${text}`);
  }
  return `Frames: ${frames.map((f) => `"${clip(f.text, 40)}"`).join(', ') || 'none'}\n` + lines.join('\n');
}

export async function runSummary(t: TaskContext): Promise<TaskResult> {
  const content = t.objects.filter((o) => o.type !== 'connector' && clip(o.text, 10));
  if (!content.length) throw new TaskError('The board is empty — add some notes first.');
  await t.progress(20, `Reading ${t.objects.length} objects…`);
  const raw: any = await t.llm(
    'You are a facilitator writing the recap of a team whiteboard session.',
    `Summarise this board. Return {"summary":"3-6 sentence recap","themes":["..."],"action_items":[{"text":"concrete next step","owner":null}]}.\n` +
      `Give 2-6 action items: concrete next steps that address the problems, ideas or decisions on the board (never invent facts that aren't there). Use an owner name only if written on the board.\n\n${describeBoard(t.objects)}`,
  );
  await t.progress(70, 'Writing the summary to the board…');
  let data: { summary: string; themes: string[]; action_items: { text: string; owner: string | null }[] } | null = null;
  if (raw && typeof (raw as any).summary === 'string') {
    const r: any = raw;
    data = {
      summary: String(r.summary).slice(0, 3000),
      themes: (Array.isArray(r.themes) ? r.themes : []).map((x: unknown) => clip(x, 60)).filter(Boolean).slice(0, 8),
      action_items: ([r.action_items, r.actionItems, r.actions].find(Array.isArray) ?? [])
        .map((a: any) => ({ text: clip(typeof a === 'string' ? a : a?.text, 200), owner: a?.owner ? clip(a.owner, 40) : null }))
        .filter((a: any) => a.text)
        .slice(0, 12),
    };
  }
  const usedFallback = !data;
  if (!data) data = summaryFallback(t.objects);
  const text = data.themes.length ? `${data.summary}\n\nThemes: ${data.themes.join(', ')}` : data.summary;
  const ops = layoutSummary({ summary: text, action_items: data.action_items }, t.objects, `ai:${t.jobId}`);
  return { ops, usedFallback, message: `Summary added with ${data.action_items.length} action items`, data };
}

// ---------------------------------------------------------------------------

export async function runCritique(t: TaskContext): Promise<TaskResult> {
  const want = new Set(t.input.ids ?? []);
  const objs = want.size ? t.objects.filter((o) => want.has(o.id) || (o.type === 'connector' && (want.has(String(o.from)) || want.has(String(o.to))))) : t.objects;
  await t.progress(20, 'Reviewing the system design…');
  const valid = new Set(objs.map((o) => o.id));
  const raw: any = await t.llm(
    'You are a principal engineer reviewing a system design drawn on a whiteboard. Be specific and constructive.',
    `Review this design. Return {"comments":[{"object_id":"id of the shape the comment is about","comment":"one or two sentences"}],"overall":"short overall assessment"}.\n` +
      `Give 3-8 comments about scalability, reliability, data consistency, security and missing components. Use object ids from the list.\n\n${describeBoard(objs)}`,
  );
  await t.progress(70, 'Leaving comments…');
  let comments: { object_id: string | null; body: string }[] | null = null;
  let overall = '';
  if (raw && Array.isArray((raw as any).comments)) {
    comments = (raw as any).comments
      .map((c: any) => ({ object_id: valid.has(String(c?.object_id)) ? String(c.object_id) : null, body: clip(c?.comment ?? c?.body, 600) }))
      .filter((c: any) => c.body)
      .slice(0, 12);
    overall = clip((raw as any).overall, 800);
  }
  const usedFallback = !comments;
  if (!comments) {
    const f = critiqueFallback(objs);
    comments = f.comments.map((c) => ({ object_id: c.object_id, body: c.comment }));
    overall = f.overall;
  }
  if (overall) comments.push({ object_id: null, body: `Overall: ${overall}` });
  return { ops: [], comments, usedFallback, message: `Left ${comments.length} review comments` };
}

export const TASKS: Record<JobKind, (t: TaskContext) => Promise<TaskResult>> = {
  cluster: runCluster,
  diagram: runDiagram,
  summary: runSummary,
  critique: runCritique,
};
