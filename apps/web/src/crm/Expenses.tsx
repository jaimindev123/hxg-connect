import { FormEvent, useMemo, useState } from 'react';
import { tenantApi } from '../lib/api';
import { Empty, ErrorState, Field, Loading, Modal, useLoad, useSubmit, useToast } from '../lib/ui';
import { useMe } from './App';
import { LeadPicker } from './Bookings';

// ---------------------------------------------------------------- shared
export const CATS: [string, string][] = [['travel', 'Travel (cab, auto, train)'], ['fuel', 'Fuel'], ['client_meeting', 'Client meeting'], ['food', 'Food'],
  ['parking_tolls', 'Parking and tolls'], ['stay', 'Hotel stay'], ['site_material', 'Site material'], ['phone_internet', 'Phone and internet'], ['other', 'Other']];
const cat = (k: string) => CATS.find(c => c[0] === k)?.[1].replace(/ \(.*\)$/, '') ?? k;
const VIA: [string, string][] = [['bank', 'Bank transfer'], ['upi', 'UPI'], ['cash', 'Cash'], ['salary', 'With salary'], ['cheque', 'Cheque'], ['other', 'Other']];
const rs = (n: number | null | undefined) => n == null ? '—' : `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const istToday = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const fmtDay = (v: string) => new Date(`${v}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
const STATUS: Record<string, [string, string]> = { pending: ['Waiting', 'warn'], approved: ['Approved, to pay', 'act'], rejected: ['Declined', 'bad'], paid: ['Paid', 'ok'] };
const Status = ({ e }: { e: any }) => {
  const [l, c] = STATUS[e.status];
  return <span className={`chip ${c}`}>{e.status === 'approved' && e.approved_amount < e.amount ? 'Part approved, to pay' : l}</span>;
};
const DECIDE = ['owner', 'admin', 'sales_manager', 'team_leader'];
const PAY = ['owner', 'admin', 'finance', 'sales_manager'];

