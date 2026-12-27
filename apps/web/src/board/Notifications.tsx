import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';

interface Notif {
  id: string;
  board_id: string;
  kind: string;
  read: boolean;
  created_at: string;
  payload: { author: string; excerpt: string; board_name: string; object_id: string | null };
}

export function Notifications() {
  const [list, setList] = useState<Notif[]>([]);
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  const nav = useNavigate();
  const ref = useRef<HTMLDivElement>(null);

  const load = () => api('GET', '/notifications').then((r) => { setList(r.notifications); setUnread(r.unread); }).catch(() => {});
  useEffect(() => {
    load();
    const t = setInterval(load, 8000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  const openNotif = async (n: Notif) => {
    await api('POST', '/notifications/read', { ids: [n.id] }).catch(() => {});
    setOpen(false);
    load();
    nav(`/board/${n.board_id}${n.payload.object_id ? `?comment=${n.payload.object_id}` : '?comment=board'}`);
  };

  return (
    <div className="notif" ref={ref}>
      <button className="btn icon" aria-label={`Notifications, ${unread} unread`} onClick={() => setOpen((o) => !o)}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" /></svg>
        {unread > 0 && <span className="dot">{unread}</span>}
      </button>
      {open && (
        <div className="notif-pop">
          <div className="row between">
            <strong>Notifications</strong>
            {unread > 0 && <button className="link" onClick={() => api('POST', '/notifications/read', {}).then(load)}>Mark all read</button>}
          </div>
          {list.length === 0 && <p className="muted small">You'll see mentions and replies here.</p>}
          <ul>
            {list.map((n) => (
              <li key={n.id} className={n.read ? '' : 'unread'}>
                <button onClick={() => openNotif(n)}>
                  <span><strong>{n.payload.author}</strong> {n.kind === 'mention' ? 'mentioned you' : 'replied'} in {n.payload.board_name}</span>
                  <span className="muted small">{n.payload.excerpt}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
