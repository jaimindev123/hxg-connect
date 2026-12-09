import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { tenantApi } from './api';
import { Empty, Loading, Modal, useLoad, useToast, when } from './ui';

/** Facebook and Instagram lead ads in three clicks: Continue with Facebook,
 *  tick the Pages, done. No Meta app, token or secret on the client's side. */
export function MetaConnect({ readOnly }: { readOnly: boolean }) {
  const toast = useToast();
  const st = useLoad<any>(() => tenantApi.get('/meta/status'));
  const [params, setParams] = useSearchParams();
  const [choosing, setChoosing] = useState(false);
  const [going, setGoing] = useState(false);

  // Back from Facebook: ?meta=choose | cancelled | error
  useEffect(() => {
    const m = params.get('meta');
    if (!m) return;
    if (m === 'choose') setChoosing(true);
    else if (m === 'cancelled') toast('Facebook connection cancelled', true);
    else if (m === 'error') toast('Facebook didn\'t finish connecting. Try again; if it keeps failing, contact support.', true);
    params.delete('meta'); params.delete('why');
    setParams(params, { replace: true });
    document.getElementById('facebook')?.scrollIntoView({ block: 'start' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function start() {
    setGoing(true);
    try { const r = await tenantApi.post<{ url: string }>('/meta/start'); location.href = r.url; }
    catch (e: any) { toast(e.message, true); setGoing(false); }
  }
  async function disconnect(p: any) {
    if (!confirm(`Stop receiving leads from "${p.page_name}"?`)) return;
    try { await tenantApi.del(`/meta/pages/${p.page_id}`); toast('Page disconnected'); st.reload(); } catch (e: any) { toast(e.message, true); }
  }

  const d = st.data;
  return (
    <div className="section" id="facebook">
      <div className="section-head"><h3>Facebook and Instagram lead ads</h3>
        {d?.available && !readOnly && <button className="btn primary sm" onClick={start} disabled={going}>{going ? 'Opening Facebook…' : d.pages.length ? 'Add another Page' : 'Continue with Facebook'}</button>}</div>
      <div className="panel">
        {!d ? <Loading /> : !d.available ? (
          <Empty title="Not switched on yet">One-click Facebook connection is being set up for HXG Connect. Until then, use "Facebook lead ads with your own Meta app" below, or ask support.</Empty>
        ) : !d.pages.length ? (
          <div className="panel-pad">
            <p style={{ marginTop: 0 }}>Sign in with the Facebook account that manages your business Page, and tick the Pages whose lead forms should come here.
              Leads from Facebook and Instagram ads on those Pages arrive within seconds, assigned by your rules.</p>
            <p className="small muted" style={{ marginBottom: 0 }}>You need to be an admin of the Page. Nothing is posted to your Page, and you can disconnect any time.</p>
          </div>
        ) : d.pages.map((p: any) => (
          <div key={p.page_id} className={`list-item ${p.last_error ? 'urgent' : ''}`}>
            <div className="grow"><b>{p.page_name}</b>
              <div className="small muted">{p.last_lead_at ? `Last lead ${when(p.last_lead_at)}` : 'No leads yet'} · connected {when(p.connected_at)}{p.connected_by ? ` by ${p.connected_by}` : ''}</div>
              {p.last_error && <div className="small overdue-text">{p.last_error}</div>}</div>
            {!readOnly && <button className="btn sm" onClick={() => disconnect(p)}>Disconnect</button>}
          </div>))}
      </div>
      {d?.pages.length > 0 && <p className="small faint" style={{ marginTop: 6 }}>To check it works, send a test lead with Meta's <a href="https://developers.facebook.com/tools/lead-ads-testing" target="_blank" rel="noreferrer">Lead Ads Testing Tool</a>. It appears in Leads within a few seconds.</p>}
      {choosing && <ChoosePages onClose={() => setChoosing(false)} onDone={() => { setChoosing(false); st.reload(); }} />}
    </div>
  );
}

function ChoosePages({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const pages = useLoad<any[]>(() => tenantApi.get('/meta/pages'));
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (pages.data) setPicked(pages.data.filter(p => !p.connected && !p.taken && pages.data!.length === 1).map(p => p.id)); }, [pages.data]);
  async function save() {
    setBusy(true);
    try {
      const r = await tenantApi.post<any>('/meta/pages', { page_ids: picked });
      const bad = r.results.filter((x: any) => !x.ok);
      if (bad.length) toast(bad.map((x: any) => `${x.name}: ${x.message}`).join(' '), true);
      if (r.results.some((x: any) => x.ok)) { toast(`Connected: ${r.results.filter((x: any) => x.ok).map((x: any) => x.name).join(', ')}`); onDone(); }
    } catch (e: any) { toast(e.message, true); } finally { setBusy(false); }
  }
  return (
    <Modal title="Which Pages?" onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={save} disabled={busy || !picked.length}>{busy ? 'Connecting…' : `Connect ${picked.length || ''} Page${picked.length === 1 ? '' : 's'}`}</button></>}>
      {pages.error ? <div className="alert bad">{pages.error.message}</div> : !pages.data ? <Loading /> : !pages.data.length ? (
        <Empty title="No Pages on this Facebook account">Sign in with the account that is an admin of your business Page. If you skipped Pages on Facebook's screen, press Continue with Facebook again and tick them.</Empty>
      ) : pages.data.map(p => (
        <label key={p.id} className="list-item" style={{ cursor: p.connected || p.taken ? 'default' : 'pointer' }}>
          <input type="checkbox" disabled={p.connected || p.taken} checked={p.connected || picked.includes(p.id)}
            onChange={e => setPicked(e.target.checked ? [...picked, p.id] : picked.filter(x => x !== p.id))} />
          <div className="grow"><b>{p.name}</b>
            {p.connected ? <div className="small muted">Already connected</div> : p.taken ? <div className="small overdue-text">Connected to another HXG Connect workspace</div> : null}</div>
        </label>))}
    </Modal>
  );
}