function csv(name: string, head: string[], rows: (string | number | null | undefined)[][]) {
  const q = (v: any) => { const t = v == null ? '' : String(v); const safe = /^[=+\-@]/.test(t) ? `'${t}` : t; return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe; };
  const blob = new Blob(['﻿' + [head, ...rows].map(r => r.map(q).join(',')).join('\n')], { type: 'text/csv' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/** Bills as thumbnails (photos) or a PDF tag; each opens full size in a new tab. */
function Bills({ bills, onRemove }: { bills: any[]; onRemove?: (id: string) => void }) {
  if (!bills.length) return <span className="small overdue-text">No bill attached</span>;
  return (
    <div className="row" style={{ flexWrap: 'wrap', gap: 6, flex: 'none' }}>
      {bills.map(b => (
        <span key={b.id} style={{ position: 'relative', display: 'inline-block', flex: 'none' }}>
          <a href={b.url} target="_blank" rel="noreferrer" title={b.name ?? 'Bill'}>
            {b.mime === 'application/pdf'
              ? <span className="chip" style={{ height: 56, display: 'inline-flex', alignItems: 'center' }}>PDF bill</span>
              : <img src={b.url} alt={b.name ?? 'Bill'} style={{ width: 56, height: 56, objectFit: 'cover', borderRadius: 6, border: '1px solid var(--line)' }} />}
          </a>
          {onRemove && <button className="btn ghost sm" style={{ position: 'absolute', top: -8, right: -8, padding: '0 5px', background: 'var(--bg)' }} onClick={() => onRemove(b.id)} aria-label="Remove bill">✕</button>}
        </span>))}
    </div>
  );
}

// ---------------------------------------------------------------- page
export default function Expenses() {
  const { me } = useMe();
  const role = me.user.role;
  const canDecide = DECIDE.includes(role) || !!me.support_session;
  const canSee = canDecide || PAY.includes(role);
  const tabs = [['mine', 'My expenses'], ...(canDecide ? [['approve', 'To approve']] : []), ...(canSee ? [['money', 'Summary and payouts']] : [])] as [string, string][];
  const [tab, setTab] = useState(role === 'owner' || role === 'finance' ? tabs[tabs.length - 1][0] : tabs[0][0]);
  return (
    <>
      <div className="page-head"><div className="grow"><h1>Expenses</h1>
        <p>Claims for meetings, travel and site visits, with the bills. Managers approve on the description; payouts are marked here.</p></div></div>
      <div className="tabs">{tabs.map(([k, l]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>)}</div>
      {tab === 'mine' ? <Mine /> : tab === 'approve' ? <Approve /> : <Money />}
    </>
  );
}

// ---------------------------------------------------------------- claim form
function ClaimForm({ e, onClose, onSaved }: { e?: any; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({ spent_on: e?.spent_on ?? istToday(), category: e?.category ?? 'travel', amount: e ? String(e.amount) : '', description: e?.description ?? '',
    distance_km: e?.distance_km != null ? String(e.distance_km) : '' });
  const [lead, setLead] = useState<any>(e?.lead_id ? { id: e.lead_id, name: e.lead_name } : null);
  const [files, setFiles] = useState<File[]>([]);
  const { busy, error, run } = useSubmit();
  const km = f.category === 'travel' || f.category === 'fuel';
  async function submit(ev: FormEvent) {
    ev.preventDefault();
    const body = { spent_on: f.spent_on, category: f.category, amount: Number(f.amount.replace(/[,\s₹]/g, '')), description: f.description,
      lead_id: lead?.id ?? null, distance_km: km && f.distance_km ? Number(f.distance_km) : null };
    const r = await run(() => (e ? tenantApi.patch(`/expenses/${e.id}`, body) : tenantApi.post<any>('/expenses', body)));
    if (!r) return;
    const id = e?.id ?? r.id;
    let failed = 0;
    for (const file of files) {
      const fd = new FormData(); fd.append('bill', file, file.name);
      try { await tenantApi.post(`/expenses/${id}/bills`, fd); } catch { failed++; }
    }
    toast(failed ? `Saved, but ${failed} bill${failed === 1 ? '' : 's'} didn't upload. Open the claim to try again.` : e ? 'Claim updated' : 'Claim sent to your manager', !!failed);
    onSaved();
  }
  return (
    <Modal title={e ? 'Edit claim' : 'Claim an expense'} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" form="claim" disabled={busy}>{busy ? 'Saving…' : e ? 'Save' : 'Send for approval'}</button></>}>
      <form id="claim" onSubmit={submit}>
        {error && <div className="alert bad">{error.message}</div>}
        <div className="row">
          <Field label="Date" error={error?.field('spent_on')}><input className="input" type="date" value={f.spent_on} max={istToday()} onChange={x => setF({ ...f, spent_on: x.target.value })} required /></Field>
          <Field label="Amount (₹)" error={error?.field('amount')}><input className="input num" inputMode="decimal" value={f.amount} onChange={x => setF({ ...f, amount: x.target.value })} placeholder="640" required autoFocus={!e} /></Field>
        </div>
        <div className="row">
          <Field label="What for"><select className="input" value={f.category} onChange={x => setF({ ...f, category: x.target.value })}>{CATS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
          {km && <Field label="Distance (km, optional)"><input className="input num" inputMode="decimal" value={f.distance_km} onChange={x => setF({ ...f, distance_km: x.target.value })} placeholder="22" /></Field>}
        </div>
        <Field label="Description" error={error?.field('description')} hint="Your manager decides on this. Who, where, why.">
          <textarea className="input" rows={3} maxLength={1000} value={f.description} onChange={x => setF({ ...f, description: x.target.value })}
            placeholder="Cab from office to the Noida site with the Rao family for their second visit" required /></Field>
        <Field label="Client (optional)"><LeadPicker value={lead} onChange={setLead} /></Field>
        <Field label={e ? 'Add more bills' : 'Bills'} hint="Photos or PDFs, up to 6 per claim, 10 MB each.">
          <input className="input" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" multiple onChange={x => setFiles(Array.from(x.target.files ?? []).slice(0, 6))} /></Field>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- mine
function Mine() {
  const toast = useToast();
  const list = useLoad<any[]>(() => tenantApi.get('/expenses?mine=1'));
  const [form, setForm] = useState<any | null>(null);
  async function withdraw(e: any) {
    if (!confirm(`Withdraw the ${rs(e.amount)} claim?`)) return;
    try { await tenantApi.del(`/expenses/${e.id}`); toast('Claim withdrawn'); list.reload(); } catch (x: any) { toast(x.message, true); }
  }
  async function dropBill(e: any, id: string) { try { await tenantApi.del(`/expenses/${e.id}/bills/${id}`); list.reload(); } catch (x: any) { toast(x.message, true); } }
  const rows = list.data ?? [];
  const waiting = rows.filter(e => e.status === 'pending').reduce((a, e) => a + e.amount, 0);
  const toGet = rows.filter(e => e.status === 'approved').reduce((a, e) => a + e.approved_amount, 0);
  return (
    <>
      <div className="toolbar">
        <button className="btn primary" onClick={() => setForm({})}>Claim an expense</button>
        <span style={{ flex: 1 }} />
        {waiting > 0 && <span className="small">Waiting for approval: <b className="num">{rs(waiting)}</b></span>}
        {toGet > 0 && <span className="small">Approved, not paid yet: <b className="num">{rs(toGet)}</b></span>}
      </div>
      {list.error ? <ErrorState error={list.error} retry={list.reload} /> : !list.data ? <Loading /> : !rows.length ? (
        <div className="panel"><Empty title="No claims yet">Spent on a client meeting, a cab or fuel for a site visit? Claim it with the bill.</Empty></div>
      ) : (
        <div className="panel">{rows.map(e => (
          <div key={e.id} className="list-item" style={{ alignItems: 'flex-start', flexWrap: 'wrap' }}>
            <div className="grow" style={{ minWidth: 220 }}>
              <div><b className="num">{rs(e.amount)}</b> <span className="muted">{cat(e.category)}{e.distance_km ? `, ${e.distance_km} km` : ''} · {fmtDay(e.spent_on)}{e.lead_name ? ` · ${e.lead_name}` : ''}</span></div>
              <div style={{ marginTop: 2 }}>{e.description}</div>
              {e.decision_note && <div className="small" style={{ marginTop: 4 }}><b>{e.decided_by_name}:</b> {e.decision_note}</div>}
              {e.status === 'paid' && <div className="small muted" style={{ marginTop: 4 }}>Paid {rs(e.approved_amount)} on {fmtDay(e.paid_on)} by {VIA.find(v => v[0] === e.paid_via)?.[1].toLowerCase()}{e.paid_ref ? `, ref ${e.paid_ref}` : ''}</div>}
              <div style={{ marginTop: 8 }}><Bills bills={e.bills} onRemove={e.status === 'pending' ? id => dropBill(e, id) : undefined} /></div>
            </div>
            <div style={{ textAlign: 'right', marginLeft: 'auto' }}>
              <Status e={e} />
              {e.status === 'approved' && e.approved_amount < e.amount && <div className="small num" style={{ marginTop: 4 }}>{rs(e.approved_amount)} of {rs(e.amount)}</div>}
              {e.status === 'pending' && <div style={{ marginTop: 8, whiteSpace: 'nowrap' }}><button className="btn sm" onClick={() => setForm(e)}>Edit</button> <button className="btn sm" onClick={() => withdraw(e)}>Withdraw</button></div>}
            </div>
          </div>))}</div>
      )}
      {form && <ClaimForm e={form.id ? form : undefined} onClose={() => setForm(null)} onSaved={() => { setForm(null); list.reload(); }} />}
    </>
  );
}

// ---------------------------------------------------------------- approve
function Approve() {
  const toast = useToast();
  const { me } = useMe();
  const list = useLoad<any[]>(() => tenantApi.get('/expenses?status=pending'));
  const [acting, setActing] = useState<{ e: any; mode: 'part' | 'decline' } | null>(null);
  async function approve(e: any) {
    try { await tenantApi.post(`/expenses/${e.id}/decide`, { decision: 'approved' }); toast(`Approved ${rs(e.amount)} for ${e.user_name}`); list.reload(); }
    catch (x: any) { toast(x.message, true); }
  }
  const rows = (list.data ?? []).filter(e => e.user_id !== me.user.id || me.user.role === 'owner');
  return (
    <>
      {list.error ? <ErrorState error={list.error} retry={list.reload} /> : !list.data ? <Loading /> : !rows.length ? (
        <div className="panel"><Empty title="Nothing waiting">New claims from your team show up here.</Empty></div>
      ) : (
        <div className="panel">{rows.map(e => (
          <div key={e.id} className="list-item" style={{ alignItems: 'flex-start', flexWrap: 'wrap' }}>
            <div className="grow" style={{ minWidth: 240 }}>
              <div><b>{e.user_name}</b> <span className="muted">· {fmtDay(e.spent_on)} · {cat(e.category)}{e.distance_km ? `, ${e.distance_km} km` : ''}{e.lead_name ? ` · client: ${e.lead_name}` : ''}</span></div>
              <div style={{ marginTop: 4, fontSize: 15 }}>{e.description}</div>
              <div style={{ marginTop: 8 }}><Bills bills={e.bills} /></div>
            </div>
            <div style={{ textAlign: 'right', minWidth: 200 }}>
              <div className="num" style={{ fontSize: 20, fontWeight: 700 }}>{rs(e.amount)}</div>
              <div style={{ marginTop: 8, display: 'flex', gap: 6, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                <button className="btn sm" onClick={() => setActing({ e, mode: 'decline' })}>Decline</button>
                <button className="btn sm" onClick={() => setActing({ e, mode: 'part' })}>Approve less</button>
                <button className="btn sm primary" onClick={() => approve(e)}>Approve</button>
              </div>
            </div>
          </div>))}</div>
      )}
      {acting && <Decide {...acting} onClose={() => setActing(null)} onDone={() => { setActing(null); list.reload(); }} />}
    </>
  );
}

function Decide({ e, mode, onClose, onDone }: { e: any; mode: 'part' | 'decline'; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [amount, setAmount] = useState(String(e.amount));
  const [note, setNote] = useState('');
  const { busy, error, run } = useSubmit();
  async function submit(ev: FormEvent) {
    ev.preventDefault();
    const r = await run(() => tenantApi.post(`/expenses/${e.id}/decide`, mode === 'decline' ? { decision: 'rejected', note } : { decision: 'approved', amount: Number(amount.replace(/[,\s₹]/g, '')), note }));
    if (r) { toast(mode === 'decline' ? 'Declined' : 'Approved'); onDone(); }
  }
  return (
    <Modal title={mode === 'decline' ? `Decline ${e.user_name}'s ${rs(e.amount)}?` : `Approve part of ${e.user_name}'s ${rs(e.amount)}`} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" form="dec" disabled={busy || note.trim().length < 2}>{mode === 'decline' ? 'Decline' : 'Approve'}</button></>}>
      <form id="dec" onSubmit={submit}>
        {error && <div className="alert bad">{error.message}</div>}
        <p className="muted" style={{ marginTop: 0 }}>“{e.description}”</p>
        {mode === 'part' && <Field label="Amount to approve (₹)"><input className="input num" inputMode="decimal" value={amount} onChange={x => setAmount(x.target.value)} autoFocus /></Field>}
        <Field label={mode === 'decline' ? 'Why? They will see this.' : 'Why less? They will see this.'}>
          <textarea className="input" rows={2} maxLength={500} value={note} onChange={x => setNote(x.target.value)} autoFocus={mode === 'decline'}
            placeholder={mode === 'decline' ? 'Fuel is covered by the travel allowance' : 'Lunch is capped at ₹1,200 per meeting'} /></Field>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- summary and payouts
function range(p: string): [string, string] {
  const t = istToday(), d = new Date(`${t}T00:00:00Z`), y = d.getUTCFullYear(), m = d.getUTCMonth();
  const iso = (yy: number, mm: number, dd: number) => new Date(Date.UTC(yy, mm, dd)).toISOString().slice(0, 10);
  if (p === 'last_month') return [iso(y, m - 1, 1), iso(y, m, 0)];
  if (p === 'quarter') return [iso(y, m - 2, 1), t];
  if (p === 'fy') return [m >= 3 ? iso(y, 3, 1) : iso(y - 1, 3, 1), t];
  return [iso(y, m, 1), t];
}

function Money() {
  const toast = useToast();
  const { me } = useMe();
  const canPay = PAY.includes(me.user.role) && !me.support_session;
  const [p, setP] = useState('month');
  const [[from, to], setR] = useState<[string, string]>(range('month'));
  const [by, setBy] = useState<'category' | 'person' | 'month' | 'client'>('category');
  const sum = useLoad<any>(() => tenantApi.get(`/expenses/summary?from=${from}&to=${to}&by=${by}`), [from, to, by]);
  const due = useLoad<any[]>(() => tenantApi.get('/expenses?status=approved'));
  const paid = useLoad<any[]>(() => tenantApi.get(`/expenses?status=paid&from=${from}&to=${to}`), [from, to]);
  const [picked, setPicked] = useState<string[]>([]);
  const [paying, setPaying] = useState(false);
  const dueRows = due.data ?? [];
  const pickedTotal = useMemo(() => dueRows.filter(e => picked.includes(e.id)).reduce((a, e) => a + e.approved_amount, 0), [dueRows, picked]);
  const t = sum.data?.totals;
  const reload = () => { sum.reload(); due.reload(); paid.reload(); setPicked([]); };

  async function unpay(e: any) {
    if (!confirm(`Mark ${e.user_name}'s ${rs(e.approved_amount)} as not paid?`)) return;
    try { await tenantApi.post(`/expenses/${e.id}/unpay`); toast('Marked not paid'); reload(); } catch (x: any) { toast(x.message, true); }
  }
  async function download() {
    try {
      const all: any[] = await tenantApi.get(`/expenses?from=${from}&to=${to}`);
      csv(`expenses-${from}-to-${to}.csv`, ['Date', 'Person', 'Category', 'Client', 'Description', 'Km', 'Claimed', 'Status', 'Approved', 'Decided by', 'Note', 'Paid on', 'Paid via', 'Reference', 'Bills'],
        all.map(e => [e.spent_on, e.user_name, cat(e.category), e.lead_name, e.description, e.distance_km, e.amount, STATUS[e.status][0], e.approved_amount, e.decided_by_name, e.decision_note, e.paid_on, e.paid_via, e.paid_ref, e.bills.length]));
    } catch (x: any) { toast(x.message, true); }
  }

  return (
    <>
      <div className="toolbar">
        {[['month', 'This month'], ['last_month', 'Last month'], ['quarter', 'Last 3 months'], ['fy', 'This financial year']].map(([k, l]) =>
          <button key={k} className={`btn sm ${p === k ? 'primary' : ''}`} onClick={() => { setP(k); setR(range(k)); }}>{l}</button>)}
        <input className="input" type="date" value={from} max={to} onChange={x => { setP(''); setR([x.target.value, to]); }} aria-label="From" style={{ minWidth: 0 }} />
        <input className="input" type="date" value={to} min={from} onChange={x => { setP(''); setR([from, x.target.value]); }} aria-label="To" style={{ minWidth: 0 }} />
        <span style={{ flex: 1 }} />
        <button className="btn sm" onClick={download}>Download CSV</button>
      </div>
      {t && <div className="stat-row">
        {[['Claimed', t.claimed], ['Waiting for approval', t.waiting], ['Approved, to pay', t.to_pay], ['Paid', t.paid], ['Cut on approval', t.cut], ['Declined', t.declined]].map(([l, n]) => (
          <div key={l as string} className="panel"><span className="small muted">{l}</span><b>{rs(n as number)}</b></div>))}
      </div>}

      <div className="section-head"><h3>Where it went</h3>
        <div className="row" style={{ flex: 'none', gap: 6 }}>{([['category', 'By category'], ['person', 'By person'], ['month', 'By month'], ['client', 'By client']] as const).map(([k, l]) =>
          <button key={k} className={`btn sm ${by === k ? 'primary' : ''}`} onClick={() => setBy(k)}>{l}</button>)}</div></div>
      {sum.error ? <ErrorState error={sum.error} retry={sum.reload} /> : !sum.data ? <Loading /> : !sum.data.rows.length ? <div className="panel"><Empty title="No claims in these dates" /></div> : (
        <div className="table-wrap"><table>
          <thead><tr><th>{{ category: 'Category', person: 'Person', month: 'Month', client: 'Client' }[by]}</th><th className="right">Claims</th><th className="right">Claimed</th>
            <th className="right">Waiting</th><th className="right">To pay</th><th className="right">Paid</th><th className="right">Share</th>{sum.data.totals.km > 0 && <th className="right">Km</th>}</tr></thead>
          <tbody>{sum.data.rows.map((r: any) => (
            <tr key={r.key}>
              <td style={{ minWidth: 140 }}><b>{by === 'category' ? cat(r.label) : r.label}</b>{r.declined > 0 && <span className="sub">{rs(r.declined)} declined</span>}</td>
              <td className="right num">{r.claims}</td>
              <td className="right num">{rs(r.claimed)}</td>
              <td className="right num">{r.waiting ? rs(r.waiting) : '—'}</td>
              <td className="right num">{r.to_pay ? <b>{rs(r.to_pay)}</b> : '—'}</td>
              <td className="right num">{r.paid ? rs(r.paid) : '—'}</td>
              <td className="right num" style={{ minWidth: 90 }}>
                <span style={{ display: 'inline-block', width: 40, height: 6, background: 'var(--line)', borderRadius: 3, marginRight: 6, verticalAlign: 'middle' }}>
                  <span style={{ display: 'block', height: 6, width: `${Math.round((r.claimed / (t.claimed || 1)) * 100)}%`, background: 'var(--ink)', borderRadius: 3 }} /></span>
                {Math.round((r.claimed / (t.claimed || 1)) * 100)}%</td>
              {sum.data.totals.km > 0 && <td className="right num">{r.km || '—'}</td>}
            </tr>))}
            <tr><td><b>Total</b></td><td className="right num"><b>{t.claims}</b></td><td className="right num"><b>{rs(t.claimed)}</b></td><td className="right num">{t.waiting ? rs(t.waiting) : '—'}</td>
              <td className="right num"><b>{t.to_pay ? rs(t.to_pay) : '—'}</b></td><td className="right num">{t.paid ? rs(t.paid) : '—'}</td><td />{sum.data.totals.km > 0 && <td className="right num">{t.km}</td>}</tr>
          </tbody>
        </table></div>
      )}

      <div className="section-head" style={{ marginTop: 26 }}><h3>Approved, waiting for payment</h3>
        {canPay && dueRows.length > 0 && <button className="btn primary sm" disabled={!picked.length} onClick={() => setPaying(true)}>
          {picked.length ? `Mark ${picked.length} paid (${rs(pickedTotal)})` : 'Tick claims to mark paid'}</button>}</div>
      {due.error ? <ErrorState error={due.error} retry={due.reload} /> : !due.data ? <Loading /> : !dueRows.length ? <div className="panel"><Empty title="Nothing to pay">Approved claims wait here until they're marked paid.</Empty></div> : (
        <div className="table-wrap"><table>
          <thead><tr>{canPay && <th style={{ width: 32 }}><input type="checkbox" aria-label="Tick all" checked={picked.length === dueRows.length}
            onChange={x => setPicked(x.target.checked ? dueRows.map(e => e.id) : [])} /></th>}<th>Person</th><th>Date</th><th>For</th><th>Bills</th><th className="right">Claimed</th><th className="right">To pay</th></tr></thead>
          <tbody>{dueRows.map(e => (
            <tr key={e.id}>
              {canPay && <td><input type="checkbox" aria-label={`Tick ${e.user_name} ${rs(e.approved_amount)}`} checked={picked.includes(e.id)}
                onChange={x => setPicked(x.target.checked ? [...picked, e.id] : picked.filter(i => i !== e.id))} /></td>}
              <td style={{ minWidth: 130 }}><b>{e.user_name}</b><span className="sub">approved by {e.decided_by_name}</span></td>
              <td style={{ whiteSpace: 'nowrap' }}>{fmtDay(e.spent_on)}</td>
              <td style={{ maxWidth: 320 }}>{cat(e.category)}{e.lead_name ? `, ${e.lead_name}` : ''}<span className="sub">{e.description}</span>{e.decision_note && <span className="sub">Note: {e.decision_note}</span>}</td>
              <td><Bills bills={e.bills} /></td>
              <td className="right num">{rs(e.amount)}</td>
              <td className="right num"><b>{rs(e.approved_amount)}</b></td>
            </tr>))}</tbody>
        </table></div>
      )}

      {(paid.data?.length ?? 0) > 0 && <>
        <div className="section-head" style={{ marginTop: 26 }}><h3>Paid in these dates</h3></div>
        <div className="table-wrap"><table>
          <thead><tr><th>Person</th><th>Spent on</th><th>For</th><th>Paid</th><th className="right">Amount</th><th /></tr></thead>
          <tbody>{paid.data!.map(e => (
            <tr key={e.id}>
              <td><b>{e.user_name}</b></td><td style={{ whiteSpace: 'nowrap' }}>{fmtDay(e.spent_on)}</td>
              <td>{cat(e.category)}<span className="sub">{e.description}</span></td>
              <td className="small" style={{ whiteSpace: 'nowrap' }}>{fmtDay(e.paid_on)}, {VIA.find(v => v[0] === e.paid_via)?.[1]}{e.paid_ref && <span className="sub">Ref {e.paid_ref}</span>}{e.paid_by_name && <span className="sub">by {e.paid_by_name}</span>}</td>
              <td className="right num">{rs(e.approved_amount)}</td>
              <td style={{ textAlign: 'right' }}>{canPay && <button className="btn ghost sm" onClick={() => unpay(e)}>Undo</button>}</td>
            </tr>))}</tbody>
        </table></div>
      </>}
      {paying && <PayModal ids={picked} total={pickedTotal} people={new Set(dueRows.filter(e => picked.includes(e.id)).map(e => e.user_name)).size}
        onClose={() => setPaying(false)} onDone={() => { setPaying(false); reload(); }} />}
    </>
  );
}

function PayModal({ ids, total, people, onClose, onDone }: { ids: string[]; total: number; people: number; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({ paid_on: istToday(), via: 'bank', reference: '' });
  const { busy, error, run } = useSubmit();
  async function submit(ev: FormEvent) {
    ev.preventDefault();
    const r = await run(() => tenantApi.post<any>('/expenses/pay', { ids, ...f, reference: f.reference || undefined }));
    if (r) { toast(`Marked ${r.paid} claim${r.paid === 1 ? '' : 's'} paid: ${rs(r.total)}`); onDone(); }
  }
  return (
    <Modal title={`Mark ${rs(total)} paid`} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" form="pay" disabled={busy}>Mark paid</button></>}>
      <form id="pay" onSubmit={submit}>
        {error && <div className="alert bad">{error.message}</div>}
        <p style={{ marginTop: 0 }}>{ids.length} claim{ids.length === 1 ? '' : 's'} for {people} {people === 1 ? 'person' : 'people'}. They'll see it as paid, with the date and reference.</p>
        <div className="row">
          <Field label="Paid on"><input className="input" type="date" value={f.paid_on} max={istToday()} onChange={x => setF({ ...f, paid_on: x.target.value })} /></Field>
          <Field label="How"><select className="input" value={f.via} onChange={x => setF({ ...f, via: x.target.value })}>{VIA.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        </div>
        <Field label="Reference (optional)" hint="UTR, cheque number, or the payroll month"><input className="input" maxLength={120} value={f.reference} onChange={x => setF({ ...f, reference: x.target.value })} /></Field>
      </form>
    </Modal>
  );
}
