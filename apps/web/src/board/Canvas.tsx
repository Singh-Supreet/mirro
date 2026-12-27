import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { Arrow, Layer, Rect, Stage, Transformer } from 'react-konva';
import type Konva from 'konva';
import { DEFAULT_SIZE, newId, STICKY_COLORS, type BoardObject, type ObjectType, type Op } from '@mirro/shared';
import type { BoardApi } from './useBoard';
import { connectorPoints, contains, hitTest, intersects, toScreen, toWorld, type Viewport } from './geometry';
import { ConnectorNode, ShapeNode, stickyFontSize } from './Shapes';

export type Tool = 'select' | 'hand' | ObjectType;

interface Props {
  board: BoardApi;
  editable: boolean;
  tool: Tool;
  setTool: (t: Tool) => void;
  selection: string[];
  setSelection: Dispatch<SetStateAction<string[]>>;
  vp: Viewport;
  setVp: Dispatch<SetStateAction<Viewport>>;
  commentCounts: Map<string, number>;
  onOpenComments: (objectId: string | null) => void;
  onUndo: () => void;
  onRedo: () => void;
  stickyColor: string;
  stageRef: React.MutableRefObject<Konva.Stage | null>;
}

type Gesture =
  | { kind: 'pan'; sx: number; sy: number; vp: Viewport }
  | { kind: 'move'; wx: number; wy: number; orig: Map<string, { x: number; y: number }>; moved: boolean }
  | { kind: 'marquee'; wx: number; wy: number; additive: string[] }
  | { kind: 'create'; type: ObjectType; wx: number; wy: number }
  | { kind: 'connect'; from: string };

const FILL: Partial<Record<ObjectType, string>> = { rect: '#FFFFFF', ellipse: '#FFFFFF', frame: '#F6F7F9' };

