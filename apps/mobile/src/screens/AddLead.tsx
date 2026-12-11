import { useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, Pressable, ScrollView, Switch, Text, View } from 'react-native';
import { api, ApiError, session } from '../api';
import { Btn, C, Header, Input, s } from '../../App';
import { CardFields, parseBudget } from '../card';
import CardScan from './CardScan';

// Same source names as the web app, so reports group them together.
const SOURCES = [['walk_in', 'Walk-in'], ['referral', 'Referral'], ['event', 'Event / expo'], ['channel_partner', 'Broker'], ['other', 'Other']] as const;
const TYPES = [['apartment', 'Flat'], ['villa', 'Villa'], ['plot', 'Plot'], ['commercial', 'Shop / commercial'], ['office', 'Office']] as const;
const NEXT = [[2, 'In 2 hours'], [-1, 'Tomorrow 11 am'], [72, 'In 3 days'], [0, 'No follow-up']] as const;
const dueFrom = (h: number) => { const d = new Date(); if (h === -1) { d.setDate(d.getDate() + 1); d.setHours(11, 0, 0, 0); } else d.setTime(d.getTime() + h * 3600e3); return d.toISOString(); };
const digits = (p: string) => p.replace(/\D/g, '');

/** [value, label] pairs. Tapping the selected chip clears it. */
function Chips<T extends string | number>({ items, value, onChange }: { items: readonly (readonly [T, string])[]; value: T | null; onChange: (v: T | null) => void }) {
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginBottom: 10 }}>
      {items.map(([v, label]) => {
        const on = value === v;
        return <Pressable key={String(v)} style={[s.chip, on && s.chipOn]} onPress={() => onChange(on ? null : v)} accessibilityRole="button" accessibilityState={{ selected: on }}>
          <Text style={{ color: on ? '#fff' : C.ink }}>{label}</Text></Pressable>;
      })}
    </View>
  );
}

/** A lead met in person, typed in or scanned from a visiting card. It is the
 *  salesperson's own unless they switch "Assign to me" off, in which case the
 *  company's assignment rules decide. */
