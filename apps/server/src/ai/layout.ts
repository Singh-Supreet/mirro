import { bounds, newId, type BoardObject, type Op } from '@mirro/shared';
import type { DiagramSpec } from './fallback';

const THEME_FILLS = ['#FFF6D6', '#E8F4FF', '#EAF8E2', '#F5EBFF', '#FFEDE3', '#FFE9F1', '#E6F7F5'];

/**
 * Cluster layout: one frame per theme, notes arranged in a grid inside it,
 * frames flowing left→right from the notes' original top-left corner.
 */
export function layoutClusters(
  themes: { label: string; note_ids: string[] }[],
  notes: BoardObject[],
  createdBy: string,
): Op[] {
  const byId = new Map(notes.map((n) => [n.id, n]));
  const origin = bounds(notes);
  const ops: Op[] = [];
  const GAP = 20, PAD = 30, HEADER = 56, MAX_ROW_W = 2600;
  let cx = origin.x, cy = origin.y, rowH = 0;
  themes.forEach((t, i) => {
    const items = t.note_ids.map((id) => byId.get(id)!).filter(Boolean);
    if (!items.length) return;
    const cell = Math.max(...items.map((n) => Math.max(n.w, n.h))) + GAP;
    const cols = Math.min(4, Math.ceil(Math.sqrt(items.length)));
    const rows = Math.ceil(items.length / cols);
    const fw = PAD * 2 + cols * cell - GAP;
    const fh = HEADER + PAD + rows * cell - GAP;
    if (cx > origin.x && cx + fw - origin.x > MAX_ROW_W) {
      cx = origin.x;
      cy += rowH + 80;
      rowH = 0;
    }
    ops.push({
      op: 'create',
      object: { id: newId(), type: 'frame', x: cx, y: cy, w: fw, h: fh, text: t.label, fill: THEME_FILLS[i % THEME_FILLS.length], z: 1, createdBy },
    });
    items.forEach((n, j) => {
      ops.push({ op: 'update', id: n.id, set: { x: cx + PAD + (j % cols) * cell, y: cy + HEADER + Math.floor(j / cols) * cell } });
    });
    cx += fw + 60;
    rowH = Math.max(rowH, fh);
  });
  return ops;
}

const KIND_STYLE: Record<string, { type: 'rect' | 'ellipse'; fill: string }> = {
  client: { type: 'rect', fill: '#E8F4FF' },
  service: { type: 'rect', fill: '#FFFFFF' },
  worker: { type: 'rect', fill: '#F5EBFF' },
  external: { type: 'rect', fill: '#FFEDE3' },
  queue: { type: 'rect', fill: '#FFF6D6' },
  cache: { type: 'ellipse', fill: '#FFE9F1' },
  database: { type: 'ellipse', fill: '#EAF8E2' },
  storage: { type: 'ellipse', fill: '#EAF8E2' },
};

/**
 * Layered (Sugiyama-lite) layout: rank = longest path from a source, columns
 * by rank, rows ordered by the average row of predecessors to reduce crossings.
 * Result is a frame + editable shapes + connectors bound to shape ids.
 */
