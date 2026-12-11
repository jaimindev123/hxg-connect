import AsyncStorage from '@react-native-async-storage/async-storage';
import { Directory, File, Paths } from 'expo-file-system';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import * as Network from 'expo-network';
import { ApiError, isOffline, ownerKey, session, uploadFile } from './api';

/** Check-ins taken without signal wait on the phone (photo copied out of the
 *  cache so the OS can't purge it) with their ORIGINAL capture time. The
 *  server marks anything over 15 minutes old as "sent late" for the manager.
 *
 *  Field phones get shared, so each one records whose it is (`owner`), and
 *  only that person's session ever sends it. The server double-checks with
 *  `taken_by`.
 *
 *  `small`: the photo has been shrunk. Full-size phone photos can be bigger
 *  than the server accepts (3 MB); the server then drops the connection
 *  mid-upload, which looked exactly like having no signal, so those
 *  check-ins sat in the queue for ever. Old queued ones get shrunk too. */
type Pending = { id: string; file: string; fields: Record<string, string>; owner: string; small?: boolean };
type Problem = { kind: 'unreachable' | 'refused'; message: string; at: string };
const KEY = 'hxg.checkins.pending';
const PROBLEM = 'hxg.checkins.problem';
let flushing = false;

function folder() { const d = new Directory(Paths.document, 'checkins'); if (!d.exists) d.create(); return d; }
async function read(): Promise<Pending[]> { try { return JSON.parse((await AsyncStorage.getItem(KEY)) ?? '[]'); } catch { return []; } }
const write = (q: Pending[]) => AsyncStorage.setItem(KEY, JSON.stringify(q));
const drop = (p: Pending) => { try { const f = new File(p.file); if (f.exists) f.delete(); } catch { /* already gone */ } };
const setProblem = (p: Problem | null) => (p ? AsyncStorage.setItem(PROBLEM, JSON.stringify(p)) : AsyncStorage.removeItem(PROBLEM));

/** ~1080 px is plenty for a manager to recognise a face, and comes out at
 *  around 150–300 KB: quick on a weak connection and well under the limit. */
async function shrink(uri: string, into: File) {
  const img = await ImageManipulator.manipulate(uri, { maxWidth: 1080, maxHeight: 1440 }).renderAsync();
  const out = await img.saveAsync({ format: SaveFormat.JPEG, compress: 0.7 });
  const tmp = new File(out.uri);
  if (into.exists) into.delete();
  await tmp.move(into);
}

/** Is the phone actually offline? Only then is "waiting for signal" true. */
export async function isPhoneOffline() {
  try { const n = await Network.getNetworkStateAsync(); return n.isConnected === false || n.isInternetReachable === false; }
  catch { return false; }
}

function upload(p: Pending) {
  return uploadFile<{ status: string; flags: Record<string, unknown> }>('/field/check-ins', p.file, 'selfie', p.fields, 'image/jpeg');
}
/** What went wrong, in words, when the phone has signal but the send failed. */
const why = (e: unknown) => (e instanceof ApiError && e.detail ? `HXG Connect could not be reached (${e.detail.slice(0, 120)}).` : 'You have signal, but HXG Connect did not answer.');

const currentOwner = () => { const s = session.get(); return s ? ownerKey(s) : null; };
const wrongUser = (e: unknown) => e instanceof ApiError && e.status === 409 && e.code === 'checkin_wrong_user';

export type SubmitResult =
  | { queued: false; flagged: boolean; flags: Record<string, unknown> }
  | { queued: true; offline: boolean };

export async function submitCheckIn(photoUri: string, fields: Record<string, string>): Promise<SubmitResult> {
  const s = session.get();
  if (!s) throw new ApiError(401, 'signed_out', 'Please sign in');
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const dest = new File(folder(), `${id}.jpg`);
  let small = true;
  try { await shrink(photoUri, dest); }
  catch { await new File(photoUri).copy(dest); small = false; }     // couldn't shrink: keep the original rather than lose it
  const p: Pending = { id, file: dest.uri, fields: { ...fields, taken_by: s.userId }, owner: ownerKey(s), small };
  try {
    const r = await upload(p);
    drop(p);
    await setProblem(null);
    return { queued: false, flagged: r.status === 'flagged', flags: r.flags };
  } catch (e) {
    if (isOffline(e)) {
      await write([...(await read()), p]);
      const offline = await isPhoneOffline();
      if (!offline) await setProblem({ kind: 'unreachable', message: why(e), at: new Date().toISOString() });
      return { queued: true, offline };
    }
    drop(p);
    throw e;
  }
}

/** Called on launch, when the app returns to the foreground, when signal
 *  comes back, every minute, and from "Send now". */
export async function flushQueue(): Promise<number> {
  if (flushing) return 0;
  flushing = true;
  let sent = 0;
  try {
    const me = currentOwner();
    const q = await read();
    const left: Pending[] = [];
    for (let i = 0; i < q.length; i++) {
      const p = q[i];
      if (!me || p.owner !== me) { left.push(p); continue; }   // someone else's: waits for them
      if (!p.small) { try { await shrink(p.file, new File(p.file)); p.small = true; } catch { /* send as it is */ } }
      try { await upload(p); drop(p); sent++; await setProblem(null); }
      catch (e) {
        if (isOffline(e)) {
          left.push(...q.slice(i));                                   // keep this one and the rest
          if (!(await isPhoneOffline())) await setProblem({ kind: 'unreachable', message: why(e), at: new Date().toISOString() });
          break;
        }
        if (e instanceof ApiError && e.status === 401) { left.push(...q.slice(i)); break; }   // signed out: keep for later
        if (wrongUser(e)) { left.push(p); continue; }                 // never send under another login
        drop(p);                                                       // the server refused it: retrying won't help, so say why
        await setProblem({ kind: 'refused', message: (e as Error).message, at: new Date().toISOString() });
      }
    }
    await write(left);
  } finally { flushing = false; }
  return sent;
}

export interface QueueStatus { pending: number; offline: boolean; problem: Problem | null }

/** What the banner shows. Only the signed-in person's own check-ins count:
 *  nobody sees how many a colleague left behind. */
export async function queueStatus(): Promise<QueueStatus> {
  const me = currentOwner();
  const pending = (await read()).filter(p => p.owner === me).length;
  let problem: Problem | null = null;
  try { problem = JSON.parse((await AsyncStorage.getItem(PROBLEM)) ?? 'null'); } catch { /* none */ }
  return { pending, offline: pending > 0 && (await isPhoneOffline()), problem };
}
export const clearProblem = () => setProblem(null);
export const pendingCount = async () => (await queueStatus()).pending;
