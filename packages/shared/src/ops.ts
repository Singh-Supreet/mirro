import * as Y from 'yjs';
import { DEFAULT_SIZE, OBJECT_TYPES, type BoardObject, type ObjectType, type Op } from './types';

/**
 * Board document layout:
 *   doc.getMap('objects'): id -> Y.Map<field, value>
 *
 * Each object is its own nested Y.Map, so concurrent edits to *different*
 * fields of the same object (Alice moves it, Bob edits its text) both survive.
 * Concurrent writes to the *same* field are resolved by Yjs deterministically
 * (last-writer-wins by Lamport clock, ties broken by client id), so every
 * replica converges to the same value without coordination.
 */
export const OBJECTS_KEY = 'objects';

export function objectsMap(doc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return doc.getMap(OBJECTS_KEY) as Y.Map<Y.Map<unknown>>;
}

export function ymapToObject(id: string, m: Y.Map<unknown>): BoardObject {
  const o: Record<string, unknown> = { id };
  m.forEach((v, k) => {
    o[k] = v;
  });
  return o as BoardObject;
}

export function readObjects(doc: Y.Doc): BoardObject[] {
  const out: BoardObject[] = [];
  objectsMap(doc).forEach((m, id) => out.push(ymapToObject(id, m)));
  return out;
}

export function readObject(doc: Y.Doc, id: string): BoardObject | null {
  const m = objectsMap(doc).get(id);
  return m ? ymapToObject(id, m) : null;
}

const NUMERIC = new Set(['x', 'y', 'w', 'h', 'z', 'fontSize', 'rotation']);
const MAX_TEXT = 10_000;
const MAX_COORD = 1e7;

/**
 * Validate and normalise untrusted field values (from REST, AI or clients).
 * Throws on invalid input. Unknown string/number/boolean fields are kept
 * (the brief's objects carry "..." extra fields), objects/arrays are dropped.
 */
export function sanitizeFields(input: Record<string, unknown>, partial: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (k === 'id') continue;
    if (k === 'type') {
      if (!(OBJECT_TYPES as readonly string[]).includes(v as string)) throw new Error(`invalid type: ${String(v)}`);
      out.type = v;
    } else if (NUMERIC.has(k)) {
      const n = typeof v === 'string' ? Number(v) : v;
      if (typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n) > MAX_COORD) throw new Error(`invalid ${k}`);
      out[k] = (k === 'w' || k === 'h') ? Math.max(0, n) : n;
    } else if (k === 'text') {
      out.text = String(v ?? '').slice(0, MAX_TEXT);
    } else if (k === 'from' || k === 'to') {
      out[k] = v == null ? null : String(v);
    } else if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) {
      out[k] = typeof v === 'string' ? v.slice(0, 2000) : v;
    }
  }
  if (!partial) {
    if (!out.type) throw new Error('type is required');
    const d = DEFAULT_SIZE[out.type as ObjectType];
    out.x ??= 0;
    out.y ??= 0;
    out.w ??= d.w;
    out.h ??= d.h;
    out.text ??= '';
  }
  return out;
}

let idCounter = 0;
export function newId(): string {
  idCounter = (idCounter + 1) % 1679616;
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8) + idCounter.toString(36);
}

function setField(m: Y.Map<unknown>, k: string, v: unknown) {
  // null and undefined both mean "field absent" (JSON-stored inverse ops lose undefined)
  if (v === undefined || v === null) m.delete(k);
  else m.set(k, v);
}

/**
 * Apply ops to the doc in ONE transaction (so it is one CRDT update, one undo
 * step, broadcast atomically) and return the inverse ops, in the order they
 * must be applied to undo this batch.
 *
 * `expect` makes an op conditional, per field: an update only touches fields
 * whose current value still equals `expect[field]`. That is how AI undo avoids
 * clobbering edits a human made after the AI ran.
 */
export function applyOps(doc: Y.Doc, ops: Op[], origin: unknown): Op[] {
  const inverse: Op[] = [];
  const objects = objectsMap(doc);
  doc.transact(() => {
    for (const op of ops) {
      if (op.op === 'create') {
        const { id, ...fields } = op.object;
        if (objects.has(id)) continue;
        const m = new Y.Map<unknown>();
        for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) m.set(k, v);
        objects.set(id, m);
        inverse.push({ op: 'delete', id });
      } else if (op.op === 'update') {
        const m = objects.get(op.id);
        if (!m) continue;
        const prev: Record<string, unknown> = {};
        const applied: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(op.set)) {
          if (op.expect && k in op.expect && !sameValue(m.get(k), op.expect[k])) continue;
          if (sameValue(m.get(k), v)) continue;
          prev[k] = m.get(k) ?? null;
          applied[k] = v;
          setField(m, k, v);
        }
        if (Object.keys(applied).length) inverse.push({ op: 'update', id: op.id, set: prev, expect: applied });
      } else if (op.op === 'delete') {
        const m = objects.get(op.id);
        if (!m) continue;
        const prev = ymapToObject(op.id, m);
        objects.delete(op.id);
        inverse.push({ op: 'create', object: prev });
      }
    }
  }, origin);
  return inverse.reverse();
}

function sameValue(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-9;
  return (a ?? undefined) === (b ?? undefined);
}

/** Bounding box helper used by layout and exports. */
export function bounds(objs: Pick<BoardObject, 'x' | 'y' | 'w' | 'h'>[]) {
  if (!objs.length) return { x: 0, y: 0, w: 0, h: 0 };
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const o of objs) {
    x1 = Math.min(x1, o.x); y1 = Math.min(y1, o.y);
    x2 = Math.max(x2, o.x + o.w); y2 = Math.max(y2, o.y + o.h);
  }
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}
