/**
 * Deterministic heuristics used when no LLM key is configured, the provider is
 * rate-limited, or it returns something unusable. Quality is lower than the
 * model, but the output has exactly the same shape, so it lands on the board
 * as the same kind of CRDT edit and is undoable the same way.
 */
import type { BoardObject } from '@mirro/shared';

const STOP = new Set(
  ('a an the and or but if then else of to in on at by for with from up down is are was were be been being it its this that these those ' +
    'we our you your they their i me my he she his her them us not no yes do does did done have has had can could should would will just ' +
    'more most very so too also than as into about over after before again there here what when where who why how all any each few some such ' +
    'only own same other new get got make made lot lots really thing things need needs like').split(' '),
);

export function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[a-z][a-z0-9+#-]{2,}/g) ?? [])
    .filter((w) => !STOP.has(w))
    .map(stem);
}

function stem(w: string): string {
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Greedy keyword clustering: themes = most shared keywords; each note joins its strongest shared keyword. */
export function clusterFallback(notes: { id: string; text: string }[]): { label: string; note_ids: string[] }[] {
  const toks = new Map(notes.map((n) => [n.id, new Set(tokens(n.text))]));
  const df = new Map<string, number>();
  for (const set of toks.values()) for (const t of set) df.set(t, (df.get(t) ?? 0) + 1);
  const shared = [...df.entries()].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const maxThemes = Math.min(6, Math.max(2, Math.round(Math.sqrt(notes.length))));
  const themes = new Map<string, string[]>();
  const chosen = shared.slice(0, maxThemes * 2).map(([t]) => t);
  for (const n of notes) {
    const set = toks.get(n.id)!;
    const k = chosen.find((t) => set.has(t));
    const key = k ?? '__other';
    if (!themes.has(key)) themes.set(key, []);
    themes.get(key)!.push(n.id);
  }
  // merge tiny themes into "Other" when we have too many
  let list = [...themes.entries()].sort((a, b) => b[1].length - a[1].length);
  if (list.length > maxThemes) {
    const keep = list.slice(0, maxThemes - 1).filter(([k]) => k !== '__other');
    const rest = list.filter((e) => !keep.includes(e)).flatMap(([, ids]) => ids);
    list = [...keep, ['__other', rest]];
  }
  return list.map(([k, ids]) => ({ label: k === '__other' ? 'Other' : cap(k), note_ids: ids }));
}

export interface DiagramSpec {
  title: string;
  nodes: { id: string; label: string; kind: string }[];
  edges: { from: string; to: string; label?: string }[];
}

const KNOWN: { match: RegExp; spec: DiagramSpec }[] = [
  {
    match: /url\s*shorten|tinyurl|bit\.?ly|short\s*link/i,
    spec: {
      title: 'URL shortener architecture',
      nodes: [
        { id: 'client', label: 'Client (browser / app)', kind: 'client' },
        { id: 'dns', label: 'DNS + CDN', kind: 'external' },
        { id: 'lb', label: 'Load balancer', kind: 'service' },
        { id: 'api', label: 'Shorten API\nPOST /urls', kind: 'service' },
        { id: 'redirect', label: 'Redirect service\nGET /:code → 301', kind: 'service' },
        { id: 'idgen', label: 'ID generator\n(base62 / ranges)', kind: 'service' },
        { id: 'cache', label: 'Cache (Redis)\ncode → long URL', kind: 'cache' },
        { id: 'db', label: 'URL store\n(key-value DB)', kind: 'database' },
        { id: 'queue', label: 'Click events queue', kind: 'queue' },
        { id: 'analytics', label: 'Analytics worker', kind: 'worker' },
        { id: 'olap', label: 'Analytics DB', kind: 'database' },
      ],
      edges: [
        { from: 'client', to: 'dns', label: 'HTTPS' },
        { from: 'dns', to: 'lb' },
        { from: 'lb', to: 'api', label: 'create' },
        { from: 'lb', to: 'redirect', label: 'resolve' },
        { from: 'api', to: 'idgen', label: 'next id' },
        { from: 'api', to: 'db', label: 'write' },
        { from: 'redirect', to: 'cache', label: 'lookup' },
        { from: 'cache', to: 'db', label: 'miss' },
        { from: 'redirect', to: 'queue', label: 'click' },
        { from: 'queue', to: 'analytics' },
        { from: 'analytics', to: 'olap' },
      ],
    },
  },
  {
    match: /chat|messag|whatsapp|slack/i,
    spec: {
      title: 'Chat system architecture',
      nodes: [
        { id: 'client', label: 'Mobile / web client', kind: 'client' },
        { id: 'lb', label: 'Load balancer', kind: 'service' },
        { id: 'ws', label: 'WebSocket gateway', kind: 'service' },
        { id: 'api', label: 'REST API', kind: 'service' },
        { id: 'pubsub', label: 'Pub/Sub (Redis)', kind: 'queue' },
        { id: 'msg', label: 'Message service', kind: 'service' },
        { id: 'db', label: 'Message store', kind: 'database' },
        { id: 'push', label: 'Push notifications', kind: 'external' },
      ],
      edges: [
        { from: 'client', to: 'lb' }, { from: 'lb', to: 'ws', label: 'realtime' }, { from: 'lb', to: 'api' },
        { from: 'ws', to: 'pubsub' }, { from: 'pubsub', to: 'msg' }, { from: 'msg', to: 'db', label: 'persist' },
        { from: 'msg', to: 'push', label: 'offline users' }, { from: 'api', to: 'db' },
      ],
    },
  },
  {
    match: /shop|e-?commerce|store|checkout|cart/i,
    spec: {
      title: 'E-commerce architecture',
      nodes: [
        { id: 'client', label: 'Web / mobile', kind: 'client' }, { id: 'gw', label: 'API gateway', kind: 'service' },
        { id: 'catalog', label: 'Catalog service', kind: 'service' }, { id: 'cart', label: 'Cart service', kind: 'service' },
        { id: 'order', label: 'Order service', kind: 'service' }, { id: 'pay', label: 'Payment provider', kind: 'external' },
        { id: 'search', label: 'Search index', kind: 'database' }, { id: 'db', label: 'Orders DB', kind: 'database' },
        { id: 'cache', label: 'Session cache', kind: 'cache' }, { id: 'queue', label: 'Event bus', kind: 'queue' },
      ],
      edges: [
        { from: 'client', to: 'gw' }, { from: 'gw', to: 'catalog' }, { from: 'gw', to: 'cart' }, { from: 'gw', to: 'order' },
        { from: 'catalog', to: 'search' }, { from: 'cart', to: 'cache' }, { from: 'order', to: 'db' },
        { from: 'order', to: 'pay', label: 'charge' }, { from: 'order', to: 'queue', label: 'OrderPlaced' },
      ],
    },
  },
];

/** Pick a known architecture, or parse "A -> B -> C" chains, or build a generic web stack around the prompt's nouns. */
export function diagramFallback(prompt: string): DiagramSpec {
  const known = KNOWN.find((k) => k.match.test(prompt));
  if (known) return structuredClone(known.spec);
  if (/->|→/.test(prompt)) {
    const nodes = new Map<string, { id: string; label: string; kind: string }>();
    const edges: DiagramSpec['edges'] = [];
    for (const line of prompt.split(/[\n;,]+/)) {
      const parts = line.split(/->|→/).map((p) => p.trim()).filter(Boolean);
      parts.forEach((p) => {
        const id = p.toLowerCase().replace(/[^a-z0-9]+/g, '_');
        if (!nodes.has(id)) nodes.set(id, { id, label: p.slice(0, 60), kind: guessKind(p) });
      });
      for (let i = 0; i + 1 < parts.length; i++) {
        edges.push({ from: parts[i].toLowerCase().replace(/[^a-z0-9]+/g, '_'), to: parts[i + 1].toLowerCase().replace(/[^a-z0-9]+/g, '_') });
      }
    }
    return { title: 'Diagram', nodes: [...nodes.values()], edges };
  }
  const subject = prompt.replace(/^(please\s+)?(draw|create|make|design|show)\s+(me\s+)?(the\s+|an?\s+)?(architecture|diagram|system design)\s+(of|for)\s+(an?\s+|the\s+)?/i, '').trim() || 'system';
  return {
    title: `${cap(subject.slice(0, 60))} architecture`,
    nodes: [
      { id: 'client', label: 'Client', kind: 'client' },
      { id: 'lb', label: 'Load balancer', kind: 'service' },
      { id: 'api', label: `${cap(subject.slice(0, 40))} API`, kind: 'service' },
      { id: 'worker', label: 'Background workers', kind: 'worker' },
      { id: 'queue', label: 'Job queue', kind: 'queue' },
      { id: 'cache', label: 'Cache', kind: 'cache' },
      { id: 'db', label: 'Primary database', kind: 'database' },
    ],
    edges: [
      { from: 'client', to: 'lb', label: 'HTTPS' }, { from: 'lb', to: 'api' }, { from: 'api', to: 'cache', label: 'read' },
      { from: 'api', to: 'db', label: 'write' }, { from: 'api', to: 'queue', label: 'enqueue' }, { from: 'queue', to: 'worker' },
      { from: 'worker', to: 'db' },
    ],
  };
}

export function guessKind(label: string): string {
  const l = label.toLowerCase();
  if (/(db|database|sql|postgres|mysql|mongo|dynamo|store|storage|s3|bucket|warehouse)/.test(l)) return 'database';
  if (/(cache|redis|memcache)/.test(l)) return 'cache';
  if (/(queue|kafka|sqs|bus|pub\/?sub|stream)/.test(l)) return 'queue';
  if (/(client|browser|user|mobile|app\b)/.test(l)) return 'client';
  if (/(worker|job|cron|consumer)/.test(l)) return 'worker';
  if (/(stripe|third|external|api\.|provider|email|sms)/.test(l)) return 'external';
  return 'service';
}

const ACTION_RE = /\b(todo|to-do|action|follow[- ]?up|should|need to|must|will|let's|fix|add|create|schedule|investigate|update|remove|improve|review|ship|assign|owner)\b/i;

export function summaryFallback(objects: BoardObject[]) {
  const frames = objects.filter((o) => o.type === 'frame');
  const content = objects.filter((o) => ['sticky', 'text', 'rect', 'ellipse'].includes(o.type) && String(o.text ?? '').trim());
  const inFrame = (o: BoardObject, f: BoardObject) =>
    o.x + o.w / 2 >= f.x && o.x + o.w / 2 <= f.x + f.w && o.y + o.h / 2 >= f.y && o.y + o.h / 2 <= f.y + f.h;
  const sections = frames
    .map((f) => ({ name: String(f.text || 'Untitled frame'), items: content.filter((o) => inFrame(o, f)).map((o) => String(o.text)) }))
    .filter((s) => s.items.length);
  const actionFrames = frames.filter((f) => /action|next step|todo|to do/i.test(String(f.text)));
  const actions = new Set<string>();
  for (const o of content) {
    const t = String(o.text).trim();
    if (actionFrames.some((f) => inFrame(o, f)) || ACTION_RE.test(t)) actions.add(t.replace(/\s+/g, ' ').slice(0, 140));
  }
  const counts = objects.reduce<Record<string, number>>((m, o) => ((m[o.type] = (m[o.type] ?? 0) + 1), m), {});
  const topWords = topKeywords(content.map((o) => String(o.text)), 6);
  const parts = [
    `The board has ${objects.length} objects (${Object.entries(counts).map(([k, v]) => `${v} ${k}${v > 1 ? 's' : ''}`).join(', ')}).`,
    sections.length ? `Sections: ${sections.map((s) => `${s.name} (${s.items.length})`).join(', ')}.` : '',
    topWords.length ? `Recurring topics: ${topWords.join(', ')}.` : '',
    ...sections.slice(0, 5).map((s) => `${s.name}: ${s.items.slice(0, 3).map((i) => i.replace(/\s+/g, ' ').slice(0, 60)).join('; ')}${s.items.length > 3 ? '…' : ''}`),
  ].filter(Boolean);
  return {
    summary: parts.join('\n'),
    themes: topWords.map(cap),
    action_items: [...actions].slice(0, 10).map((text) => ({ text, owner: null as string | null })),
  };
}

function topKeywords(texts: string[], n: number) {
  const f = new Map<string, number>();
  for (const t of texts) for (const w of new Set(tokens(t))) f.set(w, (f.get(w) ?? 0) + 1);
  return [...f.entries()].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1]).slice(0, n).map(([w]) => w);
}

