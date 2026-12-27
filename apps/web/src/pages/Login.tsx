import { useEffect, useState, type FormEvent } from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../auth';

const DEMO_ROLES = ['owner', 'editor', 'commenter', 'viewer'] as const;

export function LoginPage() {
  const { user, login, register } = useAuth();
  const [params] = useSearchParams();
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [demo, setDemo] = useState(false);
  useEffect(() => {
    fetch('/api/health').then((r) => r.json()).then((h) => setDemo(!!h.demo)).catch(() => {});
  }, []);
  if (user) return <Navigate to={params.get('next') || '/'} replace />;

  const run = async (fn: () => Promise<unknown>) => {
    setError('');
    setBusy(true);
    try {
      await fn();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    run(() => (mode === 'login' ? login(email, password) : register(name, email, password)));
  };

  return (
    <div className="auth-page">
      <div className="auth-art" aria-hidden>
        <div className="auth-note n1">What slowed us down?</div>
        <div className="auth-note n2">Deploys take 40 min</div>
        <div className="auth-note n3">Pair on the flaky tests</div>
        <div className="auth-cursor c1"><span>Priya</span></div>
        <div className="auth-cursor c2"><span>Jonas</span></div>
      </div>
      <form className="auth-card" onSubmit={submit}>
        <h1 className="brand-lg">Mirro</h1>
        <p className="muted">A shared whiteboard for retros, brainstorms and system design, with an AI facilitator.</p>
        <div className="seg">
          <button type="button" className={mode === 'login' ? 'on' : ''} onClick={() => setMode('login')}>Log in</button>
          <button type="button" className={mode === 'register' ? 'on' : ''} onClick={() => setMode('register')}>Create account</button>
        </div>
        {mode === 'register' && (
          <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required autoComplete="name" /></label>
        )}
        <label>Email<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" /></label>
        <label>Password<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={6} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} /></label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="btn primary block" disabled={busy}>{mode === 'login' ? 'Log in' : 'Create account'}</button>
        {demo && mode === 'login' && (
          <div className="demo-logins">
            <p className="muted">Or try the demo board as:</p>
            <div>
              {DEMO_ROLES.map((role) => (
                <button key={role} type="button" className="btn small" disabled={busy}
                  onClick={() => run(() => login(`${role}@mirro.demo`, 'mirro-demo'))}>
                  {role[0].toUpperCase() + role.slice(1)}
                </button>
              ))}
            </div>
          </div>
        )}
      </form>
    </div>
  );
}
