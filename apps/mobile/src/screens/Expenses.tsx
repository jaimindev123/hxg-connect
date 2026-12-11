import * as DocumentPicker from 'expo-document-picker';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Image, Linking, Pressable, RefreshControl, ScrollView, Text, View } from 'react-native';
import { api, session, uploadFile } from '../api';
import { Btn, C, Header, Input, s, Sheet } from '../../App';

const CATS = [['travel', 'Travel'], ['fuel', 'Fuel'], ['client_meeting', 'Client meeting'], ['food', 'Food'], ['parking_tolls', 'Parking, tolls'],
  ['stay', 'Hotel'], ['site_material', 'Site material'], ['phone_internet', 'Phone'], ['other', 'Other']] as const;
const cat = (k: string) => CATS.find(c => c[0] === k)?.[1] ?? k;
const STATUS: Record<string, string> = { pending: 'Waiting for approval', approved: 'Approved, to be paid', rejected: 'Declined', paid: 'Paid' };
const DECIDE = ['owner', 'admin', 'sales_manager', 'team_leader'];
const rs = (n: number) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const nice = (v: string) => { const [y, m, d] = v.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }); };
const full = (url: string) => `${session.get()?.server.replace(/\/+$/, '') ?? ''}${url}`;

type Bill = { uri: string; mime: string; name: string };