export default function AddLead({ onClose, onSaved }: { onClose: () => void; onSaved: (id: string | null) => void }) {
  const [scanning, setScanning] = useState(false);
  const [scanned, setScanned] = useState<{ text: string; extra: CardFields } | null>(null);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [otherPhones, setOtherPhones] = useState<string[]>([]);
  const [email, setEmail] = useState('');
  const [company, setCompany] = useState('');
  const [designation, setDesignation] = useState('');
  const [city, setCity] = useState('');
  const [budget, setBudget] = useState('');
  const [ptype, setPtype] = useState<string | null>(null);
  const [source, setSource] = useState<string | null>('walk_in');
  const [note, setNote] = useState('');
  const [mine, setMine] = useState(true);
  const [next, setNext] = useState<number | null>(-1);
  const [busy, setBusy] = useState(false);

  function fromCard(f: CardFields, text: string) {
    setScanning(false);
    if (f.name) setName(f.name);
    if (f.phones[0]) setPhone(f.phones[0]);
    setOtherPhones(f.phones.slice(1));
    if (f.email) setEmail(f.email);
    if (f.company) setCompany(f.company);
    if (f.designation) setDesignation(f.designation);
    if (f.city) setCity(f.city);
    setScanned({ text, extra: f });
  }

  const budgetValue = parseBudget(budget);
  const phoneOk = digits(phone).length >= 10;
  const emailOk = !email.trim() || /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());
  const canSave = !busy && name.trim().length >= 1 && phoneOk && emailOk && (!budget.trim() || !!budgetValue);

  async function save() {
    const me = session.get();
    setBusy(true);
    try {
      const custom: Record<string, string> = {};
      if (company.trim()) custom.company = company.trim();
      if (designation.trim()) custom.designation = designation.trim();
      if (scanned?.extra.website) custom.website = scanned.extra.website;
      if (scanned?.extra.address) custom.address = scanned.extra.address.slice(0, 300);
      if (otherPhones.length) custom.other_phones = otherPhones.join(', ');
      if (scanned) custom.card_text = scanned.text.slice(0, 1500);   // the card as read, in case a field was missed
      const r = await api<any>('POST', '/leads', {
        name: name.trim(), phone: phone.trim(), email: email.trim() || undefined,
        source: source ?? 'other', budget_max: budgetValue, property_type: ptype ?? undefined,
        preferred_locations: city.trim() ? [city.trim()] : [], tags: scanned ? ['visiting_card'] : [],
        custom_fields: custom, owner_id: mine && me ? me.userId : undefined, note: note.trim() || undefined,
      });
      if (r.duplicate_of) {
        // Already a lead: the server added this enquiry to its history. Open it if this person can see it.
        let visible = true;
        try { await api('GET', `/leads/${r.duplicate_of}`); } catch (e) { if (e instanceof ApiError && e.status === 404) visible = false; else throw e; }
        Alert.alert('Already in HXG Connect', visible
          ? 'This number is already a lead. Your details were added to its history.'
          : 'This number is already a lead, looked after by a colleague. Your details were added to its history, so they will see it.');
        onSaved(visible ? r.duplicate_of : null);
        return;
      }
      if (next) {
        try { await api('POST', '/follow-ups', { lead_id: r.id, type: 'call', due_at: dueFrom(next), note: 'First call after meeting' }); }
        catch (e: any) { Alert.alert('Lead added', `But the follow-up was not scheduled: ${e.message}`); }
      }
      onSaved(mine ? r.id : null);
      if (!mine) Alert.alert('Lead added', 'It has gone to whoever your company\'s rules assign it to.');
    } catch (e: any) {
      Alert.alert('Not saved', e.message);
    } finally { setBusy(false); }
  }

  if (scanning) return <CardScan onDone={fromCard} onCancel={() => setScanning(false)} />;

  return (
    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={{ flex: 1 }}>
      <Header title="Add lead" right={<Btn small title="Cancel" onPress={onClose} />} />
      <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 32 }}>
        <View style={{ marginBottom: 14 }}><Btn title={scanned ? 'Scan another card' : 'Scan visiting card'} onPress={() => setScanning(true)} /></View>
        {scanned && <Text style={[s.banner, { marginBottom: 12, borderRadius: 6, color: C.ink }]}>Filled in from the card. Check each field before saving: card reading can get letters wrong.</Text>}
        <Input label="Name" value={name} onChangeText={setName} autoCapitalize="words" returnKeyType="next" />
        <Input label="Mobile" value={phone} onChangeText={setPhone} keyboardType="phone-pad" placeholder="98100 12345"
          style={phone && !phoneOk ? { borderColor: C.ink, borderWidth: 2 } : undefined} />
        {otherPhones.length ? <Text style={{ color: C.ink2, marginTop: -6, marginBottom: 12 }}>Also on the card: {otherPhones.join(', ')}. Saved with the lead.</Text> : null}
        <Input label="Email (optional)" value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" autoCorrect={false} />
        {!emailOk && <Text style={[s.error, { marginTop: -6 }]}>That email address doesn’t look right.</Text>}
        <Input label="Company (optional)" value={company} onChangeText={setCompany} />
        {designation ? <Input label="Designation" value={designation} onChangeText={setDesignation} /> : null}
        <Input label="City or area (optional)" value={city} onChangeText={setCity} />
        <Input label="Budget (optional)" value={budget} onChangeText={setBudget} placeholder="85 L or 1.2 Cr" autoCapitalize="none" />
        {budget.trim() && !budgetValue ? <Text style={[s.error, { marginTop: -6 }]}>Write it like 85 L, 1.2 Cr or 8500000.</Text> : null}
        <Text style={s.label}>Looking for</Text>
        <Chips<string> items={TYPES} value={ptype} onChange={setPtype} />
        <Text style={s.label}>Where you met</Text>
        <Chips<string> items={SOURCES} value={source} onChange={setSource} />
        <Input label="Note (optional)" value={note} onChangeText={setNote} multiline returnKeyType="done" submitBehavior="blurAndSubmit"
          placeholder="Wants a 3BHK near the metro, visiting Sunday" />
        <Text style={s.label}>Follow-up call</Text>
        <Chips<number> items={NEXT} value={next} onChange={v => setNext(v ?? 0)} />
        <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 16 }}>
          <Text style={{ flex: 1, color: C.ink }}>Assign to me</Text>
          <Switch value={mine} onValueChange={setMine} />
        </View>
        {!mine && <Text style={{ color: C.ink2, marginTop: -8, marginBottom: 14 }}>Your company’s assignment rules will pick the salesperson.</Text>}
        <Btn title={busy ? 'Saving…' : 'Save lead'} kind="primary" disabled={!canSave} onPress={save} />
        {!phoneOk && phone ? <Text style={{ color: C.ink2, marginTop: 8 }}>A mobile number needs at least 10 digits.</Text> : null}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
