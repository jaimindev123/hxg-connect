import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Location from 'expo-location';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Image, Linking, Pressable, ScrollView, Text, View } from 'react-native';
import { Btn, C, Header, Input, s } from '../../App';
import { clock12, Kind, Mine, myAttendance, offHours } from '../attendance';
import { submitCheckIn } from '../queue';
import LeaveSheet from './Leave';

const TYPES = [['day_start', 'Start my day'], ['site_visit_in', 'Arrived at site'], ['site_visit_out', 'Leaving site'],
  ['meeting', 'Client meeting'], ['adhoc', 'Share location'], ['day_end', 'End my day']] as const;

/** What the note box asks for each kind of check-in. `need`: can't send without it. */
const ASK: Record<string, { label: string; hint: string; need: boolean }> = {
  day_start: { label: 'Note (optional)', hint: 'Plan for the day, or where you are starting from', need: false },
  site_visit_in: { label: 'Which client, and what for?', hint: 'Mr Rao, 3BHK site visit at Tower B', need: true },
  site_visit_out: { label: 'What happened?', hint: 'Liked the 12th floor, wants a price on Saturday', need: true },
  meeting: { label: 'Who did you meet, and what about?', hint: 'Mrs Shah at her office, payment plan for unit 1204', need: true },
  adhoc: { label: 'Note (optional)', hint: 'Where you are and why', need: false },
  day_end: { label: 'Note (optional)', hint: 'How the day went', need: false },
};

const STATUS: Record<string, string> = {
  present: 'Present', half_day: 'Half day', absent: 'Absent', leave: 'On leave', holiday: 'Holiday', weekly_off: 'Day off',
  worked_off: 'Working on a day off', paid_off: 'Paid day off', not_yet: 'Not started yet', upcoming: '', not_joined: '',
};

/** Front camera only: there is deliberately no gallery picker, so an old
 *  photo can't be submitted. Android reports mock-location apps. */
