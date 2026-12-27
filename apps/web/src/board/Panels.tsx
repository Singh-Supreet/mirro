import { useEffect, useMemo, useRef, useState } from 'react';
import type { BoardObject, Role } from '@mirro/shared';
import { api } from '../api';

export interface Member { id: string; name: string; email: string; role: Role; color: string }
export interface Comment { id: string; object_id: string | null; parent_id: string | null; author_id: string; author_name: string; body: string; resolved: boolean; created_at: string }
export interface Job { id: string; kind: string; status: string; progress: number; message: string | null; user_name?: string; user_id: string; undoable: boolean; redoable: boolean; undone: boolean; created_at: string; result: any }

const ago = (iso: string) => {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
};
const snippet = (o?: BoardObject) => (o ? String(o.text || o.type).replace(/\s+/g, ' ').slice(0, 48) : 'Deleted object');

/** Body text with @mentions highlighted. */
function Body({ text, members }: { text: string; members: Member[] }) {
  const names = [...new Set(members.flatMap((m) => [m.name, m.name.split(/\s+/)[0], m.email.split('@')[0]]))].filter(Boolean).sort((a, b) => b.length - a.length);
  if (!names.length) return <>{text}</>;
  const re = new RegExp(`(@(?:${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}))`, 'gi');
  // split() with a capturing group puts the matches at odd indexes
  return <>{text.split(re).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : <span key={i}>{part}</span>))}</>;
}

function Composer({ members, onSend, placeholder, autoFocus }: { members: Member[]; onSend: (body: string) => Promise<void>; placeholder: string; autoFocus?: boolean }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const m = text.match(/@([\w-]*)$/);
  const suggestions = m ? members.filter((x) => x.name.toLowerCase().startsWith(m[1].toLowerCase()) || x.email.toLowerCase().startsWith(m[1].toLowerCase())).slice(0, 5) : [];
  const pick = (name: string) => {
    setText(text.replace(/@([\w-]*)$/, `@${name} `));
    ref.current?.focus();
  };
  const send = async () => {
    if (!text.trim()) return;
    setBusy(true);
    try {
      await onSend(text.trim());
      setText('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="composer">
      <textarea
        ref={ref}
        autoFocus={autoFocus}
        value={text}
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            if (suggestions.length) pick(suggestions[0].name);
            else void send();
          }
        }}
      />
      {suggestions.length > 0 && (
        <ul className="mention-list">
          {suggestions.map((s) => (
            <li key={s.id}><button onMouseDown={(e) => { e.preventDefault(); pick(s.name); }}><span className="avatar xs" style={{ background: s.color }}>{s.name[0]}</span>{s.name}</button></li>
          ))}
        </ul>
      )}
      <div className="row between">
        <span className="muted small">Type @ to mention someone</span>
        <button className="btn primary small" disabled={busy || !text.trim()} onClick={send}>Send</button>
      </div>
    </div>
  );
}