export function Canvas(p: Props) {
  const { board, editable, tool, selection, setSelection, vp, setVp } = p;
  const wrapRef = useRef<HTMLDivElement>(null);
  const trRef = useRef<Konva.Transformer>(null);
  const [size, setSize] = useState({ w: window.innerWidth, h: window.innerHeight });
  const gesture = useRef<Gesture | null>(null);
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [preview, setPreview] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [connectLine, setConnectLine] = useState<number[] | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const editingRef = useRef<string | null>(null);
  editingRef.current = editingId;
  /** The object we just created: the editor opens before the CRDT observer re-renders it. */
  const justCreated = useRef<BoardObject | null>(null);
  const [spaceDown, setSpaceDown] = useState(false);
  const vpRef = useRef(vp);
  vpRef.current = vp;
  const objects = board.objects;
  const objRef = useRef(objects);
  objRef.current = objects;

  useLayoutEffect(() => {
    const el = wrapRef.current!;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ---- render lists: frames below, connectors, then shapes by z -------------
  const sorted = useMemo(() => {
    const frames: BoardObject[] = [], conns: BoardObject[] = [], rest: BoardObject[] = [];
    for (const o of objects.values()) (o.type === 'frame' ? frames : o.type === 'connector' ? conns : rest).push(o);
    const byZ = (a: BoardObject, b: BoardObject) => (a.z ?? 0) - (b.z ?? 0) || (a.id < b.id ? -1 : 1);
    frames.sort(byZ);
    rest.sort(byZ);
    return { frames, conns, rest };
  }, [objects]);

  // Viewport culling with a one-screen margin (quantised so small pans don't recompute).
  const q = (n: number) => Math.round(n / 200) * 200;
  const view = useMemo(() => {
    const a = toWorld(vp, -size.w, -size.h), b = toWorld(vp, size.w * 2, size.h * 2);
    return { x: q(a.x), y: q(a.y), w: q(b.x - a.x) + 400, h: q(b.y - a.y) + 400 };
  }, [q(vp.x), q(vp.y), vp.scale, size.w, size.h]);
  const lod: 'full' | 'lite' = vp.scale < 0.28 ? 'lite' : 'full';
  const visible = useMemo(() => {
    const inView = (o: BoardObject) => intersects(view, o);
    return {
      frames: sorted.frames.filter(inView),
      rest: sorted.rest.filter(inView),
      conns: sorted.conns
        .map((c) => ({ c, pts: connectorPoints(c, objects) }))
        .filter((x): x is { c: BoardObject; pts: number[] } => !!x.pts && intersects(view, {
          x: Math.min(x.pts[0], x.pts[2]), y: Math.min(x.pts[1], x.pts[3]), w: Math.abs(x.pts[2] - x.pts[0]) + 1, h: Math.abs(x.pts[3] - x.pts[1]) + 1,
        })),
    };
  }, [sorted, view, objects]);

  const selSet = useMemo(() => new Set(selection), [selection]);
  useEffect(() => board.setSelectionPresence(selection), [selection]);

  // keep the Transformer attached to the selected (rendered) shapes
  useEffect(() => {
    const tr = trRef.current;
    const stage = p.stageRef.current;
    if (!tr || !stage) return;
    const nodes = editable
      ? selection.filter((id) => objects.get(id) && objects.get(id)!.type !== 'connector').map((id) => stage.findOne('#' + id)).filter(Boolean) as Konva.Node[]
      : [];
    tr.nodes(nodes);
    tr.getLayer()?.batchDraw();
  }, [selection, objects, editable, visible]);

  // ---- helpers ---------------------------------------------------------------
  const pointer = () => {
    const pos = p.stageRef.current!.getPointerPosition() ?? { x: 0, y: 0 };
    return { s: pos, w: toWorld(vpRef.current, pos.x, pos.y) };
  };
  const targetId = (t: Konva.Node | null): { id: string | null; badge: boolean; transformer: boolean } => {
    let n: Konva.Node | null = t;
    let badge = false;
    while (n && n !== p.stageRef.current) {
      if (n.getClassName?.() === 'Transformer') return { id: null, badge: false, transformer: true };
      if (n.hasName?.('comment-badge')) badge = true;
      if (n.hasName?.('obj')) return { id: n.id(), badge, transformer: false };
      n = n.getParent();
    }
    return { id: null, badge: false, transformer: false };
  };
  const withChildren = (ids: string[]) => {
    const out = new Set(ids);
    for (const id of ids) {
      const f = objRef.current.get(id);
      if (f?.type !== 'frame') continue;
      for (const o of objRef.current.values()) if (o.type !== 'connector' && o.id !== f.id && contains(f, o)) out.add(o.id);
    }
    return [...out].filter((id) => objRef.current.get(id)?.type !== 'connector');
  };

  const createObject = (type: ObjectType, x: number, y: number, w?: number, h?: number) => {
    const d = DEFAULT_SIZE[type];
    const ww = w ?? d.w, hh = h ?? d.h;
    const o: BoardObject = {
      id: newId(), type, x: Math.round(w ? x : x - ww / 2), y: Math.round(h ? y : y - hh / 2), w: Math.round(ww), h: Math.round(hh),
      text: type === 'frame' ? 'Frame' : '', z: Date.now(),
      ...(type === 'sticky' ? { fill: p.stickyColor } : FILL[type] ? { fill: FILL[type] } : {}),
    };
    board.stopCapturing();
    board.apply([{ op: 'create', object: o }]);
    board.stopCapturing();
    justCreated.current = o;
    setSelection([o.id]);
    if (type === 'sticky' || type === 'text') setEditingId(o.id);
    return o;
  };

  // ---- pointer handling ------------------------------------------------------
  const downs = useRef<{ x: number; y: number }[]>([]);
  const onDown = (e: Konva.KonvaEventObject<PointerEvent>) => {
    if (editingId) setEditingId(null);
    const { s, w } = pointer();
    downs.current = [downs.current[downs.current.length - 1], s].filter(Boolean);
    const btn = e.evt.button;
    const t = targetId(e.target);
    if (t.transformer) return;
    if (btn === 1 || spaceDown || tool === 'hand' || btn === 2) {
      gesture.current = { kind: 'pan', sx: s.x, sy: s.y, vp: vpRef.current };
      return;
    }
    if (t.badge && t.id) return p.onOpenComments(t.id);

    if (tool === 'connector' && editable) {
      const hit = t.id && objRef.current.get(t.id)?.type !== 'connector' ? t.id : hitTest([...objRef.current.values()], w.x, w.y)[0]?.id;
      if (hit) {
        gesture.current = { kind: 'connect', from: hit };
        setConnectLine([w.x, w.y, w.x, w.y]);
      }
      return;
    }
    if (tool !== 'select' && editable) {
      gesture.current = { kind: 'create', type: tool, wx: w.x, wy: w.y };
      return;
    }
    // select tool
    if (t.id) {
      const shift = e.evt.shiftKey || e.evt.metaKey;
      let next = selection;
      if (shift) next = selSet.has(t.id) ? selection.filter((x) => x !== t.id) : [...selection, t.id];
      else if (!selSet.has(t.id)) next = [t.id];
      setSelection(next);
      if (editable && next.includes(t.id)) {
        const orig = new Map<string, { x: number; y: number }>();
        for (const id of withChildren(next)) {
          const o = objRef.current.get(id);
          if (o) orig.set(id, { x: o.x, y: o.y });
        }
        board.stopCapturing();
        gesture.current = { kind: 'move', wx: w.x, wy: w.y, orig, moved: false };
      }
      return;
    }
    const additive = e.evt.shiftKey ? selection : [];
    if (!e.evt.shiftKey) setSelection([]);
    gesture.current = { kind: 'marquee', wx: w.x, wy: w.y, additive };
  };

  const moveRaf = useRef(0);
  const onMove = () => {
    const { s, w } = pointer();
    board.setCursor(w);
    const g = gesture.current;
    if (!g) return;
    if (g.kind === 'pan') {
      setVp({ ...g.vp, x: g.vp.x + s.x - g.sx, y: g.vp.y + s.y - g.sy });
    } else if (g.kind === 'move') {
      const dx = w.x - g.wx, dy = w.y - g.wy;
      if (!g.moved && Math.hypot(dx, dy) * vpRef.current.scale < 3) return;
      g.moved = true;
      // Write positions straight into the CRDT (batched per frame): everyone sees the drag live.
      cancelAnimationFrame(moveRaf.current);
      moveRaf.current = requestAnimationFrame(() => {
        const ops: Op[] = [];
        g.orig.forEach((o, id) => ops.push({ op: 'update', id, set: { x: Math.round(o.x + dx), y: Math.round(o.y + dy) } }));
        board.apply(ops);
      });
    } else if (g.kind === 'marquee') {
      setMarquee({ x: Math.min(g.wx, w.x), y: Math.min(g.wy, w.y), w: Math.abs(w.x - g.wx), h: Math.abs(w.y - g.wy) });
    } else if (g.kind === 'create') {
      setPreview({ x: Math.min(g.wx, w.x), y: Math.min(g.wy, w.y), w: Math.abs(w.x - g.wx), h: Math.abs(w.y - g.wy) });
    } else if (g.kind === 'connect') {
      setConnectLine((l) => (l ? [l[0], l[1], w.x, w.y] : l));
    }
  };

  const onUp = () => {
    const g = gesture.current;
    gesture.current = null;
    if (!g) return;
    const { w } = pointer();
    if (g.kind === 'move') {
      board.stopCapturing();
    } else if (g.kind === 'marquee') {
      const m = marquee;
      setMarquee(null);
      if (m && m.w * vpRef.current.scale > 3) {
        const hits = [...objRef.current.values()].filter((o) => {
          if (o.type === 'connector') return false;
          if (o.type === 'frame') return o.x >= m.x && o.y >= m.y && o.x + o.w <= m.x + m.w && o.y + o.h <= m.y + m.h;
          return intersects(m, o);
        });
        setSelection([...new Set([...g.additive, ...hits.map((o) => o.id)])]);
      }
    } else if (g.kind === 'create') {
      const r = preview;
      setPreview(null);
      const big = r && r.w * vpRef.current.scale > 12 && r.h * vpRef.current.scale > 12;
      if (big) createObject(g.type, r!.x, r!.y, r!.w, r!.h);
      else createObject(g.type, g.wx, g.wy);
      p.setTool('select');
    } else if (g.kind === 'connect') {
      setConnectLine(null);
      const hit = hitTest([...objRef.current.values()], w.x, w.y).find((o) => o.id !== g.from);
      if (hit) {
        const a = objRef.current.get(g.from)!;
        const id = newId();
        board.apply([{ op: 'create', object: { id, type: 'connector', from: g.from, to: hit.id, x: Math.min(a.x, hit.x), y: Math.min(a.y, hit.y), w: 0, h: 0, text: '', z: Date.now() } }]);
        board.stopCapturing();
        setSelection([id]);
      }
    }
  };

  const onDbl = (e: Konva.KonvaEventObject<MouseEvent>) => {
    if (!editable) return;
    // Konva reports any two clicks within 400 ms as a double-click; require both on the same spot.
    const [a, b] = downs.current;
    if (!a || !b || Math.hypot(a.x - b.x, a.y - b.y) > 6) return;
    const t = targetId(e.target);
    if (t.id) return setEditingId(t.id);
    if (tool === 'select') {
      const { w } = pointer();
      createObject('sticky', w.x, w.y);
    }
  };

  const onWheel = (e: Konva.KonvaEventObject<WheelEvent>) => {
    e.evt.preventDefault();
    const ev = e.evt;
    const cur = vpRef.current;
    if (ev.ctrlKey || ev.metaKey) {
      const { s } = pointer();
      const factor = Math.exp(-ev.deltaY * (ev.deltaMode === 1 ? 0.05 : 0.0025) * (ev.ctrlKey && !ev.metaKey && Math.abs(ev.deltaY) < 30 ? 4 : 1));
      const scale = Math.min(4, Math.max(0.04, cur.scale * factor));
      const k = scale / cur.scale;
      setVp({ scale, x: s.x - (s.x - cur.x) * k, y: s.y - (s.y - cur.y) * k });
    } else {
      const dx = ev.shiftKey && !ev.deltaX ? ev.deltaY : ev.deltaX;
      const dy = ev.shiftKey && !ev.deltaX ? 0 : ev.deltaY;
      setVp({ ...cur, x: cur.x - dx, y: cur.y - dy });
    }
  };

  const onTransformEnd = () => {
    const tr = trRef.current;
    if (!tr) return;
    const ops: Op[] = [];
    for (const node of tr.nodes()) {
      const o = objRef.current.get(node.id());
      if (!o) continue;
      const sx = node.scaleX(), sy = node.scaleY();
      node.scale({ x: 1, y: 1 });
      ops.push({ op: 'update', id: o.id, set: { x: Math.round(node.x()), y: Math.round(node.y()), w: Math.max(20, Math.round(o.w * sx)), h: Math.max(20, Math.round(o.h * sy)) } });
    }
    board.stopCapturing();
    board.apply(ops);
    board.stopCapturing();
  };

  // ---- keyboard ---------------------------------------------------------------
  const deleteSelection = useCallback(() => {
    if (!editable || !selection.length) return;
    const del = new Set(selection);
    for (const o of objRef.current.values()) if (o.type === 'connector' && (del.has(String(o.from)) || del.has(String(o.to)))) del.add(o.id);
    board.stopCapturing();
    board.apply([...del].map((id) => ({ op: 'delete' as const, id })));
    board.stopCapturing();
    setSelection([]);
  }, [selection, editable]);

  const duplicate = useCallback(() => {
    if (!editable || !selection.length) return;
    const idMap = new Map<string, string>();
    const ops: Op[] = [];
    for (const id of selection) {
      const o = objRef.current.get(id);
      if (!o || o.type === 'connector') continue;
      const nid = newId();
      idMap.set(id, nid);
      ops.push({ op: 'create', object: { ...o, id: nid, x: o.x + 30, y: o.y + 30, z: Date.now() + ops.length } });
    }
    for (const o of objRef.current.values()) {
      if (o.type === 'connector' && idMap.has(String(o.from)) && idMap.has(String(o.to))) {
        ops.push({ op: 'create', object: { ...o, id: newId(), from: idMap.get(String(o.from)), to: idMap.get(String(o.to)) } });
      }
    }
    board.stopCapturing();
    board.apply(ops);
    board.stopCapturing();
    setSelection([...idMap.values()]);
  }, [selection, editable]);

  useEffect(() => {
    const typing = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      return t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable;
    };
    const down = (e: KeyboardEvent) => {
      if (typing(e) || editingRef.current) return;
      const mod = e.ctrlKey || e.metaKey;
      if (e.code === 'Space') { setSpaceDown(true); e.preventDefault(); return; }
      if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? p.onRedo() : p.onUndo(); return; }
      if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); p.onRedo(); return; }
      if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); duplicate(); return; }
      if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); setSelection([...objRef.current.keys()]); return; }
      if (mod) return;
      if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSelection(); return; }
      if (e.key === 'Escape') { setSelection([]); p.setTool('select'); return; }
      if (e.key === 'Enter' && selection.length === 1 && editable) { e.preventDefault(); setEditingId(selection[0]); return; }
      if (e.key.startsWith('Arrow') && editable && selection.length) {
        e.preventDefault();
        const step = e.shiftKey ? 20 : 2;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
        board.apply(selection.map((id) => objRef.current.get(id)).filter((o): o is BoardObject => !!o && o.type !== 'connector')
          .map((o) => ({ op: 'update' as const, id: o.id, set: { x: o.x + dx, y: o.y + dy } })));
        return;
      }
      const map: Record<string, Tool> = { v: 'select', h: 'hand', n: 'sticky', s: 'sticky', r: 'rect', o: 'ellipse', t: 'text', f: 'frame', c: 'connector', l: 'connector' };
      const tl = map[e.key.toLowerCase()];
      if (tl && (editable || tl === 'select' || tl === 'hand')) p.setTool(tl);
    };
    const up = (e: KeyboardEvent) => e.code === 'Space' && setSpaceDown(false);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, [selection, editable, deleteSelection, duplicate, p.onUndo, p.onRedo]);

  // ---- overlays ---------------------------------------------------------------
  const editing = editingId ? objects.get(editingId) ?? (justCreated.current?.id === editingId ? justCreated.current : undefined) : undefined;
  const selObjs = selection.map((id) => objects.get(id)).filter((o): o is BoardObject => !!o);
  const selBox = selObjs.filter((o) => o.type !== 'connector');
  const cursorClass = spaceDown || tool === 'hand' ? 'cur-grab' : tool === 'select' ? '' : 'cur-cross';
  const grid = 24 * vp.scale;

  return (
    <div
      ref={wrapRef}
      className={`canvas-wrap ${cursorClass}`}
      style={{ backgroundSize: `${grid}px ${grid}px`, backgroundPosition: `${vp.x}px ${vp.y}px`, ...(grid < 8 ? { backgroundImage: 'none' } : {}) }}
      onPointerLeave={() => board.setCursor(null)}
      onContextMenu={(e) => e.preventDefault()}
    >
      <Stage
        ref={(s) => { p.stageRef.current = s; }}
        width={size.w}
        height={size.h}
        x={vp.x}
        y={vp.y}
        scaleX={vp.scale}
        scaleY={vp.scale}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onDblClick={onDbl}
        onDblTap={onDbl as any}
        onWheel={onWheel}
      >
        <Layer>
          {visible.frames.map((o) => <ShapeNode key={o.id} o={o} lod={lod} editing={editingId === o.id} comments={p.commentCounts.get(o.id) ?? 0} />)}
          {visible.conns.map(({ c, pts }) => <ConnectorNode key={c.id} o={c} points={pts} selected={selSet.has(c.id)} lod={lod} />)}
          {visible.rest.map((o) => <ShapeNode key={o.id} o={o} lod={lod} editing={editingId === o.id} comments={p.commentCounts.get(o.id) ?? 0} />)}
        </Layer>
        <Layer listening={true}>
          {/* other people's selections */}
          {board.remote.flatMap((u) => (u.selection ?? []).slice(0, 50).map((id) => {
            const o = objects.get(id);
            if (!o || o.type === 'connector') return null;
            return <Rect key={u.clientId + id} x={o.x - 4} y={o.y - 4} width={o.w + 8} height={o.h + 8} stroke={u.user.color} strokeWidth={2 / vp.scale} cornerRadius={6} dash={[6 / vp.scale, 4 / vp.scale]} listening={false} />;
          }))}
          {/* own selection outline (also for read-only users and connectors) */}
          {selObjs.filter((o) => o.type !== 'connector' && !editable).map((o) => (
            <Rect key={'sel' + o.id} x={o.x - 3} y={o.y - 3} width={o.w + 6} height={o.h + 6} stroke="#2F54EB" strokeWidth={2 / vp.scale} cornerRadius={5} listening={false} />
          ))}
          <Transformer
            ref={trRef}
            rotateEnabled={false}
            flipEnabled={false}
            ignoreStroke
            borderStroke="#2F54EB"
            anchorStroke="#2F54EB"
            anchorFill="#fff"
            anchorSize={9}
            anchorCornerRadius={2}
            keepRatio={false}
            boundBoxFunc={(oldB, newB) => (newB.width < 20 || newB.height < 20 ? oldB : newB)}
            onTransformEnd={onTransformEnd}
          />
          {marquee && <Rect {...{ x: marquee.x, y: marquee.y, width: marquee.w, height: marquee.h }} fill="rgba(47,84,235,0.08)" stroke="#2F54EB" strokeWidth={1 / vp.scale} listening={false} />}
          {preview && <Rect x={preview.x} y={preview.y} width={preview.w} height={preview.h} stroke="#2F54EB" dash={[6 / vp.scale, 4 / vp.scale]} strokeWidth={1.5 / vp.scale} listening={false} />}
          {connectLine && <Arrow points={connectLine} stroke="#2F54EB" fill="#2F54EB" strokeWidth={2 / vp.scale} dash={[8 / vp.scale, 5 / vp.scale]} listening={false} />}
        </Layer>
      </Stage>

      {/* live cursors with names */}
      {board.remote.map((u) => {
        if (!u.cursor) return null;
        const s = toScreen(vp, u.cursor.x, u.cursor.y);
        if (s.x < -20 || s.y < -20 || s.x > size.w + 20 || s.y > size.h + 20) return null;
        return (
          <div key={u.clientId} className="remote-cursor" style={{ transform: `translate(${s.x}px, ${s.y}px)`, color: u.user.color }}>
            <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden><path d="M1 1l6.5 15 2.2-6.3L16 7.5z" fill="currentColor" stroke="#fff" strokeWidth="1.2" strokeLinejoin="round" /></svg>
            <span style={{ background: u.user.color }}>{u.user.name}</span>
          </div>
        );
      })}

      {editable && selBox.length > 0 && !editing && !gesture.current && (
        <SelectionBar
          objs={selObjs}
          vp={vp}
          onColor={(fill) => { board.stopCapturing(); board.apply(selObjs.filter((o) => o.type !== 'connector').map((o) => ({ op: 'update', id: o.id, set: { fill } }))); board.stopCapturing(); }}
          onFont={(d) => board.apply(selObjs.filter((o) => o.type === 'text' || o.type === 'rect' || o.type === 'sticky').map((o) => ({ op: 'update', id: o.id, set: { fontSize: Math.max(10, Math.min(120, Math.round((o.type === 'sticky' ? stickyFontSize(o) : o.fontSize || (o.type === 'text' ? 20 : 15)) + d))) } })))}
          onFront={() => board.apply(selObjs.map((o, i) => ({ op: 'update', id: o.id, set: { z: Date.now() + i } })))}
          onComment={() => p.onOpenComments(selObjs[0].id)}
          onDelete={deleteSelection}
        />
      )}
      {!editable && selObjs.length === 1 && (
        <div className="sel-bar" style={selBarPos(selObjs, vp)}>
          <button className="btn small" onClick={() => p.onOpenComments(selObjs[0].id)}>Comment</button>
        </div>
      )}

      {editing && (
        <TextEditor
          key={editing.id}
          o={editing}
          vp={vp}
          onChange={(text) => board.apply([{ op: 'update', id: editing.id, set: { text } }])}
          onDone={() => { setEditingId(null); board.stopCapturing(); }}
        />
      )}
    </div>
  );
}