export default function CheckIn({ onSaved }: { onSaved: () => void }) {
  const [perm, requestPerm] = useCameraPermissions();
  const cam = useRef<CameraView>(null);
  const [type, setType] = useState<string>('day_start');
  const [kind, setKind] = useState<Kind | null>(null);
  const [note, setNote] = useState('');
  const [photo, setPhoto] = useState<{ uri: string; at: string } | null>(null);
  const [pos, setPos] = useState<Location.LocationObject | null>(null);
  const [geoErr, setGeoErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [mine, setMine] = useState<Mine | null>(null);
  const [leave, setLeave] = useState(false);

  const refresh = useCallback(async () => { const m = await myAttendance(true); if (m) setMine(m); }, []);
  // The copy on the phone first (works with no signal), then the server's.
  useEffect(() => {
    let live = true;
    myAttendance(false).then(m => { if (live && m) setMine(m); }).then(() => myAttendance(true)).then(m => { if (live && m) setMine(m); });
    return () => { live = false; };
  }, []);

  // Starting late or leaving early: the note becomes a "why", and it's needed.
  const why = type === 'custom' ? null : offHours(type, mine?.shift ?? null);
  const ask = type === 'custom'
    ? { label: kind?.note_required ? 'Note' : 'Note (optional)', hint: kind?.note_hint || 'Add a note', need: !!kind?.note_required }
    : why ? { label: why, hint: 'A line is enough', need: true } : ASK[type];
  const noteOk = !ask.need || note.trim().length >= 3;

  function pick(t: string, k: Kind | null = null) { setType(t); setKind(k); }

  async function locate() {
    setGeoErr('');
    const p = await Location.requestForegroundPermissionsAsync();
    if (p.status !== 'granted') { setGeoErr('Location permission is needed to check in.'); return; }
    try { setPos(await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High })); }
    catch { setGeoErr('No GPS fix yet. Step outside or near a window and try again.'); }
  }
  async function snap() {
    const pic = await cam.current?.takePictureAsync({ quality: 0.5 });
    if (pic?.uri) { setPhoto({ uri: pic.uri, at: new Date().toISOString() }); if (!pos) locate(); }
  }
  async function send() {
    if (!photo || !pos) return;
    if (!noteOk) { Alert.alert('Add a note', ask.label); return; }
    setBusy(true);
    try {
      const r = await submitCheckIn(photo.uri, {
        type, lat: String(pos.coords.latitude), lng: String(pos.coords.longitude),
        accuracy_m: String(Math.round(pos.coords.accuracy ?? 9999)), captured_at: photo.at, mock_location: String(!!pos.mocked),
        ...(note.trim() ? { note: note.trim().slice(0, 1000) } : {}), ...(kind ? { kind_id: kind.id } : {}),
      });
      if (r.queued) Alert.alert('Saved on your phone', r.offline
        ? 'No signal right now. It sends automatically when you are back online, with the time you took it.'
        : 'You have signal, but it could not be sent just now. It is saved and will keep retrying, with the time you took it. The banner at the top says why; if it keeps happening, send your admin a screenshot of it.');
      else Alert.alert('Checked in', r.flagged ? 'Sent. Your manager will review it (weak GPS or location flagged).' : 'Your manager has it.');
      setPhoto(null); setPos(null); setNote(''); onSaved(); refresh();
    } catch (e: any) { Alert.alert('Not sent', e.message); } finally { setBusy(false); }
  }

  if (!perm) return <View style={{ flex: 1 }} />;
  if (!perm.granted) return (
    <View style={{ flex: 1 }}><Header title="Check in" />
      <View style={{ padding: 16 }}><Text style={{ marginBottom: 12, color: C.ink2 }}>Check-ins need a selfie from the front camera.</Text>
        <Btn title={perm.canAskAgain ? 'Allow camera' : 'Open settings'} kind="primary" onPress={() => (perm.canAskAgain ? requestPerm() : Linking.openSettings())} /></View></View>
  );
  const acc = pos?.coords.accuracy ? Math.round(pos.coords.accuracy) : null;
  const chip = (key: string, label: string, on: boolean, onPress: () => void) => (
    <Pressable key={key} style={[s.chip, on && s.chipOn]} onPress={onPress} accessibilityRole="button" accessibilityState={{ selected: on }}>
      <Text style={{ color: on ? '#fff' : C.ink }}>{label}</Text></Pressable>);
  const t = mine?.today, m = mine?.month;
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 24 }} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" automaticallyAdjustKeyboardInsets>
      <Header title="Check in" sub="Your location is shared only when you check in." right={<Btn small title="Leave" onPress={() => setLeave(true)} />} />
      {mine?.shift ? (
        <View style={{ marginHorizontal: 16, marginBottom: 10, padding: 12, borderRadius: 8, backgroundColor: C.surface, borderWidth: 1, borderColor: C.line }}>
          <Text style={{ color: C.ink, fontWeight: '600' }}>
            {t ? `${STATUS[t.status] ?? t.status}${t.first_in ? ` since ${clock12(t.first_in)}` : ''}${t.late_min ? `, ${t.late_min} min late` : ''}${t.holiday ? `: ${t.holiday}` : ''}${t.leave ? `: ${t.leave.type}` : ''}` : 'Today'}
          </Text>
          <Text style={{ color: C.ink2, marginTop: 2 }}>Your hours: {clock12(mine.shift.start_time)} to {clock12(mine.shift.end_time)}</Text>
          {m ? <Text style={{ color: C.ink2, marginTop: 2 }}>This month: {m.present} present{m.half_days ? `, ${m.half_days} half` : ''}{m.late ? `, ${m.late} late` : ''}{m.absent ? `, ${m.absent} absent` : ''}{m.leave_paid + m.leave_unpaid ? `, ${m.leave_paid + m.leave_unpaid} leave` : ''}</Text> : null}
        </View>
      ) : null}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 16, marginBottom: 4 }}>
        {TYPES.map(([k, l]) => chip(k, l, type === k, () => pick(k)))}
        {(mine?.kinds ?? []).map(k => chip(k.id, k.name, type === 'custom' && kind?.id === k.id, () => pick('custom', k)))}
      </View>
      <View style={{ paddingHorizontal: 16 }}>
        <Input label={ask.label} value={note} onChangeText={setNote} placeholder={ask.hint} multiline
          style={{ minHeight: 64, paddingTop: 10, textAlignVertical: 'top' }} maxLength={1000} />
      </View>
      <View style={{ marginHorizontal: 16, aspectRatio: 3 / 4, borderRadius: 8, overflow: 'hidden', backgroundColor: C.line }}>
        {photo ? <Image source={{ uri: photo.uri }} style={{ flex: 1 }} /> : <CameraView ref={cam} style={{ flex: 1 }} facing="front" mirror animateShutter />}
      </View>
      <View style={{ padding: 16 }}>
        {geoErr ? <Text style={s.error}>{geoErr}</Text>
          : pos ? <Text style={{ marginBottom: 10, color: pos.mocked || (acc ?? 999) > 100 ? C.brick : C.ink2 }}>
              {pos.mocked ? 'A location-faking app seems to be active. This check-in will be flagged.' : `Location found, accurate to ${acc} m${(acc ?? 0) > 100 ? ' (weak, will be flagged)' : ''}.`}</Text>
          : photo ? <Text style={{ marginBottom: 10, color: C.ink2 }}>Getting your location…</Text> : null}
        {photo && !noteOk ? <Text style={{ marginBottom: 10, color: C.brick }}>Add a note above to send this check-in.</Text> : null}
        {photo ? (
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <View style={{ flex: 1 }}><Btn title="Retake" onPress={() => { setPhoto(null); }} /></View>
            <View style={{ flex: 1 }}><Btn title={busy ? 'Sending…' : 'Send check-in'} kind="primary" disabled={busy || !pos || !noteOk} onPress={send} /></View>
          </View>
        ) : <Btn title="Take selfie" kind="primary" onPress={snap} />}
        {geoErr ? <View style={{ marginTop: 8 }}><Btn title="Try location again" onPress={locate} /></View> : null}
      </View>
      {leave && <LeaveSheet mine={mine} onClose={() => setLeave(false)} onDone={() => { setLeave(false); refresh(); }} />}
    </ScrollView>
  );
}
