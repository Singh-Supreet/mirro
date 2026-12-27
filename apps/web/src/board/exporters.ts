import { bounds, type BoardObject } from '@mirro/shared';
import { connectorPoints } from './geometry';
import { stickyFontSize } from './Shapes';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
let measureCtx: CanvasRenderingContext2D | null = null;

function wrap(text: string, width: number, fontSize: number, weight = 400): string[] {
  measureCtx ??= document.createElement('canvas').getContext('2d');
  const ctx = measureCtx!;
  ctx.font = `${weight} ${fontSize}px "Public Sans", sans-serif`;
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      const test = line ? line + ' ' + word : word;
      if (ctx.measureText(test).width > width && line) {
        out.push(line);
        line = word;
      } else line = test;
    }
    out.push(line);
  }
  return out;
}

function textBlock(text: string, x: number, y: number, w: number, h: number, fs: number, align: 'middle' | 'start', vcenter: boolean, weight = 400) {
  const lines = wrap(text, Math.max(10, w), fs, weight);
  const lh = fs * 1.25;
  const maxLines = Math.max(1, Math.floor(h / lh));
  const shown = lines.slice(0, maxLines);
  const total = shown.length * lh;
  const y0 = vcenter ? y + (h - total) / 2 + fs : y + fs;
  const ax = align === 'middle' ? x + w / 2 : x;
  return `<text font-family="Public Sans, sans-serif" font-size="${fs}" font-weight="${weight}" fill="#1E2430" text-anchor="${align}">` +
    shown.map((l, i) => `<tspan x="${ax}" y="${y0 + i * lh}">${esc(l)}</tspan>`).join('') + '</text>';
}

/** Render the whole board (or a subset) as a standalone SVG document. */
export function boardToSvg(objects: Map<string, BoardObject>, only?: Set<string>): { svg: string; w: number; h: number } {
  const list = [...objects.values()].filter((o) => !only || only.has(o.id));
  const shapes = list.filter((o) => o.type !== 'connector');
  const b = bounds(shapes.length ? shapes : [{ x: 0, y: 0, w: 400, h: 300 }]);
  const pad = 40;
  const vx = b.x - pad, vy = b.y - pad, w = Math.ceil(b.w + pad * 2), h = Math.ceil(b.h + pad * 2);
  const byZ = (a: BoardObject, c: BoardObject) => (a.z ?? 0) - (c.z ?? 0);
  const frames = list.filter((o) => o.type === 'frame').sort(byZ);
  const conns = list.filter((o) => o.type === 'connector');
  const rest = list.filter((o) => o.type !== 'frame' && o.type !== 'connector').sort(byZ);
  const parts: string[] = [];
  for (const o of frames) {
    parts.push(`<rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" rx="14" fill="${o.fill || '#F6F7F9'}" stroke="#C3CBD5"/>`);
    parts.push(`<text x="${o.x + 20}" y="${o.y + 36}" font-family="Bricolage Grotesque, sans-serif" font-weight="700" font-size="20" fill="#3A4357">${esc(String(o.text || 'Frame'))}</text>`);
  }
  for (const c of conns) {
    const pts = connectorPoints(c, objects);
    if (!pts) continue;
    const [x1, y1, x2, y2] = pts;
    parts.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${c.stroke || '#3B4252'}" stroke-width="1.75" marker-end="url(#arrow)"/>`);
    if (c.text) parts.push(`<text x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 - 4}" font-family="Public Sans, sans-serif" font-size="12" fill="#3A4357" text-anchor="middle">${esc(String(c.text))}</text>`);
  }
  for (const o of rest) {
    const t = String(o.text ?? '');
    if (o.type === 'sticky') {
      parts.push(`<rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" rx="3" fill="${o.fill || '#FFE58A'}" filter="url(#shadow)"/>`);
      if (t) parts.push(textBlock(t, o.x + 14, o.y + 14, o.w - 28, o.h - 28, stickyFontSize(o), 'middle', true));
    } else if (o.type === 'rect') {
      parts.push(`<rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" rx="8" fill="${o.fill || '#fff'}" stroke="${o.stroke || '#1E2430'}" stroke-width="1.5"/>`);
      if (t) parts.push(textBlock(t, o.x + 10, o.y + 6, o.w - 20, o.h - 12, o.fontSize || 15, 'middle', true));
    } else if (o.type === 'ellipse') {
      parts.push(`<ellipse cx="${o.x + o.w / 2}" cy="${o.y + o.h / 2}" rx="${o.w / 2}" ry="${o.h / 2}" fill="${o.fill || '#fff'}" stroke="${o.stroke || '#1E2430'}" stroke-width="1.5"/>`);
      if (t) parts.push(textBlock(t, o.x + o.w * 0.12, o.y + 6, o.w * 0.76, o.h - 12, o.fontSize || 15, 'middle', true));
    } else if (o.type === 'text' && t) {
      const fs = o.fontSize || 20;
      parts.push(textBlock(t, o.x, o.y, o.w, Math.max(o.h, fs * 1.4 * 40), fs, 'start', false, fs >= 28 ? 700 : 400));
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${vx} ${vy} ${w} ${h}">` +
    `<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="9" markerHeight="9" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="#3B4252"/></marker>` +
    `<filter id="shadow" x="-10%" y="-10%" width="130%" height="140%"><feDropShadow dx="0" dy="3" stdDeviation="4" flood-color="#1E2430" flood-opacity="0.14"/></filter></defs>` +
    `<rect x="${vx}" y="${vy}" width="${w}" height="${h}" fill="#FFFFFF"/>` + parts.join('') + '</svg>';
  return { svg, w, h };
}

function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

async function svgToCanvas(svg: string, w: number, h: number) {
  const scale = Math.min(2, 14000 / Math.max(w, h));
  const img = new Image();
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}

const safe = (s: string) => s.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'board';

export async function exportBoard(kind: 'svg' | 'png' | 'pdf', objects: Map<string, BoardObject>, name: string, only?: Set<string>) {
  const { svg, w, h } = boardToSvg(objects, only);
  if (kind === 'svg') return download(new Blob([svg], { type: 'image/svg+xml' }), `${safe(name)}.svg`);
  const canvas = await svgToCanvas(svg, w, h);
  if (kind === 'png') {
    const blob = await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), 'image/png'));
    return download(blob, `${safe(name)}.png`);
  }
  const { jsPDF } = await import('jspdf');
  const pdf = new jsPDF({ orientation: w > h ? 'landscape' : 'portrait', unit: 'pt', format: [w, h], compress: true });
  pdf.addImage(canvas.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, w, h);
  pdf.save(`${safe(name)}.pdf`);
}