export function CommentsPanel(props: {
  boardId: string; comments: Comment[]; members: Member[]; objects: Map<string, BoardObject>;
  focus: string | null; setFocus: (id: string | null) => void; canComment: boolean; onSelectObject: (id: string) => void; reload: () => void;
}) {
  const [showResolved, setShowResolved] = useState(false);
  const roots = props.comments.filter((c) => !c.parent_id);
  const replies = (id: string) => props.comments.filter((c) => c.parent_id === id);
  const shownRoots = roots.filter((r) => (props.focus ? (props.focus === 'board' ? !r.object_id : r.object_id === props.focus) : showResolved || !r.resolved));

  const post = async (body: string, extra: Record<string, unknown>) => {
    await api('POST', `/boards/${props.boardId}/comments`, { body, ...extra });
    props.reload();
  };
  const resolve = async (c: Comment) => {
    await api('PATCH', `/boards/${props.boardId}/comments/${c.id}`, { resolved: !c.resolved });
    props.reload();
  };

  return (
    <div className="panel-body">
      {props.focus ? (
        <div className="row between">
          <button className="link" onClick={() => props.setFocus(null)}>All comments</button>
          <span className="muted small">{props.focus === 'board' ? 'Board' : snippet(props.objects.get(props.focus))}</span>
        </div>
      ) : (
        <div className="row between">
          <span className="muted small">{roots.filter((r) => !r.resolved).length} open threads</span>
          <label className="small row gap-s"><input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} /> Show resolved</label>
        </div>
      )}
      {props.canComment && props.focus && (
        <Composer autoFocus members={props.members} placeholder={props.focus === 'board' ? 'Comment on the board' : 'Comment on this object'} onSend={(b) => post(b, { object_id: props.focus === 'board' ? null : props.focus })} />
      )}
      {props.canComment && !props.focus && <button className="btn small" onClick={() => props.setFocus('board')}>Comment on the board</button>}
      {shownRoots.length === 0 && <p className="muted small">No comments yet. Select an object and choose Comment to start a thread.</p>}
      <ul className="threads">
        {[...shownRoots].reverse().map((r) => (
          <li key={r.id} className={`thread ${r.resolved ? 'resolved' : ''}`}>
            {!props.focus && (
              <button className="thread-target" onClick={() => (r.object_id ? (props.onSelectObject(r.object_id), props.setFocus(r.object_id)) : props.setFocus('board'))}>
                {r.object_id ? `On “${snippet(props.objects.get(r.object_id))}”` : 'On the board'}
              </button>
            )}
            {[r, ...replies(r.id)].map((c) => (
              <div key={c.id} className="comment">
                <div className="row between">
                  <strong className={c.author_id === 'mirro-ai' ? 'ai-author' : ''}>{c.author_name}</strong>
                  <span className="muted small">{ago(c.created_at)}</span>
                </div>
                <p><Body text={c.body} members={props.members} /></p>
              </div>
            ))}
            {props.canComment && (
              <div className="row gap">
                <ReplyBox members={props.members} onSend={(b) => post(b, { parent_id: r.id })} />
                <button className="link small" onClick={() => resolve(r)}>{r.resolved ? 'Reopen' : 'Resolve'}</button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ReplyBox({ members, onSend }: { members: Member[]; onSend: (b: string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  if (!open) return <button className="link small" onClick={() => setOpen(true)}>Reply</button>;
  return <div className="grow"><Composer autoFocus members={members} placeholder="Reply" onSend={async (b) => { await onSend(b); setOpen(false); }} /></div>;
}

// ---------------------------------------------------------------------------

const KIND_LABEL: Record<string, string> = { cluster: 'Cluster notes', diagram: 'Text to diagram', summary: 'Board summary', critique: 'Design critique' };

export function AiPanel(props: {
  boardId: string; jobs: Job[]; canEdit: boolean; canComment: boolean; selection: string[]; objects: Map<string, BoardObject>;
  run: (kind: string, body: Record<string, unknown>) => Promise<void>; undo: (id: string) => void; redo: (id: string) => void;
  voice: { supported: boolean; active: boolean; interim: string; toggle: () => void };
}) {
  const [prompt, setPrompt] = useState('Draw the architecture of a URL shortener');
  const [status, setStatus] = useState<{ llm: boolean; model: string | null } | null>(null);
  const [busy, setBusy] = useState('');
  useEffect(() => { api('GET', '/ai/status').then(setStatus).catch(() => {}); }, []);
  const stickies = useMemo(() => [...props.objects.values()].filter((o) => o.type === 'sticky'), [props.objects]);
  const selectedStickies = props.selection.filter((id) => props.objects.get(id)?.type === 'sticky');
  const go = async (kind: string, body: Record<string, unknown>) => {
    setBusy(kind);
    try {
      await props.run(kind, body);
    } finally {
      setBusy('');
    }
  };
  return (
    <div className="panel-body">
      <p className="muted small">
        {status ? (status.llm ? `Using ${status.model}.` : 'No AI model is configured, so built-in heuristics are used.') : ''} Every result is a normal board edit: everyone sees it, and any editor can undo it.
      </p>
      <div className="ai-action">
        <h4>Cluster sticky notes</h4>
        <p className="muted small">{selectedStickies.length >= 2 ? `${selectedStickies.length} selected notes will be grouped into labelled themes.` : `Select notes to cluster, or cluster all ${stickies.length} notes on the board.`}</p>
        <button className="btn" disabled={!props.canEdit || busy === 'cluster' || (selectedStickies.length < 2 && stickies.length < 2)} onClick={() => go('cluster', { ids: selectedStickies.length >= 2 ? selectedStickies : [] })}>
          {selectedStickies.length >= 2 ? `Cluster ${selectedStickies.length} notes` : 'Cluster all notes'}
        </button>
      </div>
      <div className="ai-action">
        <h4>Text to diagram</h4>
        <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} aria-label="Diagram description" rows={3} />
        <button className="btn" disabled={!props.canEdit || busy === 'diagram' || !prompt.trim()} onClick={() => go('diagram', { prompt })}>Draw diagram</button>
      </div>
      <div className="ai-action">
        <h4>Summarise the board</h4>
        <p className="muted small">Adds a recap with action items next to your content.</p>
        <button className="btn" disabled={!props.canEdit || busy === 'summary'} onClick={() => go('summary', {})}>Summarise</button>
      </div>
      <div className="ai-action">
        <h4>Critique my system design</h4>
        <p className="muted small">Leaves review comments on the shapes{props.selection.length ? ' you selected' : ''}.</p>
        <button className="btn" disabled={!props.canComment || busy === 'critique'} onClick={() => go('critique', { ids: props.selection })}>Review design</button>
      </div>
      <div className="ai-action">
        <h4>Voice to sticky notes</h4>
        <p className="muted small">{props.voice.supported ? 'Speak, and each phrase becomes a sticky. Say "next" to start a new note.' : 'Voice input needs Chrome, Edge or Safari.'}</p>
        <button className={`btn ${props.voice.active ? 'recording' : ''}`} disabled={!props.canEdit || !props.voice.supported} onClick={props.voice.toggle}>
          {props.voice.active ? 'Stop listening' : 'Start listening'}
        </button>
        {props.voice.active && props.voice.interim && <p className="interim">{props.voice.interim}</p>}
      </div>

      <h4 className="jobs-h">Recent AI runs</h4>
      {props.jobs.length === 0 && <p className="muted small">Nothing yet.</p>}
      <ul className="jobs">
        {props.jobs.map((j) => (
          <li key={j.id} className={`job ${j.status} ${j.undone ? 'undone' : ''}`}>
            <div className="row between">
              <strong>{KIND_LABEL[j.kind] ?? j.kind}</strong>
              <span className="muted small">{j.user_name ? `${j.user_name} · ` : ''}{ago(j.created_at)}</span>
            </div>
            {(j.status === 'queued' || j.status === 'running') && (
              <div className="progress" role="progressbar" aria-valuenow={j.progress} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${Math.max(4, j.progress)}%` }} /></div>
            )}
            <p className="small">{j.undone ? 'Undone. ' : ''}{j.message}</p>
            {props.canEdit && j.status === 'done' && (
              <div className="row gap">
                {j.undoable && <button className="btn small" onClick={() => props.undo(j.id)}>Undo for everyone</button>}
                {j.redoable && <button className="btn small" onClick={() => props.redo(j.id)}>Redo</button>}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------

export function HistoryPanel({ boardId, canEdit, refreshKey }: { boardId: string; canEdit: boolean; refreshKey: number }) {
  const [versions, setVersions] = useState<any[]>([]);
  const [storage, setStorage] = useState<any>(null);
  const [label, setLabel] = useState('');
  const [msg, setMsg] = useState('');
  const load = () => {
    api('GET', `/boards/${boardId}/versions`).then((r) => setVersions(r.versions)).catch(() => {});
    api('GET', `/boards/${boardId}/storage`).then(setStorage).catch(() => {});
  };
  useEffect(load, [boardId, refreshKey]);
  const save = async () => {
    await api('POST', `/boards/${boardId}/versions`, { label });
    setLabel('');
    load();
  };
  const restore = async (v: any) => {
    if (!confirm(`Restore "${v.label}"? The current board is saved as a version first, so you can undo this.`)) return;
    const r = await api('POST', `/boards/${boardId}/versions/${v.id}/restore`);
    setMsg(`Restored. ${r.changed} objects changed.`);
    load();
  };
  return (
    <div className="panel-body">
      {canEdit && (
        <div className="row gap">
          <input placeholder="Version name" value={label} onChange={(e) => setLabel(e.target.value)} aria-label="Version name" />
          <button className="btn" onClick={save}>Save version</button>
        </div>
      )}
      {msg && <p className="ok small">{msg}</p>}
      <ul className="versions">
        {versions.map((v) => (
          <li key={v.id}>
            <div>
              <strong>{v.label}</strong>
              <span className="muted small">{new Date(v.created_at).toLocaleString()} · {v.object_count} objects{v.created_by_name ? ` · ${v.created_by_name}` : ''}</span>
            </div>
            {canEdit && <button className="btn small" onClick={() => restore(v)}>Restore</button>}
          </li>
        ))}
        {versions.length === 0 && <p className="muted small">Versions are saved automatically while you edit. You can also save one now.</p>}
      </ul>
      {storage && (
        <details className="storage">
          <summary>Storage</summary>
          <p className="small">Snapshot: {storage.snapshot ? `${(storage.snapshot.bytes / 1024).toFixed(1)} KB, covers updates up to #${storage.snapshot.upto_id}` : 'none yet'}</p>
          <p className="small">Updates since snapshot: {storage.pending_updates.n} ({(storage.pending_updates.bytes / 1024).toFixed(1)} KB)</p>
          <p className="small">Server instance: {storage.instance}</p>
          {canEdit && <button className="btn small" onClick={() => api('POST', `/boards/${boardId}/compact`).then(load)}>Compact now</button>}
        </details>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

export function SharePanel({ boardId, role, members, reloadMembers }: { boardId: string; role: Role; members: Member[]; reloadMembers: () => void }) {
  const [shares, setShares] = useState<any[]>([]);
  const [email, setEmail] = useState('');
  const [memberRole, setMemberRole] = useState<Role>('editor');
  const [linkRole, setLinkRole] = useState<Role>('editor');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const owner = role === 'owner';
  const load = () => { if (owner) api('GET', `/boards/${boardId}/shares`).then((r) => setShares(r.shares)).catch(() => {}); };
  useEffect(() => { load(); }, [boardId, owner]);
  const add = async () => {
    setError('');
    try {
      await api('POST', `/boards/${boardId}/members`, { email, role: memberRole });
      setEmail('');
      reloadMembers();
    } catch (e: any) {
      setError(e.message);
    }
  };
  const createLink = async () => {
    await api('POST', `/boards/${boardId}/shares`, { role: linkRole });
    load();
  };
  const copy = (token: string) => {
    navigator.clipboard?.writeText(`${location.origin}/join/${token}`);
    setCopied(token);
    setTimeout(() => setCopied(''), 1500);
  };
  return (
    <div className="panel-body">
      <h4>People</h4>
      <ul className="members">
        {members.map((m) => (
          <li key={m.id}>
            <span className="avatar sm" style={{ background: m.color }}>{m.name[0]}</span>
            <span className="grow">{m.name}<span className="muted small"> {m.email}</span></span>
            <span className="role-chip">{m.role}</span>
          </li>
        ))}
      </ul>
      {owner ? (
        <>
          <h4>Add a person</h4>
          <div className="row gap wrap">
            <input type="email" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} aria-label="Email" />
            <select value={memberRole} onChange={(e) => setMemberRole(e.target.value as Role)} aria-label="Role">
              <option value="editor">Editor</option><option value="commenter">Commenter</option><option value="viewer">Viewer</option><option value="owner">Owner</option>
            </select>
            <button className="btn" onClick={add} disabled={!email}>Add</button>
          </div>
          {error && <p className="error small">{error}</p>}
          <h4>Share links</h4>
          <div className="row gap">
            <select value={linkRole} onChange={(e) => setLinkRole(e.target.value as Role)} aria-label="Link role">
              <option value="editor">Can edit</option><option value="commenter">Can comment</option><option value="viewer">Can view</option>
            </select>
            <button className="btn" onClick={createLink}>Create link</button>
          </div>
          <ul className="shares">
            {shares.map((s) => (
              <li key={s.token}>
                <span className="role-chip">{s.role}</span>
                <code className="grow">/join/{s.token.slice(0, 8)}…</code>
                <button className="btn small" onClick={() => copy(s.token)}>{copied === s.token ? 'Copied' : 'Copy link'}</button>
                <button className="link small danger" onClick={() => api('DELETE', `/boards/${boardId}/shares/${s.token}`).then(load)}>Revoke</button>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="muted small">Only the board owner can invite people or create share links.</p>
      )}
    </div>
  );
}
