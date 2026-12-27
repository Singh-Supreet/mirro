import { memo } from 'react';
import { Arrow, Circle, Ellipse, Group, Label, Rect, Tag, Text } from 'react-konva';
import type { BoardObject } from '@mirro/shared';

export const FONT = '"Public Sans", system-ui, sans-serif';
export const DISPLAY = '"Bricolage Grotesque", "Public Sans", system-ui, sans-serif';
const INK = '#1E2430';

/** Shrink sticky text as it grows so it stays inside the note. */
export function stickyFontSize(o: BoardObject) {
  if (o.fontSize) return o.fontSize;
  const len = String(o.text ?? '').length;
  const base = Math.min(o.w, o.h) / 8.5;
  if (len < 30) return base;
  if (len < 80) return base * 0.82;
  if (len < 160) return base * 0.68;
  return base * 0.56;
}

interface ShapeProps {
  o: BoardObject;
  /** Level of detail: 'lite' drops text and shadows when zoomed far out on big boards. */
  lod: 'full' | 'lite';
  editing: boolean;
  comments: number;
}

const Badge = ({ x, count }: { x: number; count: number }) =>
  count > 0 ? (
    <Group x={x} y={-10} name="comment-badge">
      <Circle radius={11} fill="#2F54EB" stroke="#fff" strokeWidth={2} />
      <Text text={String(count)} fontSize={11} fontStyle="600" fill="#fff" width={22} height={22} x={-11} y={-11} align="center" verticalAlign="middle" fontFamily={FONT} listening={false} />
    </Group>
  ) : null;

export const ShapeNode = memo(function ShapeNode({ o, lod, editing, comments }: ShapeProps) {
  const text = editing ? '' : String(o.text ?? '');
  const common = { id: o.id, name: 'obj', x: o.x, y: o.y };
  switch (o.type) {
    case 'sticky': {
      const fs = stickyFontSize(o);
      return (
        <Group {...common}>
          <Rect
            width={o.w} height={o.h} fill={o.fill || '#FFE58A'} cornerRadius={3}
            shadowEnabled={lod === 'full'} shadowColor="#1E2430" shadowOpacity={0.14} shadowBlur={10} shadowOffsetY={4}
            perfectDrawEnabled={false}
          />
          {lod === 'full' && text && (
            <Text text={text} width={o.w} height={o.h} padding={14} fontSize={fs} lineHeight={1.25} fontFamily={FONT} fill={INK} align="center" verticalAlign="middle" ellipsis wrap="word" listening={false} perfectDrawEnabled={false} />
          )}
          <Badge x={o.w} count={comments} />
        </Group>
      );
    }
    case 'rect':
      return (
        <Group {...common}>
          <Rect width={o.w} height={o.h} fill={o.fill || '#FFFFFF'} stroke={o.stroke || INK} strokeWidth={1.5} cornerRadius={8} perfectDrawEnabled={false} />
          {lod === 'full' && text && (
            <Text text={text} width={o.w} height={o.h} padding={10} fontSize={o.fontSize || 15} lineHeight={1.25} fontFamily={FONT} fill={INK} align="center" verticalAlign="middle" ellipsis listening={false} perfectDrawEnabled={false} />
          )}
          <Badge x={o.w} count={comments} />
        </Group>
      );
    case 'ellipse':
      return (
        <Group {...common}>
          <Ellipse x={o.w / 2} y={o.h / 2} radiusX={o.w / 2} radiusY={o.h / 2} fill={o.fill || '#FFFFFF'} stroke={o.stroke || INK} strokeWidth={1.5} perfectDrawEnabled={false} />
          {lod === 'full' && text && (
            <Text text={text} x={o.w * 0.12} width={o.w * 0.76} height={o.h} fontSize={o.fontSize || 15} lineHeight={1.2} fontFamily={FONT} fill={INK} align="center" verticalAlign="middle" ellipsis listening={false} perfectDrawEnabled={false} />
          )}
          <Badge x={o.w * 0.85} count={comments} />
        </Group>
      );
    case 'text':
      return (
        <Group {...common}>
          <Rect width={o.w} height={o.h} fill="transparent" />
          {lod === 'full' && (
            <Text text={text || (editing ? '' : 'Text')} width={o.w} fontSize={o.fontSize || 20} lineHeight={1.3} fontFamily={(o.fontSize ?? 20) >= 28 ? DISPLAY : FONT} fontStyle={(o.fontSize ?? 20) >= 28 ? '700' : 'normal'} fill={text ? o.fill && o.fill !== 'transparent' ? o.fill : INK : '#8A94A6'} listening={false} perfectDrawEnabled={false} />
          )}
          <Badge x={o.w} count={comments} />
        </Group>
      );
    case 'frame':
      return (
        <Group {...common}>
          <Rect width={o.w} height={o.h} fill={o.fill || '#F6F7F9'} stroke="#C3CBD5" strokeWidth={1} cornerRadius={14} perfectDrawEnabled={false} />
          <Text text={text || 'Frame'} x={20} y={16} width={Math.max(10, o.w - 40)} fontSize={20} fontFamily={DISPLAY} fontStyle="700" fill="#3A4357" ellipsis wrap="none" listening={false} perfectDrawEnabled={false} />
          <Badge x={o.w} count={comments} />
        </Group>
      );
    default:
      return null;
  }
});

export const ConnectorNode = memo(
  function ConnectorNode({ o, points, selected, lod }: { o: BoardObject; points: number[]; selected: boolean; lod: 'full' | 'lite' }) {
    const [x1, y1, x2, y2] = points;
    const label = String(o.text ?? '');
    return (
      <Group id={o.id} name="obj connector">
        <Arrow points={points} stroke={selected ? '#2F54EB' : o.stroke || '#3B4252'} fill={selected ? '#2F54EB' : o.stroke || '#3B4252'} strokeWidth={selected ? 3 : 1.75} pointerLength={10} pointerWidth={9} hitStrokeWidth={14} perfectDrawEnabled={false} />
        {lod === 'full' && label && (
          <Label x={(x1 + x2) / 2} y={(y1 + y2) / 2} listening={false}>
            <Tag fill="#E9EDF2" cornerRadius={4} pointerDirection="none" />
            <Text text={label} fontSize={12} padding={4} fontFamily={FONT} fill="#3A4357" offsetX={0} />
          </Label>
        )}
      </Group>
    );
  },
  (a, b) => a.o === b.o && a.selected === b.selected && a.lod === b.lod && a.points.every((v, i) => v === b.points[i]),
);