/** Rule-based system design review: leaves comments on specific shapes. */
export function critiqueFallback(objects: BoardObject[]) {
  const shapes = objects.filter((o) => ['rect', 'ellipse', 'sticky', 'text'].includes(o.type) && String(o.text ?? '').trim());
  const conns = objects.filter((o) => o.type === 'connector');
  const degree = new Map<string, number>();
  for (const c of conns) {
    if (c.from) degree.set(c.from, (degree.get(c.from) ?? 0) + 1);
    if (c.to) degree.set(c.to, (degree.get(c.to) ?? 0) + 1);
  }
  const comments: { object_id: string | null; comment: string }[] = [];
  const kinds = new Map(shapes.map((s) => [s.id, guessKind(String(s.text))]));
  const has = (k: string) => [...kinds.values()].includes(k);
  for (const s of shapes) {
    const k = kinds.get(s.id)!;
    const label = String(s.text).split('\n')[0].slice(0, 40);
    if (conns.length && !degree.get(s.id)) comments.push({ object_id: s.id, comment: `"${label}" isn't connected to anything. Is it part of the request path, or can it be removed?` });
    else if (k === 'database' && !has('cache')) comments.push({ object_id: s.id, comment: `Reads all hit "${label}". Consider a cache in front of it for hot keys, and plan replicas / backups.` });
    else if (k === 'database') comments.push({ object_id: s.id, comment: `What is the partitioning / sharding key for "${label}", and how is it backed up?` });
    else if (k === 'service' && (degree.get(s.id) ?? 0) >= 4) comments.push({ object_id: s.id, comment: `"${label}" has many dependencies — a likely bottleneck and single point of failure. Can it scale horizontally behind a load balancer?` });
    else if (k === 'queue') comments.push({ object_id: s.id, comment: `Define retry, dead-letter and idempotency behaviour for consumers of "${label}".` });
    else if (k === 'external') comments.push({ object_id: s.id, comment: `Calls to "${label}" need timeouts, retries with backoff and a circuit breaker.` });
  }
  const overall: string[] = [];
  if (!shapes.length) overall.push('There is no system design on this board yet — try "Text to diagram" first.');
  if (shapes.length && !has('cache')) overall.push('No caching layer is shown.');
  if (shapes.length && !/load\s*balanc|gateway|lb\b/i.test(shapes.map((s) => s.text).join(' '))) overall.push('No load balancer / gateway: how does traffic reach multiple instances?');
  if (shapes.length && !/auth|login|token|identity/i.test(shapes.map((s) => s.text).join(' '))) overall.push('Authentication / authorization is not represented.');
  if (shapes.length && !/monitor|metric|log|trace|alert/i.test(shapes.map((s) => s.text).join(' '))) overall.push('Add observability: metrics, logs, tracing and alerts.');
  if (conns.some((c) => !String(c.text ?? '').trim())) overall.push('Some connectors are unlabeled — label protocols / data flowing on each edge.');
  return { comments: comments.slice(0, 12), overall: overall.join(' ') || 'The design covers the main concerns. Consider failure modes and capacity estimates next.' };
}
