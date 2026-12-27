import { newId } from './ops';
import type { BoardObject } from './types';

export type TemplateName = 'retro' | 'journey' | 'brainstorm';

export const TEMPLATES: { id: TemplateName; name: string; description: string }[] = [
  { id: 'retro', name: 'Retrospective', description: 'Went well · To improve · Action items' },
  { id: 'journey', name: 'User journey', description: 'Stages × doing / thinking / feeling / opportunities' },
  { id: 'brainstorm', name: 'Brainstorm', description: 'Central question with idea space' },
];

const frame = (x: number, y: number, w: number, h: number, text: string, fill = '#F6F7F9'): BoardObject => ({
  id: newId(), type: 'frame', x, y, w, h, text, fill, z: 1,
});
const sticky = (x: number, y: number, text: string, fill: string): BoardObject => ({
  id: newId(), type: 'sticky', x, y, w: 180, h: 180, text, fill, z: 10,
});
const label = (x: number, y: number, w: number, text: string, fontSize = 20): BoardObject => ({
  id: newId(), type: 'text', x, y, w, h: fontSize * 1.6, text, fontSize, z: 5,
});

/** Build a template's objects with top-left at (ox, oy). Fresh ids every call. */
export function buildTemplate(name: TemplateName, ox = 0, oy = 0): BoardObject[] {
  if (name === 'retro') {
    const cols = [
      { t: 'Went well', c: '#C8F0B4' },
      { t: 'To improve', c: '#FFC6A5' },
      { t: 'Action items', c: '#B9E3FF' },
    ];
    const out: BoardObject[] = [label(ox, oy, 900, 'Sprint retrospective', 36)];
    cols.forEach((col, i) => {
      const x = ox + i * 520;
      out.push(frame(x, oy + 80, 480, 720, col.t));
      out.push(sticky(x + 30, oy + 140, `Add a note to "${col.t}"`, col.c));
    });
    return out;
  }
  if (name === 'journey') {
    const stages = ['Discover', 'Sign up', 'Onboard', 'Use', 'Share'];
    const rows = [
      { t: 'Doing', c: '#B9E3FF' },
      { t: 'Thinking', c: '#E5CCFF' },
      { t: 'Feeling', c: '#FFE58A' },
      { t: 'Opportunities', c: '#C8F0B4' },
    ];
    const out: BoardObject[] = [label(ox, oy, 900, 'User journey map', 36)];
    stages.forEach((s, i) => out.push(frame(ox + 200 + i * 240, oy + 80, 220, 80 + rows.length * 220, s)));
    rows.forEach((r, j) => {
      out.push(label(ox, oy + 180 + j * 220, 180, r.t, 22));
      stages.forEach((_s, i) => out.push(sticky(ox + 220 + i * 240, oy + 140 + j * 220, '', r.c)));
    });
    return out;
  }
  // brainstorm
  return [
    label(ox, oy, 900, 'Brainstorm', 36),
    { id: newId(), type: 'ellipse', x: ox + 300, y: oy + 300, w: 320, h: 180, text: 'What problem are we solving?', fill: '#FFFFFF', z: 5 },
    frame(ox, oy + 80, 920, 640, 'Ideas'),
  ];
}
