import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api } from '../api';

export function JoinPage() {
  const { token } = useParams();
  const nav = useNavigate();
  const [info, setInfo] = useState<{ board_name: string; role: string } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api('GET', `/share/${token}`).then(setInfo).catch((e) => setError(e.message));
  }, [token]);
  const join = async () => {
    try {
      const r = await api('POST', `/share/${token}/join`);
      nav(`/board/${r.board_id}`, { replace: true });
    } catch (e: any) {
      setError(e.message);
    }
  };
  return (
    <div className="auth-page">
      <div className="auth-card">
        <h1 className="brand-lg">Mirro</h1>
        {error && <p className="error">{error}</p>}
        {info && (
          <>
            <p>You've been invited to <strong>{info.board_name}</strong> as <strong>{info.role}</strong>.</p>
            <button className="btn primary block" onClick={join}>Open board</button>
          </>
        )}
      </div>
    </div>
  );
}
