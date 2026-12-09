import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, NotFoundException, Param, Post, Query, Req, Res, UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../config';
import { Db } from '../db/db.service';
import { TenantGuard, TenantRoles } from '../common/guards';
import { seal, unseal } from '../common/crypto';
import { audit, parse } from '../common/util';
import { intakeLead, leadInputSchema } from '../tenant/lead-intake';
import { mapPropertyType } from '../tenant/capture.controllers';
import { IntegrationsService, runtime } from './integrations.service';
const originOf = (req: Request) => `${req.protocol}://${req.get('host')}`;

/* Facebook and Instagram lead ads, the easy way.
 *
 * HXG Connect has ONE Meta app (set up once in the console). A client
 * presses "Continue with Facebook", picks their Pages, and that's it: we
 * subscribe each Page to the app, and Meta posts every new lead for every
 * client's Page to one address. The Page id says whose lead it is.
 *
 * The older route (a client's own Meta app, Page token and app secret)
 * still works for anyone already using it. */

const V = 'v20.0';
const graph = (path: string) => `${config.providerBase.graph}/${V}${path}`;
const DIALOG = process.env.META_DIALOG_BASE ?? 'https://www.facebook.com';
// What the Page connection needs from Meta. leads_retrieval reads the
// answers; pages_manage_metadata lets us subscribe the Page to the app.
const SCOPES = ['pages_show_list', 'pages_read_engagement', 'pages_manage_metadata', 'pages_manage_ads', 'leads_retrieval', 'business_management'];

async function g(url: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; body: any }> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10000) });
  const text = await r.text();
  let body: any = null; try { body = JSON.parse(text); } catch { body = { raw: text }; }
  return { ok: r.ok, status: r.status, body };
}
const metaError = (b: any) => b?.error?.error_user_msg || b?.error?.message || 'Meta did not accept the request';

/** Where Meta sends people back after they sign in. Meta only allows
 *  addresses listed in the app, so it's one fixed address rather than each
 *  client's own: the console's, once there's a domain. */
export const metaReturnUrl = (origin: string) => `${runtime.baseDomain ? `https://admin.${runtime.baseDomain}` : origin}/api/meta/callback`;
/** The verify token Meta asks for when the webhook is added, derived from the app secret. */
export const metaVerifyToken = (appSecret: string) => createHmac('sha256', appSecret).update('hxg-meta-webhook').digest('hex').slice(0, 32);

type MetaApp = { appId: string; secret: string; configId?: string };

@Controller('meta')
export class MetaController {
  constructor(private readonly db: Db, private readonly svc: IntegrationsService) {}

  private async app(): Promise<MetaApp | null> {
    const c = await this.svc.credentials('platform', null, 'meta_app');
    if (!c?.enabled || !c.config.app_id || !c.secrets.app_secret) return null;
    return { appId: c.config.app_id, secret: c.secrets.app_secret, configId: c.config.config_id || undefined };
  }

  /** What the Settings card shows. */
  @Get('status') @UseGuards(TenantGuard) @TenantRoles('owner', 'admin')
  async status(@Req() req: Request) {
    const app = await this.app();
    return this.db.withTenant(req.tenant!.id, async tx => ({
      available: !!app,
      pages: (await tx.query(`SELECT page_id, page_name, connected_at, last_lead_at, last_error, u.name AS connected_by
          FROM meta_pages m LEFT JOIN users u ON u.id = m.connected_by ORDER BY page_name`)).rows,
      choosing: !!(await tx.query(`SELECT 1 FROM meta_connect WHERE user_id = $1 AND expires_at > now()`, [req.tenantUser!.sub])).rowCount,
    }));
  }

  /** Step 1: the address of Facebook's sign-in, for a popup or a redirect. */
  @Post('start') @HttpCode(200) @UseGuards(TenantGuard) @TenantRoles('owner', 'admin')
  async start(@Req() req: Request) {
    if (req.tenantUser!.imp) throw new ForbiddenException('Support sessions cannot connect accounts');
    const app = await this.app();
    if (!app) throw new BadRequestException({ code: 'meta_not_ready', message: 'Facebook connection is not switched on for HXG Connect yet. Contact support.' });
    const state = jwt.sign({ tid: req.tenant!.id, uid: req.tenantUser!.sub, ret: originOf(req) }, config.tenantJwtSecret,
      { audience: 'meta-connect', issuer: 'hxg-connect', expiresIn: '20m' });
    const p = new URLSearchParams({ client_id: app.appId, redirect_uri: metaReturnUrl(originOf(req)), state, response_type: 'code' });
    if (app.configId) p.set('config_id', app.configId); else p.set('scope', SCOPES.join(','));
    return { url: `${DIALOG}/${V}/dialog/oauth?${p}` };
  }

