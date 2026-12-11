import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, HttpCode, NotFoundException,
  Param, Patch, Post, Query, Req, UploadedFile, UseGuards, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request } from 'express';
import { z } from 'zod';
import { Db, Tx } from '../db/db.service';
import { TenantGuard } from '../common/guards';
import { Storage } from '../common/storage';
import { findVisibleLead } from '../common/scope';
import { audit, parse } from '../common/util';
import { people } from './attendance';

/* Expense claims. Someone spends on a client meeting, a cab to a site, a
 * coffee with a buyer: they claim it with what it was for and a photo or
 * PDF of the bill. Their manager approves it (or part of it) or declines,
 * reading the description. Whoever pays marks it paid, in bulk, with how
 * and a reference. The totals split by category, person, month and client
 * so a company sees where the money goes.
 *
 * Who sees what follows the same rule as attendance: owners, admins,
 * sales managers and finance see everyone, team leaders their team,
 * everyone else only their own. */

export const CATEGORIES = ['travel', 'fuel', 'food', 'client_meeting', 'parking_tolls', 'phone_internet', 'site_material', 'stay', 'other'] as const;
const DECIDE = new Set(['owner', 'admin', 'sales_manager', 'team_leader']);
const PAY = new Set(['owner', 'admin', 'finance', 'sales_manager']);
const MAX_BILLS = 6;
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const istToday = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);

const claimSchema = z.object({
  spent_on: z.string().regex(YMD).refine(d => d <= istToday(), 'That date is in the future'),
  category: z.enum(CATEGORIES),
  amount: z.number().positive('Enter the amount').max(1_000_000),
  description: z.string().trim().min(3, 'Say what it was for').max(1000),
  lead_id: z.string().uuid().nullable().optional(),
  distance_km: z.number().min(0).max(5000).nullable().optional(),
});

/** What a file really is, from its first bytes: the declared type is the client's word. */
function kindOf(b: Buffer): { mime: string; ext: string } | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  if (b.subarray(0, 5).toString() === '%PDF-') return { mime: 'application/pdf', ext: 'pdf' };
  return null;
}

@Controller('expenses')
@UseGuards(TenantGuard)
export class ExpensesController {
  constructor(private readonly db: Db, private readonly storage: Storage) {}

  /** Claims with their bills. `mine=1` for your own; otherwise everyone you may see. */
  @Get()
  async list(@Req() req: Request, @Query() q: Record<string, string>) {
    const scope = q.mine === '1' ? [req.tenantUser!.sub] : people(req);
    const f = parse(z.object({
      status: z.enum(['pending', 'approved', 'rejected', 'paid']).optional(),
      user_id: z.string().uuid().optional(), category: z.enum(CATEGORIES).optional(),
      from: z.string().regex(YMD).optional(), to: z.string().regex(YMD).optional(),
    }), Object.fromEntries(Object.entries(q).filter(([k, v]) => k !== 'mine' && v !== '')));
    return this.db.withTenant(req.tenant!.id, async tx => {
      const rows = (await tx.query(
        `SELECT e.*, e.amount::float AS amount, e.approved_amount::float AS approved_amount, e.distance_km::float AS distance_km,
                to_char(e.spent_on,'YYYY-MM-DD') AS spent_on, to_char(e.paid_on,'YYYY-MM-DD') AS paid_on,
                u.name AS user_name, l.name AS lead_name, d.name AS decided_by_name, p.name AS paid_by_name,
                COALESCE((SELECT json_agg(json_build_object('id', b.id, 'key', b.file_key, 'mime', b.mime, 'name', b.name, 'size', b.size_bytes) ORDER BY b.created_at)
                          FROM expense_bills b WHERE b.claim_id = e.id), '[]') AS bills
         FROM expense_claims e JOIN users u ON u.id = e.user_id
         LEFT JOIN leads l ON l.id = e.lead_id LEFT JOIN users d ON d.id = e.decided_by LEFT JOIN users p ON p.id = e.paid_by
         WHERE ($1::uuid[] IS NULL OR e.user_id = ANY($1::uuid[])) AND ($2::text IS NULL OR e.status = $2)
           AND ($3::uuid IS NULL OR e.user_id = $3) AND ($4::text IS NULL OR e.category = $4)
           AND ($5::date IS NULL OR e.spent_on >= $5) AND ($6::date IS NULL OR e.spent_on <= $6)
         ORDER BY (e.status = 'pending') DESC, e.spent_on DESC, e.created_at DESC LIMIT 500`,
        [scope, f.status ?? null, f.user_id ?? null, f.category ?? null, f.from ?? null, f.to ?? null])).rows;
      return rows.map(({ tenant_id, ...r }: any) => ({
        ...r, bills: r.bills.map(({ key, ...b }: any) => ({ ...b, url: this.storage.signedUrl(key, 1800) })),
      }));
    });
  }