function selBarPos(objs: BoardObject[], vp: Viewport) {
  const b = objs.reduce((acc, o) => ({ x: Math.min(acc.x, o.x), y: Math.min(acc.y, o.y), r: Math.max(acc.r, o.x + o.w) }), { x: Infinity, y: Infinity, r: -Infinity });
  const s = toScreen(vp, (b.x + b.r) / 2, b.y);
  return { left: s.x, top: Math.max(8, s.y - 54) };
}

function SelectionBar(props: { objs: BoardObject[]; vp: Viewport; onColor: (c: string) => void; onFont: (d: number) => void; onFront: () => void; onComment: () => void; onDelete: () => void }) {
  const hasSticky = props.objs.some((o) => o.type === 'sticky');
  const colors = hasSticky ? STICKY_COLORS : ['#FFFFFF', '#E8F4FF', '#EAF8E2', '#FFF6D6', '#FFE9F1', '#F5EBFF', '#1E2430'];
  return (
    <div className="sel-bar" style={selBarPos(props.objs, props.vp)} onPointerDown={(e) => e.stopPropagation()}>
      {colors.map((c) => <button key={c} className="swatch" style={{ background: c }} aria-label={`Color ${c}`} onClick={() => props.onColor(c)} />)}
      <span className="sep" />
      <button className="btn icon" title="Smaller text" onClick={() => props.onFont(-2)}>A−</button>
      <button className="btn icon" title="Larger text" onClick={() => props.onFont(2)}>A+</button>
      <button className="btn icon" title="Bring to front" onClick={props.onFront}>⤒</button>
      {props.objs.length === 1 && <button className="btn small" onClick={props.onComment}>Comment</button>}
      <button className="btn icon danger" title="Delete (Del)" onClick={props.onDelete}>✕</button>
    </div>
  );
}