/** Your claims, and (for managers) your team's claims waiting for you. */
export default function Expenses() {
  const me = session.get();
  const manager = !!me && DECIDE.includes(me.role);
  const [view, setView] = useState<'mine' | 'team'>('mine');
  const [mine, setMine] = useState<any[] | null>(null);
  const [team, setTeam] = useState<any[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [deciding, setDeciding] = useState<{ e: any; mode: 'part' | 'decline' } | null>(null);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [m, t] = await Promise.all([api<any[]>('GET', '/expenses?mine=1'), manager ? api<any[]>('GET', '/expenses?status=pending') : Promise.resolve([])]);
      setMine(m); setTeam(t.filter(e => e.user_id !== me?.userId || me?.role === 'owner')); setError('');
    } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  }, [manager, me?.userId, me?.role]);
  useEffect(() => { let live = true; Promise.resolve().then(() => { if (live) load(); }); return () => { live = false; }; }, [load]);

  async function approve(e: any) {
    try { await api('POST', `/expenses/${e.id}/decide`, { decision: 'approved' }); load(); } catch (x: any) { Alert.alert('Not approved', x.message); }
  }
  async function withdraw(e: any) {
    Alert.alert('Withdraw this claim?', `${rs(e.amount)}, ${cat(e.category)}`, [{ text: 'Keep' }, { text: 'Withdraw', style: 'destructive', onPress: async () => {
      try { await api('DELETE', `/expenses/${e.id}`); load(); } catch (x: any) { Alert.alert('Not withdrawn', x.message); }
    } }]);
  }

  const waiting = (mine ?? []).filter(e => e.status === 'pending').reduce((a, e) => a + e.amount, 0);
  const toGet = (mine ?? []).filter(e => e.status === 'approved').reduce((a, e) => a + e.approved_amount, 0);
  const list = view === 'mine' ? mine : team;
  return (
    <View style={{ flex: 1 }}>
      <Header title="Expenses" sub={view === 'mine' ? [waiting ? `${rs(waiting)} waiting` : '', toGet ? `${rs(toGet)} to be paid` : ''].filter(Boolean).join(' · ') || 'Claims with bills, for meetings and travel' : 'Waiting for you'}
        right={<Btn small title="+ Claim" kind="primary" onPress={() => setAdding(true)} />} />
      {manager && <View style={{ flexDirection: 'row', paddingHorizontal: 16, marginBottom: 8 }}>
        {([['mine', 'Mine'], ['team', `To approve${team?.length ? ` (${team.length})` : ''}`]] as const).map(([k, l]) => (
          <Pressable key={k} style={[s.chip, view === k && s.chipOn]} onPress={() => setView(k)} accessibilityRole="tab" accessibilityState={{ selected: view === k }}>
            <Text style={{ color: view === k ? '#fff' : C.ink }}>{l}</Text></Pressable>))}
      </View>}
      <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 24 }} refreshControl={<RefreshControl refreshing={busy} onRefresh={load} />}>
        {error ? <Text style={s.error}>{error}</Text> : null}
        {!list ? <ActivityIndicator style={{ marginTop: 24 }} /> : !list.length ? (
          <Text style={{ color: C.ink2, marginTop: 16 }}>{view === 'mine' ? 'No claims yet. Spent on a client meeting, a cab or fuel for a site visit? Press + Claim and attach the bill.' : 'Nothing waiting for approval.'}</Text>
        ) : list.map(e => (
          <View key={e.id} style={{ paddingVertical: 12, borderBottomWidth: 1, borderColor: C.line }}>
            <View style={{ flexDirection: 'row', alignItems: 'baseline' }}>
              <Text style={{ flex: 1, color: C.ink, fontWeight: '700', fontSize: 16 }}>{view === 'team' ? `${e.user_name} · ` : ''}{rs(e.amount)}</Text>
              <Text style={{ color: e.status === 'rejected' ? C.brick : e.status === 'paid' ? C.ink : C.ink2, fontWeight: '600' }}>{STATUS[e.status]}</Text>
            </View>
            <Text style={{ color: C.ink2, marginTop: 2 }}>{cat(e.category)}{e.distance_km ? `, ${e.distance_km} km` : ''} · {nice(e.spent_on)}{e.lead_name ? ` · ${e.lead_name}` : ''}</Text>
            <Text style={{ color: C.ink, marginTop: 4 }}>{e.description}</Text>
            {e.status === 'approved' && e.approved_amount < e.amount ? <Text style={{ color: C.ink, marginTop: 4 }}>{rs(e.approved_amount)} approved of {rs(e.amount)}</Text> : null}
            {e.decision_note ? <Text style={{ color: C.ink, marginTop: 4 }}><Text style={{ fontWeight: '600' }}>{e.decided_by_name}:</Text> {e.decision_note}</Text> : null}
            {e.status === 'paid' ? <Text style={{ color: C.ink2, marginTop: 4 }}>Paid {rs(e.approved_amount)} on {nice(e.paid_on)}{e.paid_ref ? `, ref ${e.paid_ref}` : ''}</Text> : null}
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
              {e.bills.length ? e.bills.map((b: any) => (
                <Pressable key={b.id} onPress={() => Linking.openURL(full(b.url))} accessibilityRole="link" accessibilityLabel="Open bill">
                  {b.mime === 'application/pdf'
                    ? <View style={{ width: 56, height: 56, borderRadius: 6, borderWidth: 1, borderColor: C.line, alignItems: 'center', justifyContent: 'center' }}><Text style={{ color: C.ink, fontWeight: '700' }}>PDF</Text></View>
                    : <Image source={{ uri: full(b.url) }} style={{ width: 56, height: 56, borderRadius: 6, borderWidth: 1, borderColor: C.line }} />}
                </Pressable>)) : <Text style={{ color: C.brick }}>No bill attached</Text>}
            </View>
            {view === 'team' ? (
              <View style={{ flexDirection: 'row', gap: 6, marginTop: 10 }}>
                <View style={{ flex: 1 }}><Btn small title="Decline" onPress={() => setDeciding({ e, mode: 'decline' })} /></View>
                <View style={{ flex: 1 }}><Btn small title="Less" onPress={() => setDeciding({ e, mode: 'part' })} /></View>
                <View style={{ flex: 1 }}><Btn small title="Approve" kind="primary" onPress={() => approve(e)} /></View>
              </View>
            ) : e.status === 'pending' ? <View style={{ marginTop: 10, alignSelf: 'flex-start' }}><Btn small title="Withdraw" onPress={() => withdraw(e)} /></View> : null}
          </View>))}
      </ScrollView>
      {adding && <ClaimSheet onClose={() => setAdding(false)} onSaved={() => { setAdding(false); setView('mine'); load(); }} />}
      {deciding && <DecideSheet {...deciding} onClose={() => setDeciding(null)} onDone={() => { setDeciding(null); load(); }} />}
    </View>
  );
}

/** Photos are shrunk on the phone first: a bill stays readable at 1600 px
 *  and uploads in a second on a weak connection. */
async function prepare(b: Bill): Promise<Bill> {
  if (b.mime === 'application/pdf') return b;
  const img = await ImageManipulator.manipulate(b.uri, { maxWidth: 1600, maxHeight: 1600 }).renderAsync();
  const out = await img.saveAsync({ format: SaveFormat.JPEG, compress: 0.75 });
  return { uri: out.uri, mime: 'image/jpeg', name: b.name.replace(/\.\w+$/, '') + '.jpg' };
}