export function layoutDiagram(spec: DiagramSpec, center: { x: number; y: number }, createdBy: string): { ops: Op[]; ids: Map<string, string> } {
  const nodes = spec.nodes;
  const ids = new Map(nodes.map((n) => [n.id, newId()]));
  const preds = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  for (const e of spec.edges) if (preds.has(e.to) && preds.has(e.from) && e.from !== e.to) preds.get(e.to)!.push(e.from);
  const rank = new Map<string, number>();
  const visiting = new Set<string>();
  const rankOf = (id: string): number => {
    if (rank.has(id)) return rank.get(id)!;
    if (visiting.has(id)) return 0; // cycle: break it
    visiting.add(id);
    const r = Math.max(-1, ...preds.get(id)!.map(rankOf)) + 1;
    visiting.delete(id);
    rank.set(id, r);
    return r;
  };
  nodes.forEach((n) => rankOf(n.id));
  const cols: string[][] = [];
  for (const n of nodes) (cols[rank.get(n.id)!] ??= []).push(n.id);
  const rowOf = new Map<string, number>();
  cols.forEach((col, ci) => {
    if (ci > 0) {
      const score = (id: string) => {
        const p = preds.get(id)!.filter((x) => rowOf.has(x));
        return p.length ? p.reduce((s, x) => s + rowOf.get(x)!, 0) / p.length : 1e9;
      };
      col.sort((a, b) => score(a) - score(b));
    }
    col.forEach((id, ri) => rowOf.set(id, ri));
  });

  const W = 220, H = 100, GX = 120, GY = 60, PAD = 60, HEADER = 70;
  const maxRows = Math.max(...cols.map((c) => c.length));
  const totalW = cols.length * W + (cols.length - 1) * GX;
  const totalH = maxRows * H + (maxRows - 1) * GY;
  const x0 = Math.round(center.x - totalW / 2);
  const y0 = Math.round(center.y - totalH / 2);
  const ops: Op[] = [];
  ops.push({
    op: 'create',
    object: { id: newId(), type: 'frame', x: x0 - PAD, y: y0 - PAD - HEADER, w: totalW + PAD * 2, h: totalH + PAD * 2 + HEADER, text: spec.title || 'Diagram', fill: '#F8F9FB', z: 1, createdBy },
  });
  const pos = new Map<string, { x: number; y: number }>();
  cols.forEach((col, ci) => {
    const colH = col.length * H + (col.length - 1) * GY;
    col.forEach((id, ri) => {
      const n = nodes.find((x) => x.id === id)!;
      const st = KIND_STYLE[n.kind] ?? KIND_STYLE.service;
      const x = x0 + ci * (W + GX);
      const y = y0 + (totalH - colH) / 2 + ri * (H + GY);
      pos.set(id, { x, y });
      ops.push({ op: 'create', object: { id: ids.get(id)!, type: st.type, x, y, w: W, h: H, text: n.label, fill: st.fill, stroke: '#3B4252', z: 10, kind: n.kind, createdBy } });
    });
  });
  for (const e of spec.edges) {
    const a = pos.get(e.from), b = pos.get(e.to);
    if (!a || !b || e.from === e.to) continue;
    const x = Math.min(a.x, b.x) + W / 2, y = Math.min(a.y, b.y) + H / 2;
    ops.push({
      op: 'create',
      object: { id: newId(), type: 'connector', from: ids.get(e.from)!, to: ids.get(e.to)!, x, y, w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y), text: e.label ?? '', stroke: '#3B4252', z: 5, createdBy },
    });
  }
  return { ops, ids };
}

/** Summary card: frame + text block + one sticky per action item, right of existing content. */
export function layoutSummary(
  data: { summary: string; action_items: { text: string; owner?: string | null }[] },
  all: BoardObject[],
  createdBy: string,
): Op[] {
  const b = bounds(all.filter((o) => o.type !== 'connector'));
  const x = all.length ? b.x + b.w + 200 : 0;
  const y = all.length ? b.y : 0;
  const lines = data.summary.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 60)), 0);
  const textH = Math.max(120, lines * 26 + 20);
  const n = data.action_items.length;
  const cols = 3, cell = 200;
  const stickyRows = Math.ceil(n / cols);
  const w = 40 * 2 + cols * cell - 20;
  const h = 70 + textH + (n ? 60 + stickyRows * cell : 0) + 40;
  const ops: Op[] = [
    { op: 'create', object: { id: newId(), type: 'frame', x, y, w, h, text: 'AI board summary', fill: '#F3F0FF', z: 1, createdBy } },
    { op: 'create', object: { id: newId(), type: 'text', x: x + 40, y: y + 70, w: w - 80, h: textH, text: data.summary, fontSize: 16, z: 10, createdBy } },
  ];
  if (n) {
    ops.push({ op: 'create', object: { id: newId(), type: 'text', x: x + 40, y: y + 80 + textH, w: w - 80, h: 36, text: 'Action items', fontSize: 22, z: 10, createdBy } });
    data.action_items.forEach((a, i) => {
      ops.push({
        op: 'create',
        object: {
          id: newId(), type: 'sticky', x: x + 40 + (i % cols) * cell, y: y + 130 + textH + Math.floor(i / cols) * cell, w: 180, h: 180,
          text: a.owner ? `${a.text}\n— ${a.owner}` : a.text, fill: '#B9E3FF', z: 10, createdBy,
        },
      });
    });
  }
  return ops;
}
