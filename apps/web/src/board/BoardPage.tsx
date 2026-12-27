import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import type Konva from 'konva';
import { bounds, buildTemplate, canComment as canCommentRole, canEdit as canEditRole, newId, STICKY_COLORS, TEMPLATES, type BoardEvent, type Role, type TemplateName } from '@mirro/shared';
import { api, ApiError } from '../api';
import { useAuth } from '../auth';
import { startAiJob, useBoard } from './useBoard';
import { Canvas, type Tool } from './Canvas';
import { fitTo, toWorld, type Viewport } from './geometry';
import { AiPanel, CommentsPanel, HistoryPanel, SharePanel, type Comment, type Job, type Member } from './Panels';
import { Notifications } from './Notifications';
import { exportBoard } from './exporters';
import { startVoice, voiceSupported } from './voice';

type PanelName = 'comments' | 'ai' | 'history' | 'share' | null;

export function BoardPage() {
  const { boardId } = useParams() as { boardId: string };
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const [meta, setMeta] = useState<{ name: string; role: Role } | null>(null);
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    setMeta(null);
    api('GET', `/boards/${boardId}`)
      .then((r) => setMeta({ name: r.board.name, role: r.role }))
      .catch((e) => setLoadError(e instanceof ApiError && e.status === 404 ? "This board doesn't exist, or you don't have access to it." : e.message));
  }, [boardId]);

  if (loadError) return <div className="splash"><p>{loadError}</p><Link to="/" className="btn">Go to your boards</Link></div>;
  if (!meta || !user) return <div className="splash">Opening board…</div>;
  return <Board boardId={boardId} name={meta.name} role={meta.role} params={params} setParams={setParams} onRename={(name) => setMeta({ ...meta, name })} />;
}