function TextEditor({ o, vp, onChange, onDone }: { o: BoardObject; vp: Viewport; onChange: (t: string) => void; onDone: () => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState(String(o.text ?? ''));
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const s = toScreen(vp, o.x, o.y);
  const isConn = o.type === 'connector';
  const fs = (o.type === 'sticky' ? stickyFontSize(o) : o.type === 'frame' ? 20 : o.fontSize || (o.type === 'text' ? 20 : 15)) * vp.scale;
  const style: React.CSSProperties = isConn
    ? { left: '50%', top: 80, width: 280, height: 40, fontSize: 14, transform: 'translateX(-50%)' }
    : o.type === 'frame'
      ? { left: s.x + 16 * vp.scale, top: s.y + 10 * vp.scale, width: Math.max(120, (o.w - 32) * vp.scale), height: 36 * vp.scale, fontSize: fs, fontWeight: 700 }
      : { left: s.x, top: s.y, width: o.w * vp.scale, height: Math.max(o.h, 40) * vp.scale, fontSize: fs, padding: o.type === 'sticky' ? 14 * vp.scale : 4, textAlign: o.type === 'text' ? 'left' : 'center', background: o.type === 'sticky' ? o.fill || '#FFE58A' : '#fff' };
  return (
    <textarea
      ref={ref}
      className={`text-editor ${isConn ? 'floating' : ''}`}
      style={style}
      value={value}
      placeholder={isConn ? 'Connector label' : 'Type…'}
      aria-label="Edit text"
      onChange={(e) => {
        setValue(e.target.value);
        onChange(e.target.value);
      }}
      onBlur={onDone}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey || isConn || o.type === 'frame'))) {
          e.preventDefault();
          onDone();
        }
      }}
    />
  );
}
