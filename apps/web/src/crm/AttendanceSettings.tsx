import { FormEvent, useEffect, useState } from 'react';
import { tenantApi } from '../lib/api';
import { Empty, ErrorState, Field, humanize, Loading, Modal, useLoad, useSubmit, useToast } from '../lib/ui';

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const fmtTime = (hm: string) => { const [h, m] = hm.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`; };
const dayList = (w: number[]) => w.length === 7 ? 'Every day' : w.join('') === '12345' ? 'Mon to Fri' : w.join('') === '123456' ? 'Mon to Sat' : w.map(n => DAYS[n - 1]).join(', ');

/** Working days and hours, leave, holidays, the company's own check-in
 *  types, and how attendance turns into pay. Owner and admins only. */
export default function AttendanceSettings({ readOnly }: { readOnly: boolean }) {
  const st = useLoad<any>(() => tenantApi.get('/attendance/settings'));
  if (st.error) return <ErrorState error={st.error} retry={st.reload} />;
  if (!st.data) return <Loading />;
  const x = st.data;
  return (
    <>
      <Rules x={x} reload={st.reload} readOnly={readOnly} />
      <Shifts x={x} reload={st.reload} readOnly={readOnly} />
      <People x={x} reload={st.reload} readOnly={readOnly} />
      <LeaveTypes x={x} reload={st.reload} readOnly={readOnly} />
      <Holidays x={x} reload={st.reload} readOnly={readOnly} />
      <Kinds x={x} reload={st.reload} readOnly={readOnly} />
    </>
  );
}
type P = { x: any; reload: () => void; readOnly: boolean };

// ---------------------------------------------------------------- rules
function Rules({ x, reload, readOnly }: P) {
  const toast = useToast();
  const [r, setR] = useState(x.rules);
  useEffect(() => setR(x.rules), [x.rules]);
  const { busy, error, run } = useSubmit();
  const paidTypes = x.leave_types.filter((t: any) => t.active);
  async function save(e: FormEvent) {
    e.preventDefault();
    if (await run(() => tenantApi.put('/attendance/settings', { ...r, late_marks_per_half_day: Number(r.late_marks_per_half_day), leave_year_start: Number(r.leave_year_start) }))) { toast('Attendance rules saved'); reload(); }
  }
  const radio = (v: string, label: string, hint: string) => (
    <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', marginBottom: 6 }}>
      <input type="radio" name="unmarked" checked={r.unmarked_day === v} disabled={readOnly} onChange={() => setR({ ...r, unmarked_day: v, unmarked_leave_type: v === 'leave' ? r.unmarked_leave_type ?? paidTypes[0]?.id : null })} />
      <span><b>{label}</b><span className="small muted" style={{ display: 'block' }}>{hint}</span></span></label>);
  return (
    <div className="section">
      <div className="section-head"><h3>Rules</h3></div>
      <form className="panel panel-pad" onSubmit={save}>
        {error && <div className="alert bad">{error.message}</div>}
        <div className="field"><label>A working day with no check-in and no leave counts as</label>
          {radio('absent', 'Absent', 'Costs a day\'s pay.')}
          {radio('paid_off', 'A paid day off', 'For teams who don\'t check in every day, such as office staff.')}
          {radio('leave', 'Leave', 'Taken from a leave type below; once that runs out, absent.')}
          {r.unmarked_day === 'leave' && <select className="input" style={{ maxWidth: 280, marginTop: 4 }} value={r.unmarked_leave_type ?? ''} disabled={readOnly}
            onChange={e => setR({ ...r, unmarked_leave_type: e.target.value })}>{paidTypes.map((t: any) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>}
          <span className="hint">Weekly offs (from each shift) and holidays below are never counted against anyone when they don't check in.</span>
        </div>
        <div className="row" style={{ flexWrap: 'wrap' }}>
          <Field label="Late marks that cost half a day" hint="0 = being late never costs pay">
            <input className="input num" type="number" min={0} max={31} value={r.late_marks_per_half_day} disabled={readOnly} onChange={e => setR({ ...r, late_marks_per_half_day: e.target.value })} /></Field>
          <Field label="Started the day but never ended it" hint="Forgot to check out">
            <select className="input" value={r.missing_day_end} disabled={readOnly} onChange={e => setR({ ...r, missing_day_end: e.target.value })}>
              <option value="present">Count as present</option><option value="half_day">Count as half day</option></select></Field>
        </div>
        <div className="row" style={{ flexWrap: 'wrap' }}>
          <Field label="One day's pay is the monthly salary divided by">
            <select className="input" value={r.salary_basis} disabled={readOnly} onChange={e => setR({ ...r, salary_basis: e.target.value })}>
              <option value="calendar_days">Days in that month (28 to 31)</option><option value="working_days">Working days in that month</option><option value="fixed_30">30, every month</option></select></Field>
          <Field label="Yearly leave allowances restart in">
            <select className="input" value={r.leave_year_start} disabled={readOnly} onChange={e => setR({ ...r, leave_year_start: e.target.value })}>
              {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}{i === 0 ? ' (calendar year)' : i === 3 ? ' (financial year)' : ''}</option>)}</select></Field>
        </div>
        {!readOnly && <button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save rules'}</button>}
      </form>
    </div>
  );
}

// ---------------------------------------------------------------- shifts
function Shifts({ x, reload, readOnly }: P) {
  const toast = useToast();
  const [edit, setEdit] = useState<any | null>(null);
  async function drop(s: any) {
    if (!confirm(`Remove "${s.name}"? ${s.people ? `${s.people} people on it go back to the default shift.` : ''}`)) return;
    try { await tenantApi.del(`/attendance/shifts/${s.id}`); toast('Shift removed'); reload(); } catch (e: any) { toast(e.message, true); }
  }
  return (
    <div className="section">
      <div className="section-head"><h3>Working days and hours</h3>{!readOnly && <button className="btn sm" onClick={() => setEdit({})}>Add a shift</button>}</div>
      <p className="muted small" style={{ marginBottom: 10 }}>Everyone is on the default shift unless you put them on another one under People.</p>
      <div className="table-wrap"><table>
        <thead><tr><th>Shift</th><th>Days</th><th>Hours</th><th>Late after</th><th>Half day if</th><th className="right">People</th><th /></tr></thead>
        <tbody>{x.shifts.map((s: any) => (
          <tr key={s.id}>
            <td><b>{s.name}</b>{s.is_default && <span className="chip act" style={{ marginLeft: 6 }}>Default</span>}</td>
            <td>{dayList(s.work_days)}</td>
            <td className="num" style={{ whiteSpace: 'nowrap' }}>{fmtTime(s.start_time)} to {fmtTime(s.end_time)}</td>
            <td className="num">{s.grace_min} min</td>
            <td className="small">in {s.half_day_after_min} min late, or under {s.min_hours_full} h</td>
            <td className="right num">{s.is_default ? <span className="faint">everyone else</span> : s.people}</td>
            <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{!readOnly && <><button className="btn sm" onClick={() => setEdit(s)}>Edit</button>{!s.is_default && <> <button className="btn sm" onClick={() => drop(s)}>Remove</button></>}</>}</td>
          </tr>))}</tbody>
      </table></div>
      {edit && <ShiftForm s={edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); reload(); }} />}
    </div>
  );
}

function ShiftForm({ s, onClose, onSaved }: { s: any; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({ name: s.name ?? '', work_days: s.work_days ?? [1, 2, 3, 4, 5, 6], start_time: s.start_time ?? '09:30', end_time: s.end_time ?? '18:30',
    grace_min: s.grace_min ?? 15, half_day_after_min: s.half_day_after_min ?? 120, min_hours_full: s.min_hours_full ?? 8, min_hours_half: s.min_hours_half ?? 4, is_default: !!s.is_default });
  const { busy, error, run } = useSubmit();
  const num = (k: string) => (e: any) => setF({ ...f, [k]: e.target.value === '' ? '' : Number(e.target.value) });
  async function submit(e: FormEvent) {
    e.preventDefault();
    const body = { ...f, work_days: [...f.work_days].sort() };
    if (await run(() => (s.id ? tenantApi.patch(`/attendance/shifts/${s.id}`, body) : tenantApi.post('/attendance/shifts', body)))) { toast('Shift saved'); onSaved(); }
  }
  return (
    <Modal title={s.id ? `Edit ${s.name}` : 'Add a shift'} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" form="shift" disabled={busy}>Save</button></>}>
      <form id="shift" onSubmit={submit}>
        {error && <div className="alert bad">{error.message}</div>}
        <Field label="Name" error={error?.field('name')}><input className="input" value={f.name} onChange={e => setF({ ...f, name: e.target.value })} placeholder="Site staff, Sunday-Friday" autoFocus required /></Field>
        <div className="field"><label>Working days</label><div className="check-list">{DAYS.map((d, i) => (
          <label key={d}><input type="checkbox" checked={f.work_days.includes(i + 1)} onChange={e => setF({ ...f, work_days: e.target.checked ? [...f.work_days, i + 1] : f.work_days.filter((n: number) => n !== i + 1) })} />{d}</label>))}</div>
          <span className="hint">The other days are weekly offs: no check-in needed, no pay lost.</span></div>
        <div className="row">
          <Field label="Day starts"><input className="input" type="time" value={f.start_time} onChange={e => setF({ ...f, start_time: e.target.value })} required /></Field>
          <Field label="Day ends" error={error?.field('end_time')}><input className="input" type="time" value={f.end_time} onChange={e => setF({ ...f, end_time: e.target.value })} required /></Field>
        </div>
        <div className="row">
          <Field label="Late after (minutes)" hint="Grace after the start time"><input className="input num" type="number" min={0} max={240} value={f.grace_min} onChange={num('grace_min')} /></Field>
          <Field label="Half day if this late (minutes)"><input className="input num" type="number" min={0} max={720} value={f.half_day_after_min} onChange={num('half_day_after_min')} /></Field>
        </div>
        <div className="row">
          <Field label="Hours for a full day"><input className="input num" type="number" step="0.5" min={0} max={24} value={f.min_hours_full} onChange={num('min_hours_full')} /></Field>
          <Field label="Hours for a half day" error={error?.field('min_hours_half')}><input className="input num" type="number" step="0.5" min={0} max={24} value={f.min_hours_half} onChange={num('min_hours_half')} /></Field>
        </div>
        <p className="small faint" style={{ marginTop: -6 }}>Hours run from "Start my day" to "End my day". Fewer than a full day's hours makes it a half day.</p>
        {!s.is_default && <label className="small" style={{ display: 'flex', gap: 8 }}><input type="checkbox" checked={f.is_default} onChange={e => setF({ ...f, is_default: e.target.checked })} /> Make this the default shift</label>}
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- people
function People({ x, reload, readOnly }: P) {
  const toast = useToast();
  async function set(id: string, body: any) {
    try { await tenantApi.patch(`/attendance/people/${id}`, body); toast('Saved'); reload(); } catch (e: any) { toast(e.message, true); }
  }
  if (!x.staff.length) return null;
  const def = x.shifts.find((s: any) => s.is_default);
  return (
    <div className="section">
      <div className="section-head"><h3>People</h3></div>
      <p className="muted small" style={{ marginBottom: 10 }}>Shift and joining date for each person. Days before someone joined aren't counted. Salaries are set on Attendance &gt; Pay.</p>
      <div className="table-wrap"><table>
        <thead><tr><th>Person</th><th>Shift</th><th>Joined on</th></tr></thead>
        <tbody>{x.staff.map((u: any) => (
          <tr key={u.id}>
            <td><b>{u.name}</b><span className="sub">{humanize(u.role)}</span></td>
            <td><select className="input" style={{ maxWidth: 240 }} value={u.shift_id ?? ''} disabled={readOnly} onChange={e => set(u.id, { shift_id: e.target.value || null })}>
              <option value="">{def ? `${def.name} (default)` : 'Default'}</option>
              {x.shifts.filter((s: any) => !s.is_default).map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></td>
            <td><input className="input" type="date" style={{ maxWidth: 170 }} defaultValue={u.joined_on ?? u.created_on} disabled={readOnly}
              onBlur={e => e.target.value && e.target.value !== (u.joined_on ?? u.created_on) && set(u.id, { joined_on: e.target.value })} /></td>
          </tr>))}</tbody>
      </table></div>
    </div>
  );
}

// ---------------------------------------------------------------- leave types
function LeaveTypes({ x, reload, readOnly }: P) {
  const [edit, setEdit] = useState<any | null>(null);
  const toast = useToast();
  async function toggle(t: any) {
    try { await tenantApi.patch(`/attendance/leave-types/${t.id}`, { name: t.name, paid: t.paid, quota_days: t.quota_days, quota_period: t.quota_period, active: !t.active }); reload(); }
    catch (e: any) { toast(e.message, true); }
  }
  return (
    <div className="section">
      <div className="section-head"><h3>Leave</h3>{!readOnly && <button className="btn sm" onClick={() => setEdit({})}>Add a leave type</button>}</div>
      <p className="muted small" style={{ marginBottom: 10 }}>Paid leave past its allowance becomes unpaid automatically.</p>
      <div className="table-wrap"><table>
        <thead><tr><th>Type</th><th>Paid</th><th>Allowance</th><th /></tr></thead>
        <tbody>{x.leave_types.map((t: any) => (
          <tr key={t.id} style={t.active ? undefined : { opacity: 0.55 }}>
            <td><b>{t.name}</b>{!t.active && <span className="sub">switched off</span>}</td>
            <td>{t.paid ? 'Paid' : 'Unpaid'}</td>
            <td>{!t.paid ? '—' : t.quota_period === 'none' ? 'No limit' : `${t.quota_days} day${t.quota_days === 1 ? '' : 's'} a ${t.quota_period}`}</td>
            <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{!readOnly && <><button className="btn sm" onClick={() => setEdit(t)}>Edit</button> <button className="btn sm" onClick={() => toggle(t)}>{t.active ? 'Switch off' : 'Switch on'}</button></>}</td>
          </tr>))}</tbody>
      </table></div>
      {edit && <LeaveTypeForm t={edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); reload(); }} />}
    </div>
  );
}
function LeaveTypeForm({ t, onClose, onSaved }: { t: any; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ name: t.name ?? '', paid: t.paid ?? true, quota_days: t.quota_days ?? 1, quota_period: t.quota_period ?? 'month' });
  const { busy, error, run } = useSubmit();
  async function submit(e: FormEvent) {
    e.preventDefault();
    const body = { ...f, quota_days: Number(f.quota_days) || 0 };
    if (await run(() => (t.id ? tenantApi.patch(`/attendance/leave-types/${t.id}`, body) : tenantApi.post('/attendance/leave-types', body)))) onSaved();
  }
  return (
    <Modal title={t.id ? `Edit ${t.name}` : 'Add a leave type'} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" form="lt" disabled={busy}>Save</button></>}>
      <form id="lt" onSubmit={submit}>
        {error && <div className="alert bad">{error.message}</div>}
        <Field label="Name"><input className="input" value={f.name} onChange={e => setF({ ...f, name: e.target.value })} placeholder="Earned leave" autoFocus required /></Field>
        <label className="small" style={{ display: 'flex', gap: 8, marginBottom: 12 }}><input type="checkbox" checked={f.paid} onChange={e => setF({ ...f, paid: e.target.checked })} /> Paid leave</label>
        {f.paid && <div className="row">
          <Field label="Allowance (days)"><input className="input num" type="number" step="0.5" min={0} max={366} value={f.quota_days} disabled={f.quota_period === 'none'} onChange={e => setF({ ...f, quota_days: e.target.value as any })} /></Field>
          <Field label="Per"><select className="input" value={f.quota_period} onChange={e => setF({ ...f, quota_period: e.target.value })}>
            <option value="month">Month</option><option value="year">Leave year</option><option value="none">No limit</option></select></Field>
        </div>}
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- holidays
const NATIONAL = (y: number) => [{ day: `${y}-01-26`, name: 'Republic Day' }, { day: `${y}-08-15`, name: 'Independence Day' }, { day: `${y}-10-02`, name: 'Gandhi Jayanti' }];
function Holidays({ x, reload, readOnly }: P) {
  const toast = useToast();
  const [day, setDay] = useState(''); const [name, setName] = useState('');
  const year = new Date().getFullYear();
  const [show, setShow] = useState(year);
  async function add(list: { day: string; name: string }[]) {
    try { const r = await tenantApi.post<any>('/attendance/holidays', { holidays: list }); toast(r.added ? `${r.added} holiday${r.added === 1 ? '' : 's'} added` : 'Already on the list'); setDay(''); setName(''); reload(); }
    catch (e: any) { toast(e.message, true); }
  }
  async function drop(id: string) { try { await tenantApi.del(`/attendance/holidays/${id}`); reload(); } catch (e: any) { toast(e.message, true); } }
  const list = x.holidays.filter((h: any) => h.day.startsWith(String(show)));
  return (
    <div className="section">
      <div className="section-head"><h3>Holidays</h3>
        <div className="row" style={{ flex: 'none', gap: 6 }}>{[year - 1, year, year + 1].map(y => <button key={y} className={`btn sm ${show === y ? 'primary' : ''}`} onClick={() => setShow(y)}>{y}</button>)}</div></div>
      <p className="muted small" style={{ marginBottom: 10 }}>Company holidays for everyone. Nobody needs to check in, and nobody loses pay. Someone who works anyway shows as "worked day off".</p>
      {!readOnly && <form className="toolbar" onSubmit={e => { e.preventDefault(); if (day && name.trim()) add([{ day, name: name.trim() }]); }}>
        <input className="input" type="date" value={day} onChange={e => setDay(e.target.value)} aria-label="Date" style={{ minWidth: 0 }} required />
        <input className="input" value={name} onChange={e => setName(e.target.value)} placeholder="Diwali" aria-label="Holiday name" required />
        <button className="btn primary sm" disabled={!day || !name.trim()}>Add</button>
        <button type="button" className="btn sm" onClick={() => add(NATIONAL(show))}>Add national holidays for {show}</button>
      </form>}
      <div className="panel">{!list.length ? <Empty title={`No holidays in ${show} yet`}>Add festival dates your company observes.</Empty> : list.map((h: any) => (
        <div key={h.id} className="list-item">
          <div className="when" style={{ width: 110 }}>{new Date(`${h.day}T00:00:00`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}</div>
          <div className="grow">{h.name}</div>
          {!readOnly && <button className="btn ghost sm" onClick={() => drop(h.id)} aria-label={`Remove ${h.name}`}>✕</button>}
        </div>))}</div>
    </div>
  );
}

// ---------------------------------------------------------------- check-in types
function Kinds({ x, reload, readOnly }: P) {
  const toast = useToast();
  const [f, setF] = useState({ name: '', note_hint: '', note_required: false });
  async function add(e: FormEvent) {
    e.preventDefault();
    try { await tenantApi.post('/attendance/kinds', f); toast('Check-in type added'); setF({ name: '', note_hint: '', note_required: false }); reload(); }
    catch (err: any) { toast(err.message, true); }
  }
  async function toggle(k: any) {
    try { await tenantApi.patch(`/attendance/kinds/${k.id}`, { name: k.name, note_hint: k.note_hint, note_required: k.note_required, active: !k.active }); reload(); }
    catch (err: any) { toast(err.message, true); }
  }
  return (
    <div className="section">
      <div className="section-head"><h3>Your own check-in types</h3></div>
      <p className="muted small" style={{ marginBottom: 10 }}>Shown next to Start my day, Arrived at site and the others, on the phone and here. For example: Commute to office, Bank visit, Lunch break.</p>
      {!readOnly && <form className="toolbar" onSubmit={add}>
        <input className="input" value={f.name} onChange={e => setF({ ...f, name: e.target.value })} placeholder="Commute to office" aria-label="Name" maxLength={40} required />
        <input className="input" value={f.note_hint} onChange={e => setF({ ...f, note_hint: e.target.value })} placeholder="What to write, e.g. From where?" aria-label="Note hint" maxLength={120} />
        <label className="small" style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" checked={f.note_required} onChange={e => setF({ ...f, note_required: e.target.checked })} /> Note required</label>
        <button className="btn primary sm" disabled={!f.name.trim()}>Add</button>
      </form>}
      <div className="panel">{!x.kinds.length ? <Empty title="None yet">The built-in types cover most days. Add one for anything else your team does daily.</Empty> : x.kinds.map((k: any) => (
        <div key={k.id} className="list-item" style={k.active ? undefined : { opacity: 0.55 }}>
          <div className="grow"><b>{k.name}</b>{k.note_hint && <span className="small muted"> · note: {k.note_hint}{k.note_required ? ' (required)' : ''}</span>}</div>
          {!readOnly && <button className="btn sm" onClick={() => toggle(k)}>{k.active ? 'Switch off' : 'Switch on'}</button>}
        </div>))}</div>
    </div>
  );
}