function Board({ boardId, name, role, params, setParams, onRename }: {
  boardId: string; name: string; role: Role; params: URLSearchParams; setParams: (p: URLSearchParams) => void; onRename: (n: string) => void;
}) {
  const { user } = useAuth();
  const editable = canEditRole(role);
  const canComment = canCommentRole(role);
  const [tool, setTool] = useState<Tool>('select');
  const [selection, setSelection] = useState<string[]>([]);
  const [vp, setVp] = useState<Viewport>({ x: window.innerWidth / 2 - 300, y: window.innerHeight / 2 - 200, scale: 1 });
  const [panel, setPanel] = useState<PanelName>(params.get('comment') ? 'comments' : null);
  const [focus, setFocus] = useState<string | null>(params.get('comment'));
  const [comments, setComments] = useState<Comment[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [versionsKey, setVersionsKey] = useState(0);
  const [toasts, setToasts] = useState<{ id: string; text: string; action?: { label: string; run: () => void } }[]>([]);
  const [stickyColor, setStickyColor] = useState(STICKY_COLORS[0]);
  const [menu, setMenu] = useState<'export' | 'templates' | null>(null);
  const stageRef = useRef<Konva.Stage | null>(null);
  const myJobs = useRef(new Set<string>());
  /** This user's finished AI runs, newest last, for Ctrl+Z ordering against local edits. */
  const aiHistory = useRef<{ id: string; t: number }[]>([]);
  const aiRedo = useRef<{ id: string; t: number }[]>([]);
  const lastUndoWasAi = useRef(false);

  const toast = useCallback((text: string, action?: { label: string; run: () => void }) => {
    const id = newId();
    setToasts((t) => [...t.slice(-3), { id, text, action }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), action ? 8000 : 4000);
  }, []);

  const loadComments = useCallback(() => api('GET', `/boards/${boardId}/comments`).then((r) => setComments(r.comments)).catch(() => {}), [boardId]);
  const loadMembers = useCallback(() => api('GET', `/boards/${boardId}/members`).then((r) => setMembers(r.members)).catch(() => {}), [boardId]);
  const loadJobs = useCallback(() => api('GET', `/boards/${boardId}/ai/jobs`).then((r) => setJobs(r.jobs)).catch(() => {}), [boardId]);
  useEffect(() => { loadComments(); loadMembers(); loadJobs(); }, [loadComments, loadMembers, loadJobs]);

  const undoAi = useCallback(async (id: string) => {
    try {
      await api('POST', `/ai/jobs/${id}/undo`);
      loadJobs();
    } catch (e: any) {
      toast(e.message);
    }
  }, [loadJobs, toast]);
  const redoAi = useCallback(async (id: string) => {
    try {
      await api('POST', `/ai/jobs/${id}/redo`);
      loadJobs();
    } catch (e: any) {
      toast(e.message);
    }
  }, [loadJobs, toast]);

  const onEvent = useCallback((e: BoardEvent) => {
    if (e.kind === 'comments') loadComments();
    else if (e.kind === 'versions') setVersionsKey((k) => k + 1);
    else if (e.kind === 'restored') toast(`${e.by} restored an earlier version`);
    else if (e.kind === 'job') {
      setJobs((list) => list.map((j) => (j.id === e.jobId ? { ...j, status: e.status === 'undone' ? 'done' : e.status, progress: e.progress, message: e.message ?? j.message } : j)));
      if (e.status !== 'running') loadJobs();
      if (e.status === 'done' && myJobs.current.has(e.jobId) && !aiHistory.current.some((x) => x.id === e.jobId)) {
        aiHistory.current.push({ id: e.jobId, t: Date.now() });
        aiRedo.current = [];
        toast(e.message ?? 'AI result added', { label: 'Undo', run: () => undoAi(e.jobId) });
      }
      if (e.status === 'failed' && myJobs.current.has(e.jobId)) toast(e.message ?? 'The AI run failed');
    }
  }, [loadComments, loadJobs, toast, undoAi]);

  const board = useBoard(boardId, user!, role, onEvent);

  // Ctrl+Z: undo whichever is newer, my last canvas edit or my last AI run.
  const onUndo = useCallback(() => {
    const ai = aiHistory.current[aiHistory.current.length - 1];
    if (ai && ai.t > board.lastLocalEditAt()) {
      aiHistory.current.pop();
      aiRedo.current.push(ai);
      lastUndoWasAi.current = true;
      void undoAi(ai.id);
    } else {
      lastUndoWasAi.current = false;
      board.undo();
    }
  }, [board, undoAi]);
  const onRedo = useCallback(() => {
    const ai = aiRedo.current[aiRedo.current.length - 1];
    if (ai && (lastUndoWasAi.current || !board.canRedo)) {
      aiRedo.current.pop();
      aiHistory.current.push({ id: ai.id, t: Date.now() });
      void redoAi(ai.id);
    } else board.redo();
  }, [board, redoAi]);

  // Fit the content once, when the board first syncs.
  const fitted = useRef(false);
  const objectsRef = useRef(board.objects);
  objectsRef.current = board.objects;
  const fit = useCallback(() => {
    const objs = [...objectsRef.current.values()].filter((o) => o.type !== 'connector');
    if (!objs.length) return;
    setVp(fitTo(bounds(objs), window.innerWidth - (panel ? 360 : 0), window.innerHeight - 56));
  }, [panel]);
  useEffect(() => {
    if (!fitted.current && board.synced) {
      fitted.current = true;
      if (board.objects.size) fit();
    }
  }, [board.synced, board.objects.size]);

  // ?comment=<objectId> from a notification: focus that object
  useEffect(() => {
    const c = params.get('comment');
    if (!c || !board.synced) return;
    setPanel('comments');
    setFocus(c);
    const o = board.objects.get(c);
    if (o) {
      setSelection([o.id]);
      setVp((v) => ({ ...v, x: window.innerWidth / 2 - 180 - (o.x + o.w / 2) * v.scale, y: window.innerHeight / 2 - (o.y + o.h / 2) * v.scale }));
    }
    params.delete('comment');
    setParams(params);
  }, [board.synced, params]);

  const viewCenter = () => toWorld(vp, (window.innerWidth - (panel ? 360 : 0)) / 2, (window.innerHeight - 56) / 2);

  const runAi = async (kind: string, body: Record<string, unknown>) => {
    try {
      const c = viewCenter();
      const id = await startAiJob(boardId, kind, { ...body, x: c.x, y: c.y });
      myJobs.current.add(id);
      await loadJobs();
    } catch (e: any) {
      toast(e.message);
    }
  };

  const insertTemplate = (t: TemplateName) => {
    const c = viewCenter();
    const objs = buildTemplate(t, 0, 0);
    const b = bounds(objs);
    board.stopCapturing();
    board.apply(objs.map((o) => ({ op: 'create', object: { ...o, x: o.x + c.x - b.w / 2, y: o.y + c.y - b.h / 2 } })));
    board.stopCapturing();
    setMenu(null);
    setTimeout(fit, 120);
  };

  // voice → stickies
  const [voiceActive, setVoiceActive] = useState(false);
  const [interim, setInterim] = useState('');
  const stopVoice = useRef<(() => void) | null>(null);
  const voiceCount = useRef(0);
  const toggleVoice = () => {
    if (voiceActive) {
      stopVoice.current?.();
      return;
    }
    setVoiceActive(true);
    stopVoice.current = startVoice(
      (text) => {
        const c = viewCenter();
        const i = voiceCount.current++;
        board.apply([{ op: 'create', object: { id: newId(), type: 'sticky', x: c.x - 90 + (i % 4) * 200 - 300, y: c.y - 90 + Math.floor(i / 4) * 200, w: 180, h: 180, text, fill: stickyColor, z: Date.now() } }]);
        board.stopCapturing();
      },
      setInterim,
      (err) => {
        setVoiceActive(false);
        setInterim('');
        if (err) toast(err);
      },
    );
  };
  useEffect(() => () => stopVoice.current?.(), []);

  const commentCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of comments) if (c.object_id && !c.resolved) m.set(c.object_id, (m.get(c.object_id) ?? 0) + 1);
    return m;
  }, [comments]);

  const openComments = useCallback((id: string | null) => {
    setPanel('comments');
    setFocus(id ?? 'board');
  }, []);

  // people on the board right now (one avatar per user)
  const present = useMemo(() => {
    const m = new Map<string, { name: string; color: string }>();
    for (const r of board.remote) m.set(r.user.id, r.user);
    m.delete(user!.id);
    return [...m.values()];
  }, [board.remote]);

  const zoomBy = (k: number) => {
    const cx = (window.innerWidth - (panel ? 360 : 0)) / 2, cy = (window.innerHeight - 56) / 2;
    setVp((v) => {
      const scale = Math.min(4, Math.max(0.04, v.scale * k));
      const f = scale / v.scale;
      return { scale, x: cx - (cx - v.x) * f, y: cy - (cy - v.y) * f };
    });
  };

  const [editingName, setEditingName] = useState(false);
  const rename = async (n: string) => {
    setEditingName(false);
    if (!n.trim() || n === name) return;
    await api('PATCH', `/boards/${boardId}`, { name: n }).then(() => onRename(n)).catch((e) => toast(e.message));
  };

  const tools: { id: Tool; label: string; key: string; icon: JSX.Element; edit?: boolean }[] = [
    { id: 'select', label: 'Select', key: 'V', icon: <path d="M5 3l13 8-6 1.5L9 19z" /> },
    { id: 'hand', label: 'Pan', key: 'H', icon: <path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V11m0-1V4.5a1.5 1.5 0 0 1 3 0V11m0-5.5a1.5 1.5 0 0 1 3 0V12m0-3.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1.5a6 6 0 0 1-5-2.7L4 14a1.6 1.6 0 0 1 2.6-1.8L8 14" /> },
    { id: 'sticky', label: 'Sticky note', key: 'N', edit: true, icon: <path d="M4 4h16v10l-6 6H4zM14 20v-6h6" /> },
    { id: 'rect', label: 'Rectangle', key: 'R', edit: true, icon: <rect x="3.5" y="6" width="17" height="12" rx="2" /> },
    { id: 'ellipse', label: 'Ellipse', key: 'O', edit: true, icon: <ellipse cx="12" cy="12" rx="9" ry="6.5" /> },
    { id: 'text', label: 'Text', key: 'T', edit: true, icon: <path d="M5 6V4h14v2M12 4v16M9 20h6" /> },
    { id: 'connector', label: 'Connector (drag from shape to shape)', key: 'C', edit: true, icon: <path d="M5 19L19 5m0 0h-7m7 0v7" /> },
    { id: 'frame', label: 'Frame', key: 'F', edit: true, icon: <path d="M7 3v18M17 3v18M3 7h18M3 17h18" /> },
  ];

  return (
    <div className={`board ${panel ? 'with-panel' : ''}`}>
      <header className="topbar">
        <div className="row gap">
          <Link to="/" className="brand" aria-label="All boards">Mirro</Link>
          {editingName ? (
            <input className="name-input" autoFocus defaultValue={name} onBlur={(e) => rename(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} aria-label="Board name" />
          ) : (
            <button className="board-name" onClick={() => editable && setEditingName(true)} title={editable ? 'Rename board' : undefined}>{name}</button>
          )}
          <span className="role-chip">{role}</span>
          <span className={`conn ${board.status}`} title={board.status === 'connected' ? 'Live' : 'Edits are kept on this device and will merge when you reconnect'}>
            {board.status === 'connected' ? 'Live' : board.status === 'connecting' ? 'Connecting…' : 'Offline, saving locally'}
          </span>
        </div>
        <div className="row gap">
          <div className="presence" aria-label={`${present.length + 1} people on this board`}>
            {present.slice(0, 6).map((u, i) => <span key={i} className="avatar sm" style={{ background: u.color }} title={u.name}>{u.name[0]}</span>)}
            {present.length > 6 && <span className="avatar sm more">+{present.length - 6}</span>}
            <span className="avatar sm me" style={{ background: user!.color }} title={`${user!.name} (you)`}>{user!.name[0]}</span>
          </div>
          {editable && (
            <>
              <button className="btn icon" onClick={onUndo} disabled={!board.canUndo && !aiHistory.current.length} title="Undo (Ctrl+Z)" aria-label="Undo">↶</button>
              <button className="btn icon" onClick={onRedo} disabled={!board.canRedo && !aiRedo.current.length} title="Redo (Ctrl+Shift+Z)" aria-label="Redo">↷</button>
            </>
          )}
          <div className="menu-wrap">
            <button className="btn" onClick={() => setMenu(menu === 'export' ? null : 'export')}>Export</button>
            {menu === 'export' && (
              <div className="menu" onMouseLeave={() => setMenu(null)}>
                {(['png', 'svg', 'pdf'] as const).map((k) => (
                  <button key={k} onClick={() => { setMenu(null); void exportBoard(k, board.objects, name, selection.length ? new Set(selection) : undefined); }}>
                    {k.toUpperCase()}{selection.length ? ' (selection)' : ''}
                  </button>
                ))}
              </div>
            )}
          </div>
          <Notifications />
          <nav className="seg" aria-label="Panels">
            {(['ai', 'comments', 'history', 'share'] as const).map((pn) => (
              <button key={pn} className={panel === pn ? 'on' : ''} onClick={() => setPanel(panel === pn ? null : pn)}>
                {pn === 'ai' ? 'AI' : pn === 'comments' ? `Comments${comments.filter((c) => !c.resolved && !c.parent_id).length ? ` ${comments.filter((c) => !c.resolved && !c.parent_id).length}` : ''}` : pn === 'history' ? 'History' : 'Share'}
              </button>
            ))}
          </nav>
        </div>
      </header>

      <div className="stage-area">
        <Canvas
          board={board} editable={editable} tool={tool} setTool={setTool} selection={selection} setSelection={setSelection}
          vp={vp} setVp={setVp} commentCounts={commentCounts} onOpenComments={openComments} onUndo={onUndo} onRedo={onRedo}
          stickyColor={stickyColor} stageRef={stageRef}
        />

        <aside className="tray" aria-label="Tools">
          {tools.filter((t) => editable || !t.edit).map((t) => (
            <button key={t.id} className={`tool ${tool === t.id ? 'on' : ''}`} onClick={() => setTool(t.id)} title={`${t.label} (${t.key})`} aria-label={t.label} aria-pressed={tool === t.id}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{t.icon}</svg>
            </button>
          ))}
          {editable && (
            <>
              <span className="tray-sep" />
              <div className="tray-colors" role="radiogroup" aria-label="Sticky colour">
                {STICKY_COLORS.slice(0, 4).map((c) => (
                  <button key={c} role="radio" aria-checked={stickyColor === c} className={`swatch ${stickyColor === c ? 'on' : ''}`} style={{ background: c }} onClick={() => { setStickyColor(c); setTool('sticky'); }} aria-label={`Sticky colour ${c}`} />
                ))}
              </div>
              <span className="tray-sep" />
              <div className="menu-wrap">
                <button className="tool" title="Templates" aria-label="Templates" onClick={() => setMenu(menu === 'templates' ? null : 'templates')}>
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden><rect x="3" y="3" width="7" height="18" rx="1.5" /><rect x="14" y="3" width="7" height="8" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></svg>
                </button>
                {menu === 'templates' && (
                  <div className="menu side" onMouseLeave={() => setMenu(null)}>
                    {TEMPLATES.map((t) => (
                      <button key={t.id} onClick={() => insertTemplate(t.id)}><strong>{t.name}</strong><span className="muted small">{t.description}</span></button>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </aside>

        <div className="zoom" aria-label="Zoom">
          <button className="btn icon" onClick={() => zoomBy(1 / 1.2)} aria-label="Zoom out">−</button>
          <button className="btn zoom-pct" onClick={() => setVp((v) => ({ ...v, scale: 1 }))} title="Reset to 100%">{Math.round(vp.scale * 100)}%</button>
          <button className="btn icon" onClick={() => zoomBy(1.2)} aria-label="Zoom in">+</button>
          <button className="btn" onClick={fit}>Fit</button>
          <span className="muted small count">{board.objects.size} objects</span>
        </div>

        {board.synced && board.objects.size === 0 && editable && (
          <div className="empty-hint">
            <p>Double-click anywhere to add a sticky note, or start from a template.</p>
            <div className="row gap">{TEMPLATES.map((t) => <button key={t.id} className="btn" onClick={() => insertTemplate(t.id)}>{t.name}</button>)}</div>
          </div>
        )}

        {panel && (
          <aside className="panel" aria-label={panel}>
            <div className="panel-head">
              <h3>{panel === 'ai' ? 'AI facilitator' : panel === 'comments' ? 'Comments' : panel === 'history' ? 'Version history' : 'Share'}</h3>
              <button className="btn icon" onClick={() => setPanel(null)} aria-label="Close panel">✕</button>
            </div>
            {panel === 'comments' && (
              <CommentsPanel boardId={boardId} comments={comments} members={members} objects={board.objects} focus={focus} setFocus={setFocus} canComment={canComment} onSelectObject={(id) => setSelection([id])} reload={loadComments} />
            )}
            {panel === 'ai' && (
              <AiPanel boardId={boardId} jobs={jobs} canEdit={editable} canComment={canComment} selection={selection} objects={board.objects} run={runAi} undo={undoAi} redo={redoAi}
                voice={{ supported: voiceSupported(), active: voiceActive, interim, toggle: toggleVoice }} />
            )}
            {panel === 'history' && <HistoryPanel boardId={boardId} canEdit={editable} refreshKey={versionsKey} />}
            {panel === 'share' && <SharePanel boardId={boardId} role={role} members={members} reloadMembers={loadMembers} />}
          </aside>
        )}

        <div className="toasts" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className="toast">
              <span>{t.text}</span>
              {t.action && <button className="link" onClick={() => { t.action!.run(); setToasts((x) => x.filter((y) => y.id !== t.id)); }}>{t.action.label}</button>}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
