/**
 * Token handling: a `?token=` in the URL (eval links, one browser per role)
 * is kept in sessionStorage so each tab can act as a different user; a normal
 * login is kept in localStorage.
 */
const LS = 'mirro.token';
const SS = 'mirro.tabToken';

export function captureUrlToken() {
  const url = new URL(location.href);
  const t = url.searchParams.get('token');
  if (t) {
    sessionStorage.setItem(SS, t);
    url.searchParams.delete('token');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
}

export const getToken = () => sessionStorage.getItem(SS) ?? localStorage.getItem(LS);
export function setToken(t: string | null) {
  sessionStorage.removeItem(SS);
  if (t) localStorage.setItem(LS, t);
  else localStorage.removeItem(LS);
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const token = getToken();
  const res = await fetch('/api' + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {}
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`);
  return data as T;
}

export const wsUrl = () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/sync`;