  /** Step 2: Facebook sends the person back here. No session: the signed
   *  state says which workspace and person it's for. */
  @Get('callback')
  async callback(@Query() q: Record<string, string>, @Res() res: Response, @Req() req: Request) {
    let st: { tid: string; uid: string; ret: string };
    try { st = jwt.verify(String(q.state ?? ''), config.tenantJwtSecret, { audience: 'meta-connect', issuer: 'hxg-connect' }) as any; }
    catch { res.status(400).type('text/plain').send('This Facebook link has expired. Go back to HXG Connect and press Continue with Facebook again.'); return; }
    // Only ever send people back to an HXG Connect address.
    const ret = /^https?:\/\/[^/]+$/.test(st.ret) && (!runtime.baseDomain || new URL(st.ret).hostname.endsWith(`.${runtime.baseDomain}`) || new URL(st.ret).hostname === runtime.baseDomain)
      ? st.ret : originOf(req);
    const back = (qs: string) => res.redirect(302, `${ret}/settings?${qs}#facebook`);
    if (q.error || !q.code) { back(`meta=cancelled`); return; }
    const app = await this.app();
    if (!app) { back('meta=error&why=not_ready'); return; }
    try {
      const short = await g(graph(`/oauth/access_token?${new URLSearchParams({ client_id: app.appId, client_secret: app.secret, redirect_uri: metaReturnUrl(st.ret), code: q.code })}`));
      if (!short.ok || !short.body?.access_token) throw new Error(metaError(short.body));
      // Long-lived user token: Page tokens made from it don't expire.
      const long = await g(graph(`/oauth/access_token?${new URLSearchParams({ grant_type: 'fb_exchange_token', client_id: app.appId, client_secret: app.secret, fb_exchange_token: short.body.access_token })}`));
      const token = long.ok && long.body?.access_token ? long.body.access_token : short.body.access_token;
      await this.db.withTenant(st.tid, async tx => {
        await tx.query(`DELETE FROM meta_connect WHERE user_id = $1 OR expires_at < now()`, [st.uid]);
        await tx.query(`INSERT INTO meta_connect (tenant_id, user_id, token_enc) VALUES ($1,$2,$3)`, [st.tid, st.uid, seal({ token })]);
      });
      back('meta=choose');
    } catch {
      back('meta=error&why=exchange');
    }
  }

  private async userToken(req: Request) {
    const row = (await this.db.withTenant(req.tenant!.id, tx => tx.query(
      `SELECT token_enc FROM meta_connect WHERE user_id = $1 AND expires_at > now() ORDER BY expires_at DESC LIMIT 1`, [req.tenantUser!.sub]))).rows[0];
    if (!row) throw new BadRequestException({ code: 'meta_expired', message: 'Press Continue with Facebook again: the sign-in expired.' });
    return unseal(row.token_enc).token;
  }
  private async accounts(token: string) {
    const r = await g(graph(`/me/accounts?fields=id,name,access_token,tasks&limit=100`), { headers: { authorization: `Bearer ${token}` } });
    if (!r.ok) throw new BadRequestException({ code: 'meta_error', message: metaError(r.body) });
    return (r.body?.data ?? []) as { id: string; name: string; access_token: string; tasks?: string[] }[];
  }

  /** Step 3: the Pages this Facebook account manages. */
  @Get('pages') @UseGuards(TenantGuard) @TenantRoles('owner', 'admin')
  async pages(@Req() req: Request) {
    const list = await this.accounts(await this.userToken(req));
    return this.db.withTenant(req.tenant!.id, async tx => {
      const mine = new Set((await tx.query(`SELECT page_id FROM meta_pages`)).rows.map((r: any) => r.page_id));
      const out = [];
      for (const p of list) {
        const taken = !mine.has(p.id) && (await tx.query(`SELECT meta_page_taken($1, $2) AS t`, [p.id, req.tenant!.id])).rows[0].t;
        out.push({ id: p.id, name: p.name, connected: mine.has(p.id), taken, can_manage: !p.tasks || p.tasks.includes('MANAGE') || p.tasks.includes('ADVERTISE') });
      }
      return out;
    });
  }

