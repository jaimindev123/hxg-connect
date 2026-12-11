import { File, UploadType } from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';

/** The server address is part of the session because there may be no
 *  domain yet: a team can point the app at http://their-server:4000. */
export type Session = { server: string; workspace: string; token: string; name: string; role: string; userId: string };

/** Identifies one person in one workspace on one server. Offline check-ins
 *  carry this so they only ever send under the person who took them. */
export const ownerKey = (s: Pick<Session, 'server' | 'workspace' | 'userId'>) => `${s.server}|${s.workspace}|${s.userId}`;
let current: Session | null = null;
let signedOut: (() => void) | null = null;

export const session = {
  get: () => current,
  async load() {
    try { const raw = await SecureStore.getItemAsync('hxg.session'); current = raw ? JSON.parse(raw) : null; }
    catch { current = null; }
    // A session saved before we recorded who signed in can't be matched to
    // queued check-ins safely: ask for a fresh sign-in instead.
    if (current && !current.userId) { current = null; await SecureStore.deleteItemAsync('hxg.session').catch(() => undefined); }
    return current;
  },
  async save(s: Session) { current = s; await SecureStore.setItemAsync('hxg.session', JSON.stringify(s)); },
  async clear() { current = null; await SecureStore.deleteItemAsync('hxg.session'); },
  onSignedOut(fn: () => void) { signedOut = fn; },
};

export class ApiError extends Error {
  /** `detail`: the underlying error when the request never reached the
   *  server, so a fault on the phone isn't mistaken for "no signal". */
  constructor(public status: number, public code: string | undefined, message: string, public detail?: string) { super(message); }
}
export const isOffline = (e: unknown) => e instanceof ApiError && e.status === 0;

export async function api<T = any>(method: string, path: string, body?: unknown,
                                   via?: { server: string; workspace: string; token?: string }): Promise<T> {
  const s = via ?? current;
  if (!s) throw new ApiError(401, 'signed_out', 'Please sign in');
  const headers: Record<string, string> = { 'x-tenant': s.workspace };
  if (s.token) headers.authorization = `Bearer ${s.token}`;
  let payload: any;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  let res: Response;
  try { res = await fetch(`${s.server.replace(/\/+$/, '')}/api${path}`, { method, headers, body: payload }); }
  catch (e: any) { throw new ApiError(0, 'network', 'No connection to the server', String(e?.message ?? e)); }
  if (!via) await renewed(res.headers.get('x-renewed-token'), s.token);
  return reply<T>(res.status, await res.text(), !via);
}

/** The server hands back a fresh 30-day token about once a day while the
 *  app is in use, so nobody who opens it at least once a month is ever
 *  asked to sign in again. Only swapped if the session hasn't changed. */
async function renewed(token: string | null | undefined, was?: string) {
  if (token && current && current.token === was) await session.save({ ...current, token }).catch(() => undefined);
}

async function reply<T>(status: number, text: string, mine: boolean): Promise<T> {
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { message: text }; }
  if (status >= 200 && status < 300) return data as T;
  if (status === 401 && mine) { await session.clear(); signedOut?.(); }
  throw new ApiError(status, data?.code, data?.message ?? `Request failed (${status})`);
}

/**
 * Sends a file from the phone as a multipart form, natively.
 *
 * Not through fetch: since Expo 54, the app's fetch is Expo's own, and it
 * cannot attach a file given React Native's way (`{ uri, name, type }`). It
 * threw "Unsupported FormDataPart implementation" before anything was sent,
 * which the app showed as "waiting for signal" on every check-in.
 */
export async function uploadFile<T = any>(path: string, fileUri: string, fieldName: string, parameters: Record<string, string>, mimeType = 'image/jpeg'): Promise<T> {
  const s = current;
  if (!s) throw new ApiError(401, 'signed_out', 'Please sign in');
  const headers: Record<string, string> = { 'x-tenant': s.workspace };
  if (s.token) headers.authorization = `Bearer ${s.token}`;
  let r: { status: number; body: string };
  try {
    r = await new File(fileUri).upload(`${s.server.replace(/\/+$/, '')}/api${path}`, {
      httpMethod: 'POST', uploadType: UploadType.MULTIPART, fieldName, mimeType, parameters, headers, sessionType: 'foreground',
    });
  } catch (e: any) { throw new ApiError(0, 'network', 'No connection to the server', String(e?.message ?? e)); }
  const h = (r as any).headers as Record<string, string> | undefined;
  await renewed(h && (h['x-renewed-token'] ?? h['X-Renewed-Token']), s.token);
  return reply<T>(r.status, r.body ?? '', true);
}
