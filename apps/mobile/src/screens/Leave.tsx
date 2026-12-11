import { useEffect, useState } from 'react';
import { Alert, Pressable, Switch, Text, View } from 'react-native';
import { api } from '../api';
import { Btn, C, Input, s, Sheet } from '../../App';
import { Mine } from '../attendance';

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const nice = (d: Date) => d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
const fromYmd = (v: string) => { const [y, m, d] = v.split('-').map(Number); return new Date(y, m - 1, d); };
const STATUS: Record<string, string> = { pending: 'Waiting for approval', approved: 'Approved', rejected: 'Not approved', cancelled: 'Cancelled' };

/** Apply for leave, see what's left, and what was asked for before. Dates
 *  move a day at a time: no calendar library needed, and leave is rarely
 *  more than a few days ahead. */
export default function LeaveSheet({ mine, onClose, onDone }: { mine: Mine | null; onClose: () => void; onDone: () => void }) {
  const types = mine?.balances ?? [];
  const [type, setType] = useState<string | null>(types[0]?.id ?? null);
  const [from, setFrom] = useState(() => { const d = new Date(); d.setDate(d.getDate() + 1); return d; });
  const [days, setDays] = useState(1);
  const [half, setHalf] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [past, setPast] = useState<any[] | null>(null);

  const load = () => api<any[]>('GET', '/attendance/leaves?mine=1').then(setPast).catch(() => setPast([]));
  useEffect(() => { load(); }, []);

  const to = new Date(from); to.setDate(from.getDate() + days - 1);
  const shift = (n: number) => { const d = new Date(from); d.setDate(d.getDate() + n); setFrom(d); };
  const t = types.find(x => x.id === type);

  async function send() {
    if (!type) return;
    setBusy(true);
    try {
      const r = await api<any>('POST', '/attendance/leaves', { leave_type_id: type, from_date: ymd(from), to_date: ymd(to), half_day: days === 1 && half, reason: reason.trim() || undefined });
      Alert.alert('Leave requested', `${r.days} working day${r.days === 1 ? '' : 's'}. Your manager will approve it.`);
      onDone();
    } catch (e: any) { Alert.alert('Not sent', e.message); } finally { setBusy(false); }
  }
  async function cancel(id: string) {
    try { await api('POST', `/attendance/leaves/${id}/cancel`); load(); onDone(); } catch (e: any) { Alert.alert('Not cancelled', e.message); }
  }

  if (!mine) return <Sheet title="Leave" onClose={onClose}><Text style={{ color: C.ink2 }}>Leave needs a connection the first time. Try again when you have signal.</Text></Sheet>;
  return (
    <Sheet title="Apply for leave" onClose={onClose}>
      <Text style={s.label}>Type</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginBottom: 6 }}>
        {types.map(b => (
          <Pressable key={b.id} style={[s.chip, type === b.id && s.chipOn]} onPress={() => setType(b.id)} accessibilityRole="button" accessibilityState={{ selected: type === b.id }}>
            <Text style={{ color: type === b.id ? '#fff' : C.ink }}>{b.name}{b.left != null ? ` (${b.left} left)` : ''}</Text></Pressable>))}
      </View>
      {t && t.left === 0 ? <Text style={{ color: C.brick, marginBottom: 8 }}>None left this {t.period}. If approved, it will be unpaid.</Text>
        : t && !t.paid ? <Text style={{ color: C.ink2, marginBottom: 8 }}>Unpaid leave.</Text> : null}
      <Text style={s.label}>From</Text>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <Btn small title="‹" onPress={() => shift(-1)} />
        <Text style={{ flex: 1, textAlign: 'center', fontSize: 16, color: C.ink, fontWeight: '600' }}>{nice(from)}</Text>
        <Btn small title="›" onPress={() => shift(1)} />
      </View>
      <Text style={s.label}>How many days</Text>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <Btn small title="−" onPress={() => setDays(d => Math.max(1, d - 1))} />
        <Text style={{ flex: 1, textAlign: 'center', fontSize: 16, color: C.ink, fontWeight: '600' }}>{days}</Text>
        <Btn small title="+" onPress={() => setDays(d => Math.min(60, d + 1))} />
      </View>
      <Text style={{ color: C.ink2, marginBottom: 12 }}>{days === 1 ? nice(from) : `${nice(from)} to ${nice(to)}`}. Days off and holidays in between aren’t counted.</Text>
      {days === 1 && <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 12 }}>
        <Text style={{ flex: 1, color: C.ink }}>Half day</Text><Switch value={half} onValueChange={setHalf} /></View>}
      <Input label="Reason (optional)" value={reason} onChangeText={setReason} placeholder="Family function in Jaipur" multiline maxLength={500} />
      <Btn title={busy ? 'Sending…' : 'Ask for leave'} kind="primary" disabled={busy || !type} onPress={send} />

      {past?.length ? <>
        <Text style={[s.label, { marginTop: 22 }]}>Your requests</Text>
        {past.slice(0, 10).map(l => (
          <View key={l.id} style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 8, borderBottomWidth: 1, borderColor: C.line }}>
            <View style={{ flex: 1 }}>
              <Text style={{ color: C.ink, fontWeight: '600' }}>{l.type}{l.half_day ? ', half day' : ''}</Text>
              <Text style={{ color: C.ink2 }}>{l.from_date === l.to_date ? nice(fromYmd(l.from_date)) : `${nice(fromYmd(l.from_date))} to ${nice(fromYmd(l.to_date))}`}. {STATUS[l.status]}{l.decision_note ? `: ${l.decision_note}` : ''}</Text>
            </View>
            {(l.status === 'pending' || (l.status === 'approved' && l.from_date > ymd(new Date()))) && <Btn small title="Cancel" onPress={() => cancel(l.id)} />}
          </View>))}
      </> : null}
    </Sheet>
  );
}
