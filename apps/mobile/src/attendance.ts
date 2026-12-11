import AsyncStorage from '@react-native-async-storage/async-storage';
import { api, ownerKey, session } from './api';

export type Kind = { id: string; name: string; note_hint: string | null; note_required: boolean };
export type Shift = { name: string; start_time: string; end_time: string; work_days: number[]; grace_min: number };
export type Day = { date: string; status: string; first_in?: string; last_out?: string; late_min?: number; leave?: { type: string; paid: boolean; days: number } ; holiday?: string };
export type Balance = { id: string; name: string; paid: boolean; quota: number | null; period: string; used: number; left: number | null };
export type Mine = {
  shift: Shift | null; today: Day | null; kinds: Kind[]; balances: Balance[];
  month: { present: number; half_days: number; late: number; absent: number; leave_paid: number; leave_unpaid: number; avg_in: string | null } | null;
};

const key = () => { const s = session.get(); return s ? `hxg.attendance.${ownerKey(s)}` : null; };

/** The person's shift, the company's own check-in types and their leave.
 *  Kept on the phone so the check-in screen works with no signal. */
export async function myAttendance(fresh = true): Promise<Mine | null> {
  const k = key();
  if (fresh) {
    try {
      const m = await api<Mine>('GET', '/attendance/me');
      if (k) await AsyncStorage.setItem(k, JSON.stringify(m)).catch(() => undefined);
      return m;
    } catch { /* fall back to the last copy */ }
  }
  try { return k ? JSON.parse((await AsyncStorage.getItem(k)) ?? 'null') : null; } catch { return null; }
}

const mins = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
export const clock12 = (t: string) => { const m = mins(t); const h = Math.floor(m / 60); return `${((h + 11) % 12) + 1}:${String(m % 60).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`; };

/** Is starting or ending now outside the person's hours? Then the note asks why. */
export function offHours(type: string, shift: Shift | null, at = new Date()): string | null {
  if (!shift) return null;
  const now = at.getHours() * 60 + at.getMinutes();
  const iso = ((at.getDay() + 6) % 7) + 1;
  if (!shift.work_days.includes(iso)) return type === 'day_start' ? 'Today is your day off. What are you working on?' : null;
  if (type === 'day_start' && now > mins(shift.start_time) + shift.grace_min) return `You're starting after ${clock12(shift.start_time)}. What held you up?`;
  if (type === 'day_end' && now < mins(shift.end_time) - shift.grace_min) return `You're leaving before ${clock12(shift.end_time)}. Why are you leaving early?`;
  if (type === 'day_end' && now > mins(shift.end_time) + 60) return 'You worked late today. What kept you?';
  return null;
}
