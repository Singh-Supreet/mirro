import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { TEMPLATES } from '@mirro/shared';
import { api } from '../api';
import { useAuth } from '../auth';
import { Notifications } from '../board/Notifications';

interface Workspace { id: string; name: string; role: string }
interface Board { id: string; name: string; workspace_id: string; workspace_name: string; role: string; updated_at: string }

export function DashboardPage() {
  const { user, logout } = useAuth();
  const nav = useNavigate();
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [boards, setBoards] = useState<Board[]>([]);
  const [ws, setWs] = useState('');
  const [name, setName] = useState('');
  const [template, setTemplate] = useState('');
  const [newWs, setNewWs] = useState('');
  const [error, setError] = useState('');

  const load = async () => {
    const [w, b] = await Promise.all([api('GET', '/workspaces'), api('GET', '/boards')]);
    setWorkspaces(w.workspaces);
    setBoards(b.boards);
    setWs((cur) => cur || w.workspaces[0]?.id || '');
  };
  useEffect(() => { load().catch((e) => setError(e.message)); }, []);

  const createBoard = async () => {
    try {
      const r = await api('POST', `/workspaces/${ws}/boards`, { name: name || 'Untitled board', template: template || undefined });
      nav(`/board/${r.id}`);
    } catch (e: any) {
      setError(e.message);
    }
  };
  const createWs = async () => {
    if (!newWs.trim()) return;
    const r = await api('POST', '/workspaces', { name: newWs });
    setNewWs('');
    await load();
    setWs(r.id);
  };

  const byWs = workspaces.map((w) => ({ w, boards: boards.filter((b) => b.workspace_id === w.id) }));
  const shared = boards.filter((b) => !workspaces.some((w) => w.id === b.workspace_id));

  return (
    <div className="dash">
      <header className="dash-top">
        <span className="brand">Mirro</span>
        <div className="row gap">
          <Notifications />
          <span className="avatar" style={{ background: user!.color }} title={user!.email}>{user!.name[0]}</span>
          <button className="btn ghost" onClick={logout}>Log out</button>
        </div>
      </header>
      <main className="dash-main">
        <section className="new-board">
          <h2>New board</h2>
          <div className="row gap wrap">
            <input placeholder="Board name" value={name} onChange={(e) => setName(e.target.value)} aria-label="Board name" />
            <select value={ws} onChange={(e) => setWs(e.target.value)} aria-label="Workspace">
              {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
            </select>
            <select value={template} onChange={(e) => setTemplate(e.target.value)} aria-label="Template">
              <option value="">Blank</option>
              {TEMPLATES.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            <button className="btn primary" onClick={createBoard} disabled={!ws}>Create board</button>
          </div>
          {error && <p className="error">{error}</p>}
        </section>

        {byWs.map(({ w, boards }) => (
          <section key={w.id} className="ws-section">
            <h3>{w.name} <span className="role-chip">{w.role}</span></h3>
            {boards.length === 0 ? <p className="muted">No boards yet. Create one above.</p> : (
              <ul className="board-grid">
                {boards.map((b) => <BoardCard key={b.id} b={b} />)}
              </ul>
            )}
          </section>
        ))}
        {shared.length > 0 && (
          <section className="ws-section">
            <h3>Shared with you</h3>
            <ul className="board-grid">{shared.map((b) => <BoardCard key={b.id} b={b} />)}</ul>
          </section>
        )}
        <section className="ws-section">
          <h3>Add a workspace</h3>
          <div className="row gap">
            <input placeholder="Workspace name" value={newWs} onChange={(e) => setNewWs(e.target.value)} aria-label="Workspace name" />
            <button className="btn" onClick={createWs}>Add workspace</button>
          </div>
        </section>
      </main>
    </div>
  );
}

function BoardCard({ b }: { b: Board }) {
  return (
    <li>
      <Link to={`/board/${b.id}`} className="board-card">
        <span className="board-thumb" aria-hidden><i /><i /><i /></span>
        <strong>{b.name}</strong>
        <span className="muted small">{b.role} · edited {new Date(b.updated_at).toLocaleDateString()}</span>
      </Link>
    </li>
  );
}