  @Post()
  async create(@Body() body: unknown, @Req() req: Request) {
    if (req.tenantUser!.imp) throw new ForbiddenException('Support sessions cannot claim expenses');
    const b = parse(claimSchema, body);
    return this.db.withTenant(req.tenant!.id, async tx => {
      if (b.lead_id && !(await findVisibleLead(tx, req.scope!, b.lead_id, { cols: 'l.id' }))) throw new BadRequestException('Lead not found');
      const r = (await tx.query(
        `INSERT INTO expense_claims (tenant_id, user_id, spent_on, category, amount, description, lead_id, distance_km)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, status`,
        [req.tenant!.id, req.tenantUser!.sub, b.spent_on, b.category, b.amount, b.description, b.lead_id ?? null, b.distance_km ?? null])).rows[0];
      await audit(tx, req, 'expense.claimed', 'expense', r.id, { amount: b.amount, category: b.category });
      return r;
    });
  }

  private async own(tx: Tx, req: Request, id: string) {
    const e = (await tx.query(`SELECT user_id, status FROM expense_claims WHERE id = $1`, [id])).rows[0];
    if (!e || e.user_id !== req.tenantUser!.sub) throw new NotFoundException('Expense not found');
    if (e.status !== 'pending') throw new ConflictException({ code: 'expense_decided', message: 'This claim was already decided, so it can\'t be changed' });
    return e;
  }

  /** The claimant can fix a claim until it's decided. */
  @Patch(':id')
  async edit(@Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    const b = parse(claimSchema, body);
    return this.db.withTenant(req.tenant!.id, async tx => {
      await this.own(tx, req, id);
      if (b.lead_id && !(await findVisibleLead(tx, req.scope!, b.lead_id, { cols: 'l.id' }))) throw new BadRequestException('Lead not found');
      await tx.query(`UPDATE expense_claims SET spent_on=$2, category=$3, amount=$4, description=$5, lead_id=$6, distance_km=$7, updated_at=now() WHERE id = $1`,
        [id, b.spent_on, b.category, b.amount, b.description, b.lead_id ?? null, b.distance_km ?? null]);
      return { id, status: 'pending' };
    });
  }

  @Delete(':id') @HttpCode(204)
  async remove(@Param('id') id: string, @Req() req: Request) {
    await this.db.withTenant(req.tenant!.id, async tx => {
      await this.own(tx, req, id);
      await tx.query(`DELETE FROM expense_claims WHERE id = $1`, [id]);
      await audit(tx, req, 'expense.withdrawn', 'expense', id, {});
    });
  }

