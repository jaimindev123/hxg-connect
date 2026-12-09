import { FormEvent, useMemo, useState } from 'react';
import { tenantApi } from '../lib/api';
import { Empty, ErrorState, Field, humanize, inr, Loading, Modal, useLoad, useSubmit, useToast } from '../lib/ui';
import { isManager, useMe } from './App';

// ---------------------------------------------------------------- shared
const DAY: Record<string, [string, string]> = {
  present: ['Present', 'ok'], half_day: ['Half day', 'warn'], absent: ['Absent', 'bad'], leave: ['Leave', 'act'],
  holiday: ['Holiday', ''], weekly_off: ['Day off', ''], worked_off: ['Worked day off', 'ok'], paid_off: ['Paid day off', ''],
  not_yet: ['Not in yet', 'warn'], upcoming: ['', ''], not_joined: ['Not joined', ''],
};
const FLAG: Record<string, string> = { very_late: 'Very late', short_hours: 'Short hours', no_day_end: 'Didn\'t end the day', over_quota: 'Over leave allowance' };
const TYPE: Record<string, string> = { day_start: 'Started day', day_end: 'Ended day', site_visit_in: 'Arrived at site', site_visit_out: 'Left site', meeting: 'Client meeting', adhoc: 'Location' };

const istToday = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const d = (y: number, m: number, dd: number) => new Date(Date.UTC(y, m, dd)).toISOString().slice(0, 10);
function preset(p: string, yearStart = 1): [string, string] {
  const t = istToday(), now = new Date(`${t}T00:00:00Z`), y = now.getUTCFullYear(), m = now.getUTCMonth();
  if (p === 'today') return [t, t];
  if (p === 'week') { const back = (now.getUTCDay() + 6) % 7; return [d(y, m, now.getUTCDate() - back), t]; }
  if (p === 'last_month') return [d(y, m - 1, 1), d(y, m, 0)];
  if (p === 'year') { const s = m + 1 >= yearStart ? d(y, yearStart - 1, 1) : d(y - 1, yearStart - 1, 1); return [s, t]; }
  return [d(y, m, 1), t];
}
const PRESETS = [['today', 'Today'], ['week', 'This week'], ['month', 'This month'], ['last_month', 'Last month'], ['year', 'This leave year']] as const;
const fmtDay = (v: string) => new Date(`${v}T00:00:00`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
const fmtTime = (hm?: string) => { if (!hm) return '—'; const [h, m] = hm.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`; };
/** 9.17 hours → "9h 10m" */
const hrs = (h?: number | null) => { if (!h) return '—'; const m = Math.round(h * 60); return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`; };
const Chip = ({ s }: { s: string }) => { const [l, c] = DAY[s] ?? [humanize(s), '']; return l ? <span className={`chip ${c}`}>{l}</span> : <span className="faint">—</span>; };

function csv(name: string, head: string[], rows: (string | number | null | undefined)[][]) {
  const q = (v: any) => { const t = v == null ? '' : String(v); const safe = /^[=+\-@]/.test(t) ? `'${t}` : t; return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe; };
  const blob = new Blob(['﻿' + [head, ...rows].map(r => r.map(q).join(',')).join('\n')], { type: 'text/csv' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// ---------------------------------------------------------------- page
export default function Attendance() {
  const { me } = useMe();
  const role = me.user.role;
  const manager = isManager(role) || role === 'finance' || !!me.support_session;
  const payRole = ['owner', 'admin', 'finance'].includes(role);
  const tabs = [...(manager ? [['team', 'Team']] : []), ...(role !== 'owner' ? [['mine', 'My attendance']] : []), ['leave', manager ? 'Leave requests' : 'My leave'], ...(payRole ? [['pay', 'Pay']] : [])] as [string, string][];
  const [tab, setTab] = useState(tabs[0][0]);
  if (!me.features.field_tracking) return (
    <div className="panel"><Empty title="Attendance isn't in your plan">Attendance is worked out from selfie check-ins, which come with the Growth plan and above.</Empty></div>
  );
  return (
    <>
      <div className="page-head"><div className="grow"><h1>Attendance</h1>
        <p>Worked out from check-ins: the first "Start my day" is arrival, the last "End my day" is when they left. Rules are in Settings.</p></div></div>
      <div className="tabs">{tabs.map(([k, l]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>)}</div>
      {tab === 'team' ? <Team /> : tab === 'mine' ? <Person id={me.user.id} self /> : tab === 'leave' ? <Leave manager={manager && role !== 'finance'} /> : <Pay />}
    </>
  );
}

// ---------------------------------------------------------------- team summary
function Team() {
  const rules = useLoad<any>(() => tenantApi.get('/attendance/settings'));
  const [p, setP] = useState('month');
  const [range, setRange] = useState<[string, string]>(preset('month'));
  const [open, setOpen] = useState<string | null>(null);
  const sum = useLoad<any>(() => tenantApi.get(`/attendance/summary?from=${range[0]}&to=${range[1]}`), [range[0], range[1]]);
  const choose = (k: string) => { setP(k); setRange(preset(k, rules.data?.rules.leave_year_start ?? 1)); };
  const rows: any[] = sum.data?.people ?? [];

  function download() {
    csv(`attendance-${range[0]}-to-${range[1]}.csv`,
      ['Name', 'Role', 'Shift', 'Working days', 'Present', 'Half days', 'Late', 'Very late', 'Left early', 'Absent', 'Paid leave', 'Unpaid leave', 'Paid days off', 'Holidays', 'Days off', 'Worked on day off', 'Day not ended', 'Average arrival', 'Hours'],
      rows.map(r => [r.name, humanize(r.role), r.shift, r.scheduled, r.present, r.half_days, r.late, r.very_late, r.early_leave, r.absent, r.leave_paid, r.leave_unpaid, r.paid_off, r.holidays, r.weekly_offs, r.worked_off, r.no_day_end, r.avg_in ?? '', r.hours]));
  }

  return (
    <>
      <div className="toolbar">
        {PRESETS.map(([k, l]) => <button key={k} className={`btn sm ${p === k ? 'primary' : ''}`} onClick={() => choose(k)}>{l}</button>)}
        <input className="input" type="date" value={range[0]} max={range[1]} onChange={e => { setP(''); setRange([e.target.value, range[1]]); }} aria-label="From" style={{ minWidth: 0 }} />
        <input className="input" type="date" value={range[1]} min={range[0]} onChange={e => { setP(''); setRange([range[0], e.target.value]); }} aria-label="To" style={{ minWidth: 0 }} />
        <span className="grow" style={{ flex: 1 }} />
        <button className="btn sm" onClick={download} disabled={!rows.length}>Download CSV</button>
      </div>
      {sum.error ? <ErrorState error={sum.error} retry={sum.reload} /> : !sum.data ? <Loading /> : !rows.length ? <div className="panel"><Empty title="Nobody to show">Invite your team on the Team page.</Empty></div> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Person</th>{range[0] <= istToday() && istToday() <= range[1] && <th>Today</th>}<th className="right">Present</th><th className="right">Late</th>
              <th className="right">Half days</th><th className="right">Absent</th><th className="right">Leave</th><th className="right">Off / holiday</th><th className="right">Avg arrival</th><th className="right">Hours</th></tr></thead>
            <tbody>{rows.map(r => (
              <tr key={r.id} onClick={() => setOpen(r.id)} style={{ cursor: 'pointer' }} tabIndex={0} onKeyDown={e => e.key === 'Enter' && setOpen(r.id)}>
                <td style={{ minWidth: 150 }}><b>{r.name}</b><span className="sub">{humanize(r.role)}, {r.shift}</span></td>
                {range[0] <= istToday() && istToday() <= range[1] && <td>{r.today ? <Chip s={r.today} /> : '—'}</td>}
                <td className="right num">{r.present}<span className="faint"> / {r.scheduled}</span></td>
                <td className="right num">{r.late || '—'}{r.very_late ? <span className="sub">{r.very_late} very late</span> : null}</td>
                <td className="right num">{r.half_days || '—'}</td>
                <td className="right num">{r.absent ? <b>{r.absent}</b> : '—'}</td>
                <td className="right num">{r.leave_paid + r.leave_unpaid || '—'}{r.leave_unpaid ? <span className="sub">{r.leave_unpaid} unpaid</span> : null}</td>
                <td className="right num">{r.weekly_offs + r.holidays + r.paid_off || '—'}{r.worked_off ? <span className="sub">worked {r.worked_off}</span> : null}</td>
                <td className="right num">{fmtTime(r.avg_in)}</td>
                <td className="right num" style={{ whiteSpace: 'nowrap' }}>{hrs(r.hours)}{r.no_day_end ? <span className="sub">{r.no_day_end} not ended</span> : null}</td>
              </tr>))}
            </tbody>
          </table>
        </div>
      )}
      <p className="small faint" style={{ marginTop: 8 }}>Click a person for their days, check-ins and notes.</p>
      {open && <Modal wide title={rows.find(r => r.id === open)?.name ?? 'Attendance'} onClose={() => setOpen(null)}><Person id={open} from={range[0]} to={range[1]} /></Modal>}
    </>
  );
}

// ---------------------------------------------------------------- one person
function Person({ id, self, from, to }: { id: string; self?: boolean; from?: string; to?: string }) {
  const [range, setRange] = useState<[string, string]>(from && to ? [from, to] : preset('month'));
  const [p, setP] = useState(from ? '' : 'month');
  const v = useLoad<any>(() => tenantApi.get(`/attendance/people/${id}/days?from=${range[0]}&to=${range[1]}`), [id, range[0], range[1]]);
  const [asking, setAsking] = useState(false);
  if (v.error) return <ErrorState error={v.error} retry={v.reload} />;
  const x = v.data;
  return (
    <>
      <div className="toolbar">
        {PRESETS.filter(([k]) => k !== 'year').map(([k, l]) => <button key={k} className={`btn sm ${p === k ? 'primary' : ''}`} onClick={() => { setP(k); setRange(preset(k)); }}>{l}</button>)}
        <input className="input" type="date" value={range[0]} max={range[1]} onChange={e => { setP(''); setRange([e.target.value, range[1]]); }} aria-label="From" style={{ minWidth: 0 }} />
        <input className="input" type="date" value={range[1]} min={range[0]} onChange={e => { setP(''); setRange([range[0], e.target.value]); }} aria-label="To" style={{ minWidth: 0 }} />
        {self && <><span style={{ flex: 1 }} /><button className="btn sm primary" onClick={() => setAsking(true)}>Apply for leave</button></>}
      </div>
      {!x ? <Loading /> : <>
        <p className="muted small" style={{ marginTop: -4 }}>{x.shift.name}: {fmtTime(x.shift.start_time)} to {fmtTime(x.shift.end_time)}, {x.shift.work_days.map((n: number) => 'MTWTFSS'[n - 1]).join(' ')}</p>
        <div className="stat-row">
          {[['Present', x.totals.present], ['Late', x.totals.late], ['Half days', x.totals.half_days], ['Absent', x.totals.absent],
            ['Leave', x.totals.leave_paid + x.totals.leave_unpaid], ['Avg arrival', fmtTime(x.totals.avg_in)], ['Hours', hrs(x.totals.hours)]].map(([l, n]) => (
            <div key={l as string} className="panel"><span className="small muted">{l}</span><b>{n === 0 ? 0 : n || '—'}</b></div>))}
        </div>
        {x.balances.some((b: any) => b.quota != null) && <p className="small" style={{ marginBottom: 12 }}>Leave left: {x.balances.filter((b: any) => b.quota != null).map((b: any) => `${b.name} ${b.left} of ${b.quota} this ${b.period}`).join(' · ')}</p>}
        <div className="table-wrap">
          <table>
            <thead><tr><th>Day</th><th>Status</th><th>In</th><th>Out</th><th className="right">Hours</th><th>Check-ins and notes</th></tr></thead>
            <tbody>{x.days.filter((dd: any) => dd.status !== 'upcoming' || dd.leave || dd.holiday).map((dd: any) => (
              <tr key={dd.date}>
                <td style={{ whiteSpace: 'nowrap' }}>{fmtDay(dd.date)}</td>
                <td><Chip s={dd.status} />{dd.holiday && <span className="sub">{dd.holiday}</span>}{dd.leave && <span className="sub">{dd.leave.type}{dd.leave.days === 0.5 ? ', half' : ''}{dd.leave.paid ? '' : ', unpaid'}{dd.leave.auto ? ' (unmarked)' : ''}</span>}
                  {dd.flags.length > 0 && <span className="sub overdue-text">{dd.flags.map((f: string) => FLAG[f] ?? f).join(', ')}</span>}</td>
                <td className="num" style={{ whiteSpace: 'nowrap' }}>{fmtTime(dd.first_in)}{dd.late_min ? <span className="sub overdue-text">{dd.late_min} min late</span> : null}</td>
                <td className="num" style={{ whiteSpace: 'nowrap' }}>{fmtTime(dd.last_out)}{dd.early_min ? <span className="sub overdue-text">{dd.early_min} min early</span> : null}</td>
                <td className="right num" style={{ whiteSpace: 'nowrap' }}>{hrs(dd.hours)}</td>
                <td style={{ minWidth: 220 }}>{dd.entries.map((c: any) => (
                  <div key={c.id} className="small" style={{ marginBottom: 4 }}>
                    <b className="num">{new Date(c.captured_at).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}</b> {c.type === 'custom' ? c.kind_name : TYPE[c.type] ?? humanize(c.type)}
                    {c.lead_name && <span className="muted">, {c.lead_name}</span>}{c.status === 'rejected' && <span className="chip bad" style={{ marginLeft: 4 }}>Rejected</span>}
                    {c.note && <div className="muted">“{c.note}”</div>}
                  </div>))}</td>
              </tr>))}
            </tbody>
          </table>
        </div>
      </>}
      {asking && <AskLeave onClose={() => setAsking(false)} onDone={() => { setAsking(false); v.reload(); }} />}
    </>
  );
}

// ---------------------------------------------------------------- leave
function AskLeave({ onClose, onDone, forOthers }: { onClose: () => void; onDone: () => void; forOthers?: boolean }) {
  const toast = useToast();
  const st = useLoad<any>(() => tenantApi.get('/attendance/settings'));
  const team = useLoad<any>(() => (forOthers ? tenantApi.get(`/attendance/summary?from=${istToday()}&to=${istToday()}`) : Promise.resolve(null)));
  const [f, setF] = useState({ user_id: '', leave_type_id: '', from_date: istToday(), to_date: istToday(), half_day: false, reason: '' });
  const { busy, error, run } = useSubmit();
  const types = (st.data?.leave_types ?? []).filter((t: any) => t.active);
  async function submit(e: FormEvent) {
    e.preventDefault();
    const r = await run(() => tenantApi.post<any>('/attendance/leaves', { ...f, leave_type_id: f.leave_type_id || types[0]?.id, user_id: forOthers ? f.user_id : undefined, reason: f.reason || undefined }));
    if (r) { toast(r.status === 'approved' ? `Recorded: ${r.days} day${r.days === 1 ? '' : 's'}` : `Requested: ${r.days} working day${r.days === 1 ? '' : 's'}. Your manager will approve it.`); onDone(); }
  }
  return (
    <Modal title={forOthers ? 'Record leave' : 'Apply for leave'} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" form="lv" disabled={busy || (forOthers && !f.user_id)}>{forOthers ? 'Record' : 'Ask for leave'}</button></>}>
      <form id="lv" onSubmit={submit}>
        {error && <div className="alert bad">{error.message}</div>}
        {forOthers && <Field label="Person"><select className="input" value={f.user_id} onChange={e => setF({ ...f, user_id: e.target.value })} required>
          <option value="">Choose…</option>{(team.data?.people ?? []).map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>}
        <Field label="Type"><select className="input" value={f.leave_type_id || types[0]?.id || ''} onChange={e => setF({ ...f, leave_type_id: e.target.value })}>
          {types.map((t: any) => <option key={t.id} value={t.id}>{t.name}{t.paid ? (t.quota_period === 'none' ? '' : ` (${t.quota_days} a ${t.quota_period})`) : ' (unpaid)'}</option>)}</select></Field>
        <div className="row">
          <Field label="From"><input className="input" type="date" value={f.from_date} onChange={e => setF({ ...f, from_date: e.target.value, to_date: e.target.value > f.to_date ? e.target.value : f.to_date })} /></Field>
          <Field label="To" error={error?.field('to_date')}><input className="input" type="date" value={f.to_date} min={f.from_date} onChange={e => setF({ ...f, to_date: e.target.value })} /></Field>
        </div>
        {f.from_date === f.to_date && <label className="small" style={{ display: 'flex', gap: 8, marginBottom: 12 }}><input type="checkbox" checked={f.half_day} onChange={e => setF({ ...f, half_day: e.target.checked })} /> Half day</label>}
        <Field label="Reason (optional)"><textarea className="input" rows={2} maxLength={500} value={f.reason} onChange={e => setF({ ...f, reason: e.target.value })} /></Field>
        <p className="small faint">Days off and holidays in between aren't counted.{forOthers ? ' Leave you record is approved straight away.' : ''}</p>
      </form>
    </Modal>
  );
}

function Leave({ manager }: { manager: boolean }) {
  const toast = useToast();
  const { me } = useMe();
  const [status, setStatus] = useState('pending');
  const list = useLoad<any[]>(() => tenantApi.get(`/attendance/leaves${manager ? (status ? `?status=${status}` : '') : '?mine=1'}`), [status, manager]);
  const [adding, setAdding] = useState<'self' | 'other' | null>(null);
  async function act(id: string, path: string, body?: any) {
    try { await tenantApi.post(`/attendance/leaves/${id}/${path}`, body); toast(path === 'cancel' ? 'Cancelled' : body.decision === 'approved' ? 'Approved' : 'Not approved'); list.reload(); }
    catch (e: any) { toast(e.message, true); }
  }
  async function reject(id: string) {
    const note = prompt('Why not? (optional, they will see this)') ?? undefined;
    if (note === undefined) return;
    act(id, 'decide', { decision: 'rejected', note: note || undefined });
  }
  return (
    <>
      <div className="toolbar">
        {manager && [['pending', 'Waiting'], ['approved', 'Approved'], ['rejected', 'Not approved'], ['', 'All']].map(([k, l]) =>
          <button key={k} className={`btn sm ${status === k ? 'primary' : ''}`} onClick={() => setStatus(k)}>{l}</button>)}
        <span style={{ flex: 1 }} />
        <button className="btn sm" onClick={() => setAdding('self')}>Apply for leave</button>
        {manager && <button className="btn sm primary" onClick={() => setAdding('other')}>Record leave for someone</button>}
      </div>
      {list.error ? <ErrorState error={list.error} retry={list.reload} /> : !list.data ? <Loading /> : !list.data.length ? <div className="panel"><Empty title={status === 'pending' && manager ? 'Nothing waiting for approval' : 'No leave requests'} /></div> : (
        <div className="table-wrap"><table>
          <thead><tr>{manager && <th>Person</th>}<th>Type</th><th>Dates</th><th>Reason</th><th>Status</th><th /></tr></thead>
          <tbody>{list.data.map(l => (
            <tr key={l.id}>
              {manager && <td><b>{l.user_name}</b></td>}
              <td>{l.type}{!l.paid && <span className="sub">unpaid</span>}</td>
              <td style={{ whiteSpace: 'nowrap' }}>{l.from_date === l.to_date ? fmtDay(l.from_date) : `${fmtDay(l.from_date)} to ${fmtDay(l.to_date)}`}{l.half_day && <span className="sub">half day</span>}</td>
              <td style={{ maxWidth: 280 }}>{l.reason ?? <span className="faint">—</span>}</td>
              <td><span className={`chip ${l.status === 'approved' ? 'ok' : l.status === 'pending' ? 'warn' : l.status === 'rejected' ? 'bad' : ''}`}>{l.status === 'pending' ? 'Waiting' : l.status === 'rejected' ? 'Not approved' : humanize(l.status)}</span>
                {l.decided_by_name && <span className="sub">by {l.decided_by_name}{l.decision_note ? `: ${l.decision_note}` : ''}</span>}</td>
              <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                {manager && l.status === 'pending' && l.user_id !== me.user.id && <>
                  <button className="btn sm" onClick={() => reject(l.id)}>Decline</button>{' '}
                  <button className="btn sm primary" onClick={() => act(l.id, 'decide', { decision: 'approved' })}>Approve</button></>}
                {l.user_id === me.user.id && (l.status === 'pending' || (l.status === 'approved' && l.from_date > istToday())) && <button className="btn sm" onClick={() => act(l.id, 'cancel')}>Cancel</button>}
              </td>
            </tr>))}
          </tbody>
        </table></div>
      )}
      {adding && <AskLeave forOthers={adding === 'other'} onClose={() => setAdding(null)} onDone={() => { setAdding(null); list.reload(); }} />}
    </>
  );
}

// ---------------------------------------------------------------- pay
const BASIS: Record<string, string> = { calendar_days: 'days in the month', working_days: 'working days in the month', fixed_30: '30 days' };
function Pay() {
  const toast = useToast();
  const { me } = useMe();
  const [month, setMonth] = useState(istToday().slice(0, 7));
  const pay = useLoad<any>(() => tenantApi.get(`/attendance/payroll?month=${month}`), [month]);
  const [editing, setEditing] = useState<any | null>(null);
  const rows: any[] = pay.data?.people ?? [];
  const total = useMemo(() => rows.reduce((a, r) => a + (r.deduction ?? 0), 0), [rows]);
  async function saveSalary(e: FormEvent) {
    e.preventDefault();
    const v = (new FormData(e.target as HTMLFormElement).get('salary') as string).replace(/[,\s₹]/g, '');
    try {
      await tenantApi.patch(`/attendance/people/${editing.id}`, { monthly_salary: v === '' ? null : Number(v) });
      toast('Salary saved'); setEditing(null); pay.reload();
    } catch (err: any) { toast(err.message, true); }
  }
  function download() {
    csv(`pay-deductions-${month}.csv`, ['Name', 'Role', 'Shift', 'Monthly salary', 'Absent', 'Unpaid leave', 'Half days', 'Late marks', 'Late half days', 'Days lost', 'Per day', 'Deduction', 'Net'],
      rows.map(r => [r.name, humanize(r.role), r.shift, r.salary, r.breakdown.absent, r.breakdown.unpaid_leave, r.breakdown.half_days, r.breakdown.late_marks, r.breakdown.late_half_days, r.days_lost, r.per_day, r.deduction, r.net]));
  }
  const rule = pay.data?.rules;
  return (
    <>
      <div className="toolbar">
        <input className="input" type="month" value={month} onChange={e => e.target.value && setMonth(e.target.value)} aria-label="Month" style={{ minWidth: 0 }} />
        {pay.data && !pay.data.complete && <span className="chip warn">Month not over: counted up to today</span>}
        <span style={{ flex: 1 }} />
        <button className="btn sm" onClick={download} disabled={!rows.length}>Download CSV</button>
      </div>
      {rule && <p className="small muted" style={{ marginTop: -4 }}>
        Pay per day = monthly salary ÷ {BASIS[rule.salary_basis]}. Days lost = absent days + unpaid leave (and paid leave past its allowance) + half of each half day
        {rule.late_marks_per_half_day ? ` + half a day for every ${rule.late_marks_per_half_day} late marks` : ''}. {rule.unmarked_day === 'absent' ? 'A working day with no check-in and no leave counts as absent.' : rule.unmarked_day === 'paid_off' ? 'A working day with no check-in counts as a paid day off.' : 'A working day with no check-in uses leave, then counts as absent.'} Change these in Settings.
      </p>}
      {pay.error ? <ErrorState error={pay.error} retry={pay.reload} /> : !pay.data ? <Loading /> : (
        <div className="table-wrap"><table>
          <thead><tr><th>Person</th><th className="right">Salary</th><th className="right">Absent</th><th className="right">Unpaid leave</th><th className="right">Half days</th><th className="right">Late</th>
            <th className="right">Days lost</th><th className="right">Deduction</th><th className="right">Net</th></tr></thead>
          <tbody>{rows.map(r => (
            <tr key={r.id}>
              <td style={{ minWidth: 150 }}><b>{r.name}</b><span className="sub">{humanize(r.role)}, {r.shift}</span></td>
              <td className="right" style={{ whiteSpace: 'nowrap' }}>{r.salary != null ? <span className="num">₹{r.salary.toLocaleString('en-IN')}</span> : <span className="faint">not set</span>}{' '}
                {['owner', 'admin', 'finance'].includes(me.user.role) && <button className="btn ghost sm" onClick={() => setEditing(r)} aria-label={`Edit ${r.name}'s salary`}>✎</button>}</td>
              <td className="right num">{r.breakdown.absent || '—'}</td>
              <td className="right num">{r.breakdown.unpaid_leave || '—'}</td>
              <td className="right num">{r.breakdown.half_days || '—'}{r.breakdown.half_days_covered_by_leave ? <span className="sub">{r.breakdown.half_days_covered_by_leave} covered by leave</span> : null}</td>
              <td className="right num">{r.breakdown.late_marks || '—'}{r.breakdown.late_half_days ? <span className="sub">= {r.breakdown.late_half_days} day</span> : null}</td>
              <td className="right num"><b>{r.days_lost || '—'}</b></td>
              <td className="right num">{r.deduction != null ? (r.deduction ? `₹${r.deduction.toLocaleString('en-IN')}` : '—') : <span className="faint">—</span>}{r.per_day != null && <span className="sub">₹{r.per_day.toLocaleString('en-IN')}/day</span>}</td>
              <td className="right num">{r.net != null ? `₹${r.net.toLocaleString('en-IN')}` : <span className="faint">—</span>}</td>
            </tr>))}
            {rows.length > 0 && <tr><td colSpan={7} className="right"><b>Total deductions</b></td><td className="right num"><b>{inr(total)}</b></td><td /></tr>}
          </tbody>
        </table></div>
      )}
      <p className="small faint" style={{ marginTop: 8 }}>A guide for payroll, not a payslip: check it, and add anything attendance can't see (bonuses, advances, statutory deductions).</p>
      {editing && <Modal title={`${editing.name}: monthly salary`} onClose={() => setEditing(null)}
        footer={<><button className="btn" onClick={() => setEditing(null)}>Cancel</button><button className="btn primary" form="sal">Save</button></>}>
        <form id="sal" onSubmit={saveSalary}>
          <Field label="Monthly salary (₹)" hint="Gross monthly pay used to work out a day's pay. Leave empty to clear. Only the owner, admins and finance see this.">
            <input className="input num" name="salary" inputMode="numeric" defaultValue={editing.salary ?? ''} autoFocus /></Field>
        </form>
      </Modal>}
    </>
  );
}