  /** Step 4: connect the Pages they ticked. */
  @Post('pages') @HttpCode(200) @UseGuards(TenantGuard) @TenantRoles('owner', 'admin')
  async connect(@Body() body: unknown, @Req() req: Request) {
    if (req.tenantUser!.imp) throw new ForbiddenException('Support sessions cannot connect accounts');
    const b = parse(z.object({ page_ids: z.array(z.string().regex(/^\d{5,25}$/)).min(1).max(50) }), body);
    const list = await this.accounts(await this.userToken(req));
    const results: { id: string; name: string; ok: boolean; message?: string }[] = [];
    for (const id of b.page_ids) {
      const p = list.find(x => x.id === id);
      if (!p) { results.push({ id, name: id, ok: false, message: 'This Facebook account does not manage that Page' }); continue; }
      const taken = (await this.db.withTenant(req.tenant!.id, tx => tx.query(`SELECT meta_page_taken($1, $2) AS t`, [id, req.tenant!.id]))).rows[0].t;
      if (taken) { results.push({ id, name: p.name, ok: false, message: 'This Page is connected to another HXG Connect workspace. Disconnect it there first.' }); continue; }
      const sub = await g(graph(`/${id}/subscribed_apps`), {
        method: 'POST', headers: { authorization: `Bearer ${p.access_token}`, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ subscribed_fields: 'leadgen' }).toString() });
      if (!sub.ok || sub.body?.success === false) { results.push({ id, name: p.name, ok: false, message: metaError(sub.body) }); continue; }
      await this.db.withTenant(req.tenant!.id, async tx => {
        await tx.query(`INSERT INTO meta_pages (page_id, tenant_id, page_name, token_enc, connected_by) VALUES ($1,$2,$3,$4,$5)
            ON CONFLICT (page_id) DO UPDATE SET page_name = EXCLUDED.page_name, token_enc = EXCLUDED.token_enc,
              connected_by = EXCLUDED.connected_by, connected_at = now(), last_error = NULL`,
          [id, req.tenant!.id, p.name, seal({ token: p.access_token }), req.tenantUser!.sub]);
        await audit(tx, req, 'meta.page_connected', 'meta_page', undefined, { page_id: id, name: p.name });
      });
      results.push({ id, name: p.name, ok: true });
    }
    if (results.some(r => r.ok)) await this.db.withTenant(req.tenant!.id, tx => tx.query(`DELETE FROM meta_connect WHERE user_id = $1`, [req.tenantUser!.sub]));
    return { results };
  }

  @Delete('pages/:id') @HttpCode(204) @UseGuards(TenantGuard) @TenantRoles('owner', 'admin')
  async disconnect(@Param('id') id: string, @Req() req: Request) {
    const row = (await this.db.withTenant(req.tenant!.id, tx => tx.query(`SELECT token_enc FROM meta_pages WHERE page_id = $1`, [id]))).rows[0];
    if (!row) throw new NotFoundException('Page not connected');
    // Tell Meta to stop sending; if that fails the Page is still removed here, and stray leads are ignored.
    await g(graph(`/${id}/subscribed_apps`), { method: 'DELETE', headers: { authorization: `Bearer ${unseal(row.token_enc).token}` } }).catch(() => undefined);
    await this.db.withTenant(req.tenant!.id, async tx => {
      await tx.query(`DELETE FROM meta_pages WHERE page_id = $1`, [id]);
      await audit(tx, req, 'meta.page_disconnected', 'meta_page', undefined, { page_id: id });
    });
  }
}

// =====================================================================
/** The one address Meta posts every client's leads to. */
@Controller('webhooks/meta')
export class MetaWebhookController {
  constructor(private readonly db: Db, private readonly svc: IntegrationsService) {}
  private cache: { at: number; secret: string | null } = { at: 0, secret: null };

  private async secret() {
    if (Date.now() - this.cache.at < 60_000) return this.cache.secret;
    const c = await this.svc.credentials('platform', null, 'meta_app');
    this.cache = { at: Date.now(), secret: c?.enabled ? c.secrets.app_secret ?? null : null };
    return this.cache.secret;
  }

  @Get()
  async handshake(@Query() q: Record<string, string>, @Res() res: Response) {
    const s = await this.secret();
    if (s && q['hub.mode'] === 'subscribe' && q['hub.verify_token'] === metaVerifyToken(s)) { res.type('text/plain').send(q['hub.challenge'] ?? ''); return; }
    res.sendStatus(403);
  }

