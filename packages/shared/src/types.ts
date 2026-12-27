export const OBJECT_TYPES = ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame'] as const;
export type ObjectType = (typeof OBJECT_TYPES)[number];

export const ROLES = ['viewer', 'commenter', 'editor', 'owner'] as const;
export type Role = (typeof ROLES)[number];

/** A board object as stored in the CRDT (one Y.Map per object). */
export interface BoardObject {
  id: string;
  type: ObjectType;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  fill?: string;
  stroke?: string;
  fontSize?: number;
  /** Stacking order. Higher draws on top. */
  z?: number;
  /** Connector endpoints (object ids). */
  from?: string | null;
  to?: string | null;
  /** Who created it (user id, or "ai:<jobId>"). */
  createdBy?: string;
  [key: string]: unknown;
}

export type Op =
  | { op: 'create'; object: BoardObject }
  | { op: 'update'; id: string; set: Record<string, unknown>; expect?: Record<string, unknown> }
  | { op: 'delete'; id: string; expect?: Record<string, unknown> };

export const STICKY_COLORS = ['#FFE58A', '#FFC6A5', '#C8F0B4', '#B9E3FF', '#E5CCFF', '#FFB8D1'];

export const DEFAULT_SIZE: Record<ObjectType, { w: number; h: number }> = {
  sticky: { w: 180, h: 180 },
  rect: { w: 200, h: 120 },
  ellipse: { w: 180, h: 120 },
  text: { w: 240, h: 40 },
  connector: { w: 0, h: 0 },
  frame: { w: 640, h: 440 },
};

/** Awareness state each client publishes (cursors, names, selection). */
export interface PresenceState {
  user: { id: string; name: string; color: string; role: Role };
  cursor?: { x: number; y: number } | null;
  selection?: string[];
}

/** Custom server → client event delivered over the sync socket. */
export type BoardEvent =
  | { kind: 'comments' }
  | { kind: 'job'; jobId: string; status: string; progress: number; message?: string }
  | { kind: 'versions' }
  | { kind: 'restored'; versionId: string; by: string };