function ClaimSheet({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [day, setDay] = useState(() => new Date());
  const [amount, setAmount] = useState('');
  const [category, setCategory] = useState<string>('travel');
  const [km, setKm] = useState('');
  const [desc, setDesc] = useState('');
  const [lead, setLead] = useState<{ id: string; name: string } | null>(null);
  const [q, setQ] = useState('');
  const [found, setFound] = useState<any[]>([]);
  const [bills, setBills] = useState<Bill[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (lead || q.trim().length < 2) return;
    const t = setTimeout(() => api<any>('GET', `/leads?q=${encodeURIComponent(q.trim())}&limit=5`).then(r => setFound(r.data ?? [])).catch(() => setFound([])), 300);
    return () => clearTimeout(t);
  }, [q, lead]);

  const isToday = ymd(day) === ymd(new Date());
  const move = (n: number) => { const d = new Date(day); d.setDate(d.getDate() + n); if (d <= new Date()) setDay(d); };
  const value = Number(amount.replace(/[,\s₹]/g, ''));
  const ok = value > 0 && desc.trim().length >= 3 && !busy;
  const withKm = category === 'travel' || category === 'fuel';

  async function camera() {
    const p = await ImagePicker.requestCameraPermissionsAsync();
    if (!p.granted) { Alert.alert('Camera needed', 'Allow the camera in Settings to photograph bills.'); return; }
    const r = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.8 });
    if (!r.canceled) setBills(b => [...b, ...r.assets.map(a => ({ uri: a.uri, mime: a.mimeType ?? 'image/jpeg', name: a.fileName ?? 'bill.jpg' }))].slice(0, 6));
  }
  async function gallery() {
    const r = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsMultipleSelection: true, selectionLimit: 6, quality: 0.8 });
    if (!r.canceled) setBills(b => [...b, ...r.assets.map(a => ({ uri: a.uri, mime: a.mimeType ?? 'image/jpeg', name: a.fileName ?? 'bill.jpg' }))].slice(0, 6));
  }
  async function pdf() {
    const r = await DocumentPicker.getDocumentAsync({ type: 'application/pdf', multiple: true, copyToCacheDirectory: true });
    if (!r.canceled) {
      const big = r.assets.filter(a => (a.size ?? 0) > 10 * 1024 * 1024);
      if (big.length) Alert.alert('Too big', 'A PDF bill can be up to 10 MB.');
      setBills(b => [...b, ...r.assets.filter(a => (a.size ?? 0) <= 10 * 1024 * 1024).map(a => ({ uri: a.uri, mime: 'application/pdf', name: a.name }))].slice(0, 6));
    }
  }

  async function save() {
    setBusy(true);
    try {
      const r = await api<any>('POST', '/expenses', { spent_on: ymd(day), category, amount: value, description: desc.trim(), lead_id: lead?.id ?? null,
        distance_km: withKm && km ? Number(km) : null });
      let failed = 0;
      for (const b of bills) {
        try { const f = await prepare(b); await uploadFile(`/expenses/${r.id}/bills`, f.uri, 'bill', {}, f.mime); } catch { failed++; }
      }
      if (failed) Alert.alert('Claim sent', `${failed} bill${failed === 1 ? '' : 's'} didn't upload. Withdraw and claim again with the bill, or send it to your manager.`);
      onSaved();
    } catch (e: any) { Alert.alert('Not sent', e.message); } finally { setBusy(false); }
  }

  return (
    <Sheet title="Claim an expense" onClose={onClose}>
      <Text style={s.label}>Date</Text>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <Btn small title="‹" onPress={() => move(-1)} />
        <Text style={{ flex: 1, textAlign: 'center', fontSize: 16, color: C.ink, fontWeight: '600' }}>{isToday ? 'Today' : day.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}</Text>
        <Btn small title="›" onPress={() => move(1)} disabled={isToday} />
      </View>
      <Input label="Amount (₹)" value={amount} onChangeText={setAmount} keyboardType="decimal-pad" placeholder="640" />
      <Text style={s.label}>What for</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginBottom: 8 }}>
        {CATS.map(([k, l]) => (
          <Pressable key={k} style={[s.chip, category === k && s.chipOn]} onPress={() => setCategory(k)} accessibilityRole="button" accessibilityState={{ selected: category === k }}>
            <Text style={{ color: category === k ? '#fff' : C.ink }}>{l}</Text></Pressable>))}
      </View>
      {withKm && <Input label="Distance in km (optional)" value={km} onChangeText={setKm} keyboardType="decimal-pad" placeholder="22" />}
      <Input label="Description" value={desc} onChangeText={setDesc} multiline maxLength={1000}
        placeholder="Cab from office to the Noida site with the Rao family" />
      <Text style={{ color: C.ink2, marginTop: -6, marginBottom: 12 }}>Your manager decides on this: who, where, why.</Text>
      <Text style={s.label}>Client (optional)</Text>
      {lead ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 12 }}>
          <Text style={{ flex: 1, color: C.ink, fontWeight: '600' }}>{lead.name}</Text><Btn small title="Change" onPress={() => { setLead(null); setQ(''); }} />
        </View>
      ) : <>
        <Input label="" value={q} onChangeText={t => { setQ(t); if (t.trim().length < 2) setFound([]); }} placeholder="Search by name or phone" autoCorrect={false} />
        {found.map(l => (
          <Pressable key={l.id} onPress={() => { setLead({ id: l.id, name: l.name }); setFound([]); }} style={{ paddingVertical: 8, marginTop: -6, marginBottom: 6 }} accessibilityRole="button">
            <Text style={{ color: C.ink }}>{l.name} <Text style={{ color: C.ink2 }}>{l.primary_phone}</Text></Text></Pressable>))}
      </>}
      <Text style={s.label}>Bills ({bills.length}/6)</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
        {bills.map((b, i) => (
          <Pressable key={b.uri} onPress={() => setBills(bills.filter((_, j) => j !== i))} accessibilityLabel="Remove bill">
            {b.mime === 'application/pdf'
              ? <View style={{ width: 64, height: 64, borderRadius: 6, borderWidth: 1, borderColor: C.line, alignItems: 'center', justifyContent: 'center' }}><Text style={{ fontWeight: '700', color: C.ink }}>PDF</Text></View>
              : <Image source={{ uri: b.uri }} style={{ width: 64, height: 64, borderRadius: 6 }} />}
            <Text style={{ position: 'absolute', top: 2, right: 4, color: '#fff', fontWeight: '700', textShadowColor: '#000', textShadowRadius: 3 }}>✕</Text>
          </Pressable>))}
      </View>
      {bills.length < 6 && <View style={{ flexDirection: 'row', gap: 6, marginBottom: 16 }}>
        <View style={{ flex: 1 }}><Btn small title="Photo" onPress={camera} /></View>
        <View style={{ flex: 1 }}><Btn small title="Gallery" onPress={gallery} /></View>
        <View style={{ flex: 1 }}><Btn small title="PDF" onPress={pdf} /></View>
      </View>}
      <Btn title={busy ? 'Sending…' : 'Send for approval'} kind="primary" disabled={!ok} onPress={save} />
      {!bills.length && <Text style={{ color: C.ink2, marginTop: 8 }}>No bill? You can still send it; your manager will see there isn’t one.</Text>}
    </Sheet>
  );
}