  @Post()
  async receive(@Req() req: Request, @Res() res: Response) {
    const s = await this.secret();
    const sig = String(req.headers['x-hub-signature-256'] ?? '').replace(/^sha256=/, '');
    const raw: Buffer | undefined = (req as any).rawBody;
    if (!s || !raw || !/^[0-9a-f]{64}$/.test(sig)
        || !timingSafeEqual(Buffer.from(createHmac('sha256', s).update(raw).digest('hex')), Buffer.from(sig))) { res.sendStatus(403); return; }
    res.sendStatus(200);                 // answer Meta at once; fetching each lead can take a second or two
    for (const entry of (req.body as any)?.entry ?? []) for (const ch of entry?.changes ?? []) {
      if (ch?.field !== 'leadgen') continue;
      const pageId = String(ch.value?.page_id ?? entry.id ?? ''), leadId = String(ch.value?.leadgen_id ?? '');
      if (!/^\d{5,25}$/.test(pageId) || !/^\d{5,25}$/.test(leadId)) continue;
      await this.one(pageId, leadId, ch.value).catch(() => undefined);
    }
  }

  private async one(pageId: string, leadId: string, v: any) {
    const t = (await this.db.appNoTenant('SELECT * FROM meta_page_target($1)', [pageId])).rows[0];
    if (!t) return;                      // a Page nobody has connected (any more)
    const tenantId = t.tenant_id as string;
    const eventId = (await this.db.withTenant(tenantId, tx => tx.query(
      `INSERT INTO webhook_events (tenant_id, provider, event_type, payload) VALUES ($1,'meta_pages','leadgen',$2) RETURNING id`,
      [tenantId, { page_id: pageId, leadgen_id: leadId, form_id: v?.form_id, ad_id: v?.ad_id }]))).rows[0].id;
    const r = await g(graph(`/${leadId}?fields=field_data,created_time,ad_id,ad_name,adset_name,campaign_name,form_id,platform`),
      { headers: { authorization: `Bearer ${unseal(t.token_enc).token}` } });
    if (!r.ok) {
      await this.db.withTenant(tenantId, tx => tx.query(`UPDATE meta_pages SET last_error = $2 WHERE page_id = $1`, [pageId,
        r.body?.error?.code === 190 ? 'Facebook access was removed or expired. Press Continue with Facebook and pick this Page again.' : metaError(r.body)]));
      return;
    }
    const input = leadFromMeta(r.body, { leadId, pageId, formId: v?.form_id, adId: v?.ad_id });
    const st = (await this.db.appNoTenant('SELECT * FROM tenant_state($1)', [tenantId])).rows[0];
    if (!st || st.status === 'suspended' || st.status === 'churned') return;
    const ok = leadInputSchema.safeParse(input);
    await this.db.withTenant(tenantId, async tx => {
      if (ok.success) await intakeLead(tx, { tenantId, limits: st.limits, actorId: null, channel: 'facebook' }, ok.data);
      await tx.query(`UPDATE webhook_events SET processed_at = CASE WHEN $2 THEN now() END WHERE id = $1`, [eventId, ok.success]);
      await tx.query(`UPDATE meta_pages SET last_lead_at = now(), last_error = $2 WHERE page_id = $1`, [pageId,
        ok.success ? null : 'A lead arrived without a usable phone number. Make the phone question required on your form.']);
    });
  }
}

/** Meta's answers to a lead form, as a lead. Standard questions have fixed
 *  names; anything custom ("When do you plan to buy?") is kept with the lead. */
export function leadFromMeta(lead: any, ids: { leadId: string; pageId?: string; formId?: string; adId?: string }) {
  const f: Record<string, string> = Object.fromEntries((lead?.field_data ?? []).map((x: any) => [String(x.name), String(x.values?.[0] ?? '')]));
  const KNOWN = new Set(['full_name', 'first_name', 'last_name', 'phone_number', 'email', 'city', 'property_type', 'requirement']);
  const extra: Record<string, string> = {};
  for (const [k, v] of Object.entries(f)) if (!KNOWN.has(k) && v && Object.keys(extra).length < 15) extra[k.slice(0, 60)] = v.slice(0, 300);
  return {
    name: f.full_name || [f.first_name, f.last_name].filter(Boolean).join(' ') || (f.email ? f.email.split('@')[0] : ''),
    phone: f.phone_number, email: f.email || undefined, source: lead?.platform === 'ig' ? 'instagram' : 'facebook',
    property_type: mapPropertyType(f.property_type ?? f.requirement), preferred_locations: f.city ? [f.city] : [],
    note: Object.keys(extra).length ? Object.entries(extra).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`).join('\n') : undefined,
    custom_fields: { fb_leadgen_id: ids.leadId, fb_page_id: ids.pageId, fb_form_id: ids.formId ?? lead?.form_id, fb_ad_id: ids.adId ?? lead?.ad_id,
      ...(lead?.campaign_name ? { fb_campaign: lead.campaign_name } : {}), ...(lead?.ad_name ? { fb_ad: lead.ad_name } : {}), ...extra },
  };
}