  /** One bill per request: a photo (shrunk on the phone) or a PDF, up to 10 MB. */
  @Post(':id/bills')
  @UseInterceptors(FileInterceptor('bill', { limits: { fileSize: 10 * 1024 * 1024, files: 1 } }))
  async addBill(@Param('id') id: string, @UploadedFile() file: Express.Multer.File | undefined, @Req() req: Request) {
    if (!file) throw new BadRequestException({ code: 'bill_required', message: 'Attach the bill as a photo or a PDF' });
    const kind = kindOf(file.buffer);
    if (!kind) throw new BadRequestException({ code: 'bill_type', message: 'Bills must be a photo (JPG, PNG) or a PDF' });
    const tenantId = req.tenant!.id;
    await this.db.withTenant(tenantId, async tx => {
      await this.own(tx, req, id);
      const n = (await tx.query(`SELECT count(*)::int AS n FROM expense_bills WHERE claim_id = $1`, [id])).rows[0].n;
      if (n >= MAX_BILLS) throw new ConflictException({ code: 'too_many_bills', message: `Up to ${MAX_BILLS} bills per claim` });
    });
    const key = await this.storage.put(tenantId, 'bills', kind.ext, file.buffer);
    return this.db.withTenant(tenantId, async tx => {
      const r = (await tx.query(`INSERT INTO expense_bills (tenant_id, claim_id, file_key, mime, size_bytes, name) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [tenantId, id, key, kind.mime, file.size, (file.originalname || '').slice(0, 120) || null])).rows[0];
      return { id: r.id, mime: kind.mime, url: this.storage.signedUrl(key, 1800) };
    });
  }

  @Delete(':id/bills/:bill') @HttpCode(204)
  async dropBill(@Param('id') id: string, @Param('bill') bill: string, @Req() req: Request) {
    await this.db.withTenant(req.tenant!.id, async tx => {
      await this.own(tx, req, id);
      if (!(await tx.query(`DELETE FROM expense_bills WHERE id = $1 AND claim_id = $2`, [bill, id])).rowCount) throw new NotFoundException('Bill not found');
    });
  }

  /** Approve all of it, approve part of it (say why), or decline. */
  @Post(':id/decide') @HttpCode(200)
  async decide(@Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    const b = parse(z.object({
      decision: z.enum(['approved', 'rejected']),
      amount: z.number().min(0).max(1_000_000).optional(),
      note: z.string().trim().max(500).optional(),
    }), body);
    const me = req.tenantUser!;
    if (!DECIDE.has(me.role)) throw new ForbiddenException('Only managers can approve expenses');
    const scope = people(req);
    return this.db.withTenant(req.tenant!.id, async tx => {
      const e = (await tx.query(`SELECT user_id, status, amount::float AS amount FROM expense_claims WHERE id = $1`, [id])).rows[0];
      if (!e || (scope && !scope.includes(e.user_id))) throw new NotFoundException('Expense not found');
      if (e.user_id === me.sub && me.role !== 'owner') throw new ForbiddenException('Someone else has to approve your own expenses');
      if (e.status === 'paid') throw new ConflictException({ code: 'expense_paid', message: 'Already paid. Mark it unpaid first if it was a mistake.' });
      if (e.status !== 'pending' && !(e.status === 'approved' && b.decision === 'rejected')) throw new ConflictException('This claim was already decided');
      const amount = b.decision === 'approved' ? (b.amount ?? e.amount) : null;
      if (amount != null && amount > e.amount) throw new BadRequestException({ code: 'over_claim', message: 'You can approve up to the amount claimed' });
      if (b.decision === 'approved' && amount! < e.amount && !b.note) throw new BadRequestException({ code: 'note_required', message: 'Say why you\'re approving less than was claimed', issues: [{ path: 'note', message: 'Required' }] });
      if (b.decision === 'rejected' && !b.note) throw new BadRequestException({ code: 'note_required', message: 'Say why it\'s declined, so they know', issues: [{ path: 'note', message: 'Required' }] });
      await tx.query(`UPDATE expense_claims SET status=$2, approved_amount=$3, decided_by=$4, decided_at=now(), decision_note=$5, updated_at=now() WHERE id = $1`,
        [id, b.decision, amount, me.sub, b.note || null]);
      await audit(tx, req, `expense.${b.decision}`, 'expense', id, { amount, note: b.note });
      return { id, status: b.decision, approved_amount: amount };
    });
  }

  /** Mark approved claims paid, many at once: a month's reimbursements in one go. */
  @Post('pay') @HttpCode(200)
  async pay(@Body() body: unknown, @Req() req: Request) {
    const b = parse(z.object({
      ids: z.array(z.string().uuid()).min(1).max(500),
      paid_on: z.string().regex(YMD).refine(d => d <= istToday(), 'That date is in the future'),
      via: z.enum(['bank', 'upi', 'cash', 'salary', 'cheque', 'other']),
      reference: z.string().trim().max(120).optional(),
    }), body);
    if (!PAY.has(req.tenantUser!.role) || req.tenantUser!.imp) throw new ForbiddenException('Only the owner, admins, sales managers or finance can mark expenses paid');
    return this.db.withTenant(req.tenant!.id, async tx => {
      const r = await tx.query(
        `UPDATE expense_claims SET status = 'paid', paid_on = $2, paid_via = $3, paid_ref = $4, paid_by = $5, updated_at = now()
         WHERE id = ANY($1::uuid[]) AND status = 'approved' RETURNING id, approved_amount::float AS amt`,
        [b.ids, b.paid_on, b.via, b.reference || null, req.tenantUser!.sub]);
      const total = r.rows.reduce((a: number, x: any) => a + x.amt, 0);
      await audit(tx, req, 'expense.paid', 'expense', undefined, { count: r.rowCount, total, via: b.via, reference: b.reference });
      return { paid: r.rowCount, skipped: b.ids.length - r.rowCount!, total };
    });
  }

  @Post(':id/unpay') @HttpCode(200)
  async unpay(@Param('id') id: string, @Req() req: Request) {
    if (!PAY.has(req.tenantUser!.role) || req.tenantUser!.imp) throw new ForbiddenException('Only those who mark expenses paid can undo it');
    return this.db.withTenant(req.tenant!.id, async tx => {
      const r = await tx.query(`UPDATE expense_claims SET status = 'approved', paid_on = NULL, paid_via = NULL, paid_ref = NULL, paid_by = NULL, updated_at = now()
          WHERE id = $1 AND status = 'paid' RETURNING id`, [id]);
      if (!r.rowCount) throw new ConflictException('That claim isn\'t marked paid');
      await audit(tx, req, 'expense.unpaid', 'expense', id, {});
      return { id, status: 'approved' };
    });
  }

  /** Where the money goes: totals by category, person, month or client,
   *  split into waiting, approved but unpaid, and paid. */
  @Get('summary')
  async summary(@Req() req: Request, @Query() q: Record<string, string>) {
    const f = parse(z.object({
      from: z.string().regex(YMD), to: z.string().regex(YMD),
      by: z.enum(['category', 'person', 'month', 'client']).default('category'),
      user_id: z.string().uuid().optional(),
    }), Object.fromEntries(Object.entries(q).filter(([, v]) => v !== '')));
    const key = { category: `e.category`, person: `u.id::text`, month: `to_char(e.spent_on,'YYYY-MM')`, client: `COALESCE(l.id::text, '')` }[f.by];
    const label = { category: `e.category`, person: `min(u.name)`, month: `to_char(min(e.spent_on),'Mon YYYY')`, client: `COALESCE(min(l.name), 'No client')` }[f.by];
    return this.db.withTenant(req.tenant!.id, async tx => {
      const rows = (await tx.query(
        `SELECT ${key} AS key, ${label} AS label, count(*) FILTER (WHERE e.status <> 'rejected')::int AS claims,
                COALESCE(sum(e.amount) FILTER (WHERE e.status <> 'rejected'), 0)::float AS claimed,
                COALESCE(sum(e.amount) FILTER (WHERE e.status = 'pending'), 0)::float AS waiting,
                COALESCE(sum(e.approved_amount) FILTER (WHERE e.status = 'approved'), 0)::float AS to_pay,
                COALESCE(sum(e.approved_amount) FILTER (WHERE e.status = 'paid'), 0)::float AS paid,
                COALESCE(sum(e.amount - e.approved_amount) FILTER (WHERE e.status IN ('approved','paid')), 0)::float AS cut,
                COALESCE(sum(e.amount) FILTER (WHERE e.status = 'rejected'), 0)::float AS declined,
                COALESCE(sum(e.distance_km) FILTER (WHERE e.status <> 'rejected'), 0)::float AS km
         FROM expense_claims e JOIN users u ON u.id = e.user_id LEFT JOIN leads l ON l.id = e.lead_id
         WHERE e.spent_on BETWEEN $1 AND $2 AND ($3::uuid[] IS NULL OR e.user_id = ANY($3::uuid[])) AND ($4::uuid IS NULL OR e.user_id = $4)
         GROUP BY 1 ${f.by === 'category' ? ', e.category' : ''} ORDER BY ${f.by === 'month' ? '1' : 'claimed DESC'}`,
        [f.from, f.to, people(req), f.user_id ?? null])).rows;
      const sum = (k: string) => Math.round(rows.reduce((a: number, r: any) => a + r[k], 0) * 100) / 100;
      return { from: f.from, to: f.to, by: f.by, rows,
        totals: { claims: sum('claims'), claimed: sum('claimed'), waiting: sum('waiting'), to_pay: sum('to_pay'), paid: sum('paid'), cut: sum('cut'), declined: sum('declined'), km: sum('km') } };
    });
  }
}