function DecideSheet({ e, mode, onClose, onDone }: { e: any; mode: 'part' | 'decline'; onClose: () => void; onDone: () => void }) {
  const [amount, setAmount] = useState(String(e.amount));
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  async function send() {
    setBusy(true);
    try {
      await api('POST', `/expenses/${e.id}/decide`, mode === 'decline' ? { decision: 'rejected', note: note.trim() }
        : { decision: 'approved', amount: Number(amount.replace(/[,\s₹]/g, '')), note: note.trim() });
      onDone();
    } catch (x: any) { Alert.alert('Not saved', x.message); } finally { setBusy(false); }
  }
  return (
    <Sheet title={mode === 'decline' ? `Decline ${rs(e.amount)}?` : `Approve part of ${rs(e.amount)}`} onClose={onClose}>
      <Text style={{ color: C.ink2, marginBottom: 12 }}>{e.user_name}: “{e.description}”</Text>
      {mode === 'part' && <Input label="Amount to approve (₹)" value={amount} onChangeText={setAmount} keyboardType="decimal-pad" />}
      <Input label={mode === 'decline' ? 'Why? They will see this.' : 'Why less? They will see this.'} value={note} onChangeText={setNote} multiline maxLength={500}
        placeholder={mode === 'decline' ? 'Fuel is covered by the travel allowance' : 'Lunch is capped at ₹1,200 per meeting'} />
      <Btn title={mode === 'decline' ? 'Decline' : 'Approve'} kind="primary" disabled={busy || note.trim().length < 2} onPress={send} />
    </Sheet>
  );
}
