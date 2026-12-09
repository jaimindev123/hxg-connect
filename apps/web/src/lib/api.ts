// One request function for both realms. A client sign-in made with "Keep me
// signed in" lives in localStorage and survives closing the browser; the
// server renews it while it's used and ends it when the password changes.
// Everything else (the console, a shared computer) lives in sessionStorage
// and is gone when the tab closes. All of it behind a strict CSP.

export type Realm = 'tenant' | 'platform' | 'partner';
// Set at startup from /api/public/config. null = no domain yet.
let BASE_DOMAIN: string | null = null;
export const setBaseDomain = (d: string | null) => { BASE_DOMAIN = d; };
export const baseDomain = () => BASE_DOMAIN;

const K = { tenant: 'hxg.t', platform: 'hxg.p', partner: 'hxg.cp', workspace: 'hxg.ws' } as const;

export class ApiError extends Error {
  constructor(public status: number, public code: string | undefined, message: string,
              public issues: { path: string; message: string }[] = []) {
    super(message);
  }
  /** Field-level message for forms: err.field('email') */
  field(path: string) { return this.issues.find(i => i.path === path)?.message; }
}

const kept = (realm: Realm) => { try { return localStorage.getItem(K[realm]); } catch { return null; } };
export const session = {
  token: (realm: Realm) => sessionStorage.getItem(K[realm]) ?? (realm === 'platform' ? null : kept(realm)),
  /** remember: keep it after the browser closes (client app only, never the console). */
  set(realm: Realm, token: string, remember = false) {
    if (remember && realm !== 'platform') { try { localStorage.setItem(K[realm], token); sessionStorage.removeItem(K[realm]); return; } catch { /* storage blocked: fall through */ } }
    sessionStorage.setItem(K[realm], token);
    try { localStorage.removeItem(K[realm]); } catch { /* fine */ }
  },
  /** Swap in a renewed token wherever the current one is kept. */
  renew(realm: Realm, token: string) {
    if (sessionStorage.getItem(K[realm])) sessionStorage.setItem(K[realm], token);
    else if (kept(realm)) { try { localStorage.setItem(K[realm], token); } catch { /* fine */ } }
  },
  clear(realm: Realm) { sessionStorage.removeItem(K[realm]); try { localStorage.removeItem(K[realm]); } catch { /* fine */ } },
  /** Production: the subdomain (sunrise.hxgconnect.com). Dev: chosen at login. */
  workspace(): string | null {
    const host = location.hostname;
    if (BASE_DOMAIN && host.endsWith(`.${BASE_DOMAIN}`)) return host.slice(0, -(BASE_DOMAIN.length + 1));
    return sessionStorage.getItem(K.workspace) ?? (() => { try { return localStorage.getItem(K.workspace); } catch { return null; } })();
  },
  setWorkspace(ws: string) {
    const v = ws.trim().toLowerCase();
    sessionStorage.setItem(K.workspace, v);
    try { localStorage.setItem(K.workspace, v); } catch { /* fine */ }   // remembered for the sign-in box; not a credential
  },
  onSubdomain: () => !!BASE_DOMAIN && location.hostname.endsWith(`.${BASE_DOMAIN}`),
  workspaceUrl: (ws: string) => (BASE_DOMAIN ? `https://${ws}.${BASE_DOMAIN}` : location.origin),
};

/** Support handoff: the console opens the client app with #imp=<token>&ws=<sub>.
 *  We store it and strip it from the URL so it never sits in history. */
export function absorbHandoff() {
  if (!location.hash.startsWith('#imp=')) return;
  const p = new URLSearchParams(location.hash.slice(1));
  const t = p.get('imp'), ws = p.get('ws');
  if (t) session.set('tenant', t);
  if (ws) session.setWorkspace(ws);
  history.replaceState(null, '', location.pathname);
}

const listeners = new Set<(realm: Realm) => void>();
export const onSignedOut = (fn: (realm: Realm) => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

export async function api<T = any>(realm: Realm, method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  const token = session.token(realm);
  if (token) headers.authorization = `Bearer ${token}`;
  if (realm !== 'platform') {
    const ws = session.workspace();
    if (ws) headers['x-tenant'] = ws;   // always: proxies like Vercel change the Host the API sees
  }
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }

  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method, headers, body: payload });
  } catch {
    throw new ApiError(0, 'network', 'Can\'t reach the server. Check your connection and try again.');
  }
  const renewed = res.headers.get('x-renewed-token');
  if (renewed && token && session.token(realm) === token) session.renew(realm, renewed);
  const text = await res.text();
  const data = text ? safeJson(text) : null;
  if (res.ok) return data as T;

  if (res.status === 401 && token) {
    session.clear(realm);
    listeners.forEach(fn => fn(realm));
  }
  throw new ApiError(res.status, data?.code, data?.message ?? `Request failed (${res.status})`, data?.issues ?? []);
}

function safeJson(t: string) { try { return JSON.parse(t); } catch { return { message: t }; } }

export const tenantApi = {
  get: <T = any>(p: string) => api<T>('tenant', 'GET', p),
  post: <T = any>(p: string, b?: unknown) => api<T>('tenant', 'POST', p, b ?? {}),
  patch: <T = any>(p: string, b: unknown) => api<T>('tenant', 'PATCH', p, b),
  put: <T = any>(p: string, b: unknown) => api<T>('tenant', 'PUT', p, b),
  del: <T = any>(p: string) => api<T>('tenant', 'DELETE', p),
};
export const partnerApi = {
  get: <T = any>(p: string) => api<T>('partner', 'GET', p),
  post: <T = any>(p: string, b?: unknown) => api<T>('partner', 'POST', p, b ?? {}),
};
export const platformApi = {
  get: <T = any>(p: string) => api<T>('platform', 'GET', p),
  post: <T = any>(p: string, b?: unknown) => api<T>('platform', 'POST', p, b ?? {}),
  patch: <T = any>(p: string, b: unknown) => api<T>('platform', 'PATCH', p, b),
};
