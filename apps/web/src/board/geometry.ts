import type { BoardObject } from '@mirro/shared';

export interface Viewport {
  x: number; // screen offset of world origin
  y: number;
  scale: number;
}

export const toWorld = (vp: Viewport, sx: number, sy: number) => ({ x: (sx - vp.x) / vp.scale, y: (sy - vp.y) / vp.scale });
export const toScreen = (vp: Viewport, wx: number, wy: number) => ({ x: wx * vp.scale + vp.x, y: wy * vp.scale + vp.y });

export interface Rect { x: number; y: number; w: number; h: number }

export const intersects = (a: Rect, b: Rect) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
export const contains = (outer: Rect, inner: Rect) =>
  inner.x + inner.w / 2 >= outer.x && inner.x + inner.w / 2 <= outer.x + outer.w && inner.y + inner.h / 2 >= outer.y && inner.y + inner.h / 2 <= outer.y + outer.h;

export const center = (o: Rect) => ({ x: o.x + o.w / 2, y: o.y + o.h / 2 });

/** Point where the segment from o's centre toward (tx,ty) leaves o's outline (rect or ellipse). */
export function edgePoint(o: BoardObject, tx: number, ty: number) {
  const c = center(o);
  const dx = tx - c.x, dy = ty - c.y;
  if (!dx && !dy) return c;
  const hw = o.w / 2 + 2, hh = o.h / 2 + 2;
  let t: number;
  if (o.type === 'ellipse') t = 1 / Math.sqrt((dx * dx) / (hw * hw) + (dy * dy) / (hh * hh));
  else t = Math.min(dx ? hw / Math.abs(dx) : Infinity, dy ? hh / Math.abs(dy) : Infinity);
  return { x: c.x + dx * t, y: c.y + dy * t };
}

export function connectorPoints(c: BoardObject, objects: Map<string, BoardObject>) {
  const a = c.from ? objects.get(c.from) : undefined;
  const b = c.to ? objects.get(c.to) : undefined;
  if (!a || !b) return null;
  const ca = center(a), cb = center(b);
  const p1 = edgePoint(a, cb.x, cb.y);
  const p2 = edgePoint(b, ca.x, ca.y);
  return [p1.x, p1.y, p2.x, p2.y];
}

/** Shapes that a point is over, topmost first (frames last). */
export function hitTest(objs: BoardObject[], x: number, y: number) {
  return objs
    .filter((o) => o.type !== 'connector' && x >= o.x && x <= o.x + o.w && y >= o.y && y <= o.y + o.h)
    .sort((a, b) => (a.type === 'frame' ? 0 : 1) - (b.type === 'frame' ? 0 : 1) || (b.z ?? 0) - (a.z ?? 0));
}

export function fitTo(rect: Rect, w: number, h: number, pad = 80): Viewport {
  if (!rect.w || !rect.h) return { x: w / 2, y: h / 2, scale: 1 };
  const scale = Math.min(2, Math.max(0.05, Math.min((w - pad * 2) / rect.w, (h - pad * 2) / rect.h)));
  return { scale, x: w / 2 - (rect.x + rect.w / 2) * scale, y: h / 2 - (rect.y + rect.h / 2) * scale };
}
