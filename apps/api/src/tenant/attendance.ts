import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, HttpCode, NotFoundException,
  Param, Patch, Post, Put, Query, Req, UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Db, Tx } from '../db/db.service';
import { RequireFeature, TenantGuard, TenantRoles } from '../common/guards';
import { audit, parse } from '../common/util';

/* Attendance is worked out from check-ins, never typed in: the first
 * "Start my day" is when someone arrived, the last "End my day" when they
 * left. Each company sets its working days and hours (a shift), and can put
 * people on other shifts. Leave, holidays and weekly offs fill in the days
 * with no check-in, and the company decides what an unexplained day is.
 *
 * Everything is computed on request from the raw data, so changing a rule
 * (grace minutes, a holiday added late, a leave approved afterwards)
 * corrects past days too. Nothing to re-run. */

const SEE_ALL = new Set(['owner', 'admin', 'sales_manager']);
const PAY_ROLES = ['owner', 'admin', 'finance'] as const;
const RULE_ROLES = ['owner', 'admin'] as const;
const DECIDE_ROLES = new Set(['owner', 'admin', 'sales_manager', 'team_leader']);

/** null = everyone; otherwise the people this person may see. */
export function people(req: Request): string[] | null {
  const u = req.tenantUser!;
  if (SEE_ALL.has(u.role) || u.imp || PAY_ROLES.includes(u.role as any)) return null;
  return req.scope!.kind === 'team' ? req.scope!.actors : [u.sub];
}

// ---------------------------------------------------------------- dates
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const toUtc = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (d: string, n: number) => ymd(toUtc(d) + n * 864e5);
const dow = (d: string) => ((new Date(toUtc(d)).getUTCDay() + 6) % 7) + 1;          // 1 = Monday
const daysBetween = (a: string, b: string) => Math.round((toUtc(b) - toUtc(a)) / 864e5);
const hm = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const fmts = new Map<string, Intl.DateTimeFormat>();
/** Wall-clock date and minute-of-day of an instant in a time zone. */
function wall(at: Date, tz: string) {
  let f = fmts.get(tz);
  if (!f) { f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); fmts.set(tz, f); }
  const p = Object.fromEntries(f.formatToParts(at).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, min: (+p.hour % 24) * 60 + +p.minute };
}
export const today = (tz = 'Asia/Kolkata') => wall(new Date(), tz).day;
const monthEnd = (m: string) => addDays(ymd(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 1)), -1);
/** First day of the leave year that contains `d`. */
function leaveYearStart(d: string, startMonth: number) {
  const y = +d.slice(0, 4), m = +d.slice(5, 7);
  return `${m >= startMonth ? y : y - 1}-${String(startMonth).padStart(2, '0')}-01`;
}

// ---------------------------------------------------------------- defaults
/** Every workspace gets these the first time anything here is opened:
 *  Monday to Saturday, 9:30 to 6:30, and three kinds of leave. */
export async function ensureAttendance(tx: Tx, tenantId: string) {
  const made = await tx.query(`INSERT INTO attendance_settings (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING tenant_id`, [tenantId]);
  if (!made.rowCount) return;
  await tx.query(`INSERT INTO work_shifts (tenant_id, name, is_default) VALUES ($1, 'General', true) ON CONFLICT DO NOTHING`, [tenantId]);
  await tx.query(
    `INSERT INTO leave_types (tenant_id, name, paid, quota_days, quota_period, sort) VALUES
       ($1, 'Casual leave', true, 1, 'month', 1), ($1, 'Sick leave', true, 6, 'year', 2), ($1, 'Leave without pay', false, 0, 'none', 3)
     ON CONFLICT DO NOTHING`, [tenantId]);
}

// ---------------------------------------------------------------- engine
type Shift = { id: string; name: string; is_default: boolean; work_days: number[]; start_time: string; end_time: string;
  grace_min: number; half_day_after_min: number; min_hours_full: string; min_hours_half: string; timezone: string };
type Settings = { unmarked_day: 'absent' | 'paid_off' | 'leave'; unmarked_leave_type: string | null; late_marks_per_half_day: number;
  missing_day_end: 'present' | 'half_day'; salary_basis: 'calendar_days' | 'working_days' | 'fixed_30'; leave_year_start: number };
type LeaveType = { id: string; name: string; paid: boolean; quota_days: string; quota_period: 'month' | 'year' | 'none'; active: boolean };
type Person = { id: string; name: string; role: string; shift_id: string | null; start: string; manager_id: string | null };

export type DayStatus = 'present' | 'half_day' | 'absent' | 'leave' | 'holiday' | 'weekly_off' | 'worked_off' | 'paid_off'
  | 'not_yet' | 'upcoming' | 'not_joined';

export interface Day {
  date: string; status: DayStatus;
  first_in?: string; last_out?: string; hours?: number;
  late_min?: number; early_min?: number;
  leave?: { type: string; paid: boolean; days: number; auto?: boolean };   // days: 1 or 0.5 (0.5 also when half a day is unpaid)
  holiday?: string;
  flags: string[];          // very_late, short_hours, no_day_end, over_quota
  checkins: number;
}

const ZERO = () => ({
  scheduled: 0, present: 0, half_days: 0, late: 0, very_late: 0, early_leave: 0, absent: 0,
  leave_paid: 0, leave_unpaid: 0, paid_off: 0, holidays: 0, weekly_offs: 0, worked_off: 0, no_day_end: 0,
  hours: 0, in_minutes: [] as number[],
});
export type Totals = ReturnType<typeof ZERO>;

interface Ctx {
  settings: Settings; shifts: Map<string, Shift>; def: Shift; types: Map<string, LeaveType>;
  holidays: Map<string, string>;
  leaves: Map<string, { from: string; to: string; half: boolean; type: string }[]>;
  checkins: Map<string, Map<string, { type: string; min: number; at: Date }[]>>;   // user -> day -> check-ins
}

async function loadCtx(tx: Tx, tenantId: string, ids: string[] | null, from: string, to: string) {
  await ensureAttendance(tx, tenantId);
  const settings = (await tx.query(`SELECT * FROM attendance_settings`)).rows[0] as Settings;
  const shiftRows = (await tx.query(`SELECT id, name, is_default, work_days, to_char(start_time,'HH24:MI') AS start_time,
      to_char(end_time,'HH24:MI') AS end_time, grace_min, half_day_after_min, min_hours_full, min_hours_half, timezone FROM work_shifts`)).rows as Shift[];
  const def = shiftRows.find(s => s.is_default) ?? shiftRows[0];
  const types = new Map((await tx.query(`SELECT * FROM leave_types`)).rows.map((t: LeaveType) => [t.id, t]));
  const persons = (await tx.query(
    `SELECT u.id, u.name, r.key AS role, u.shift_id, u.manager_id,
            to_char(COALESCE(u.joined_on, (u.created_at AT TIME ZONE 'Asia/Kolkata')::date), 'YYYY-MM-DD') AS start
     FROM users u JOIN roles r ON r.id = u.role_id
     WHERE u.status = 'active' AND r.key <> 'channel_partner' AND ($1::uuid[] IS NULL OR u.id = ANY($1::uuid[]))
       AND ($1::uuid[] IS NOT NULL OR r.key <> 'owner')          -- the owner is the employer: not on the team lists or payroll
     ORDER BY u.name`, [ids])).rows as Person[];
  const pids = persons.map(p => p.id);
  // Leave quotas count from the start of the leave year, so look back that far.
  const back = leaveYearStart(from, settings.leave_year_start) < from ? leaveYearStart(from, settings.leave_year_start) : from;
  const holidays = new Map((await tx.query(`SELECT to_char(day,'YYYY-MM-DD') AS day, name FROM holidays WHERE day BETWEEN $1 AND $2`, [back, to]))
    .rows.map((h: any) => [h.day, h.name]));
  const leaves = new Map<string, { from: string; to: string; half: boolean; type: string }[]>();
  for (const l of (await tx.query(
    `SELECT user_id, to_char(from_date,'YYYY-MM-DD') AS f, to_char(to_date,'YYYY-MM-DD') AS t, half_day, leave_type_id
     FROM leave_requests WHERE status = 'approved' AND user_id = ANY($1::uuid[]) AND to_date >= $2 AND from_date <= $3
     ORDER BY from_date`, [pids, back, to])).rows) {
    (leaves.get(l.user_id) ?? leaves.set(l.user_id, []).get(l.user_id)!).push({ from: l.f, to: l.t, half: l.half_day, type: l.leave_type_id });
  }
  // Check-ins in a day either side, then placed on the right local day.
  const checkins = new Map<string, Map<string, { type: string; min: number; at: Date }[]>>();
  for (const c of (await tx.query(
    `SELECT user_id, type, captured_at FROM field_checkins
     WHERE status <> 'rejected' AND user_id = ANY($1::uuid[]) AND captured_at >= $2::date - 1 AND captured_at < $3::date + 2
     ORDER BY captured_at`, [pids, back, to])).rows) {
    const p = persons.find(x => x.id === c.user_id)!;
    const sh = (p.shift_id && shiftRows.find(s => s.id === p.shift_id)) || def;
    const w = wall(new Date(c.captured_at), sh.timezone);
    const byDay = checkins.get(c.user_id) ?? checkins.set(c.user_id, new Map()).get(c.user_id)!;
    (byDay.get(w.day) ?? byDay.set(w.day, []).get(w.day)!).push({ type: c.type, min: w.min, at: new Date(c.captured_at) });
  }
  const ctx: Ctx = { settings, shifts: new Map(shiftRows.map(s => [s.id, s])), def, types, holidays, leaves, checkins };
  return { ctx, persons, back };
}

const clock = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/** Day by day for one person from `back` to `to`. Quotas run in date
 *  order, so a leave past the allowance shows as unpaid on the day it
 *  went over. */
function personDays(ctx: Ctx, p: Person, back: string, to: string, now: string): Day[] {
  const sh = (p.shift_id && ctx.shifts.get(p.shift_id)) || ctx.def;
  const start = hm(sh.start_time), end = hm(sh.end_time), grace = sh.grace_min;
  const full = Number(sh.min_hours_full);
  const used = new Map<string, number>();       // `${type}|${period}` -> days taken
  const periodKey = (t: LeaveType, d: string) => t.quota_period === 'month' ? d.slice(0, 7) : leaveYearStart(d, ctx.settings.leave_year_start);
  /** Take `want` days of a leave type; returns how many were within quota. */
  const take = (t: LeaveType, d: string, want: number) => {
    if (!t.paid) return 0;
    if (t.quota_period === 'none') return want;
    const k = `${t.id}|${periodKey(t, d)}`, u = used.get(k) ?? 0, left = Math.max(0, Number(t.quota_days) - u);
    const ok = Math.min(want, left);
    used.set(k, u + want);
    return ok;
  };
  const myLeaves = ctx.leaves.get(p.id) ?? [];
  const days: Day[] = [];
  for (let d = back; d <= to; d = addDays(d, 1)) {
    const off = !sh.work_days.includes(dow(d));
    const holiday = ctx.holidays.get(d);
    const lv = myLeaves.find(l => l.from <= d && d <= l.to);
    const cis = ctx.checkins.get(p.id)?.get(d) ?? [];
    const day: Day = { date: d, status: 'absent', flags: [], checkins: cis.length };
    if (holiday) day.holiday = holiday;
    if (d < p.start) { day.status = 'not_joined'; days.push(day); continue; }

    if (cis.length) {
      const starts = cis.filter(c => c.type === 'day_start'), ends = cis.filter(c => c.type === 'day_end');
      const firstIn = (starts[0] ?? cis[0]).min;
      const lastOut = ends.length ? ends[ends.length - 1] : null;
      day.first_in = clock(firstIn);
      if (lastOut) {
        day.last_out = clock(lastOut.min);
        day.hours = Math.max(0, Math.round(((lastOut.at.getTime() - (starts[0] ?? cis[0]).at.getTime()) / 36e5) * 100) / 100);
      }
      if (off || holiday) { day.status = 'worked_off'; days.push(day); continue; }
      day.status = 'present';
      if (firstIn > start + grace) day.late_min = firstIn - start;
      if (firstIn > start + sh.half_day_after_min) { day.status = 'half_day'; day.flags.push('very_late'); }
      if (lastOut) {
        if (lastOut.min < end - grace) day.early_min = end - lastOut.min;
        if (day.hours! < full) { day.flags.push('short_hours'); day.status = 'half_day'; }
      } else if (d < now) {
        day.flags.push('no_day_end');
        if (ctx.settings.missing_day_end === 'half_day') day.status = 'half_day';
      }
      // Half a day's leave on a day they also worked: the leave covers the missing half.
      if (lv?.half && day.status === 'half_day') {
        const t = ctx.types.get(lv.type)!; const paid = take(t, d, 0.5);
        day.leave = { type: t.name, paid: paid > 0, days: 0.5 };
        if (paid < 0.5 && t.paid) day.flags.push('over_quota');
      }
      days.push(day); continue;
    }

    if (holiday) { day.status = 'holiday'; days.push(day); continue; }
    if (off) { day.status = 'weekly_off'; days.push(day); continue; }
    if (lv) {
      const t = ctx.types.get(lv.type)!;
      const want = lv.half ? 0.5 : 1;
      const paid = take(t, d, want);
      day.status = 'leave';
      day.leave = { type: t.name, paid: t.paid && paid >= want, days: want };
      if (t.paid && paid < want) day.flags.push('over_quota');
      days.push(day); continue;
    }
    if (d > now) { day.status = 'upcoming'; days.push(day); continue; }
    if (d === now) { day.status = 'not_yet'; days.push(day); continue; }
    // A working day with nothing at all: the company's rule decides.
    const rule = ctx.settings.unmarked_day;
    if (rule === 'paid_off') day.status = 'paid_off';
    else if (rule === 'leave' && ctx.settings.unmarked_leave_type && ctx.types.get(ctx.settings.unmarked_leave_type)) {
      const t = ctx.types.get(ctx.settings.unmarked_leave_type)!;
      const paid = take(t, d, 1);
      if (paid >= 1 || !t.paid) { day.status = 'leave'; day.leave = { type: t.name, paid: t.paid, days: 1, auto: true }; }
      else { day.status = 'absent'; day.flags.push('over_quota'); }
    } else day.status = 'absent';
    days.push(day);
  }
  return days;
}

function tally(days: Day[]): Totals {
  const t = ZERO();
  for (const d of days) {
    switch (d.status) {
      case 'present': t.present++; break;
      case 'half_day': t.half_days++; break;
      case 'absent': t.absent++; break;
      case 'holiday': t.holidays++; break;
      case 'weekly_off': t.weekly_offs++; break;
      case 'worked_off': t.worked_off++; break;
      case 'paid_off': t.paid_off++; break;
    }
    if (['present', 'half_day', 'absent', 'leave', 'paid_off', 'not_yet'].includes(d.status)) t.scheduled++;
    if (d.leave) { if (d.leave.paid) t.leave_paid += d.leave.days; else t.leave_unpaid += d.leave.days; }
    if (d.late_min) t.late++;
    if (d.flags.includes('very_late')) t.very_late++;
    if (d.early_min) t.early_leave++;
    if (d.flags.includes('no_day_end')) t.no_day_end++;
    if (d.hours) t.hours += d.hours;
    if (d.first_in && d.status !== 'worked_off') t.in_minutes.push(hm(d.first_in));
  }
  t.hours = Math.round(t.hours * 10) / 10;
  return t;
}
const finish = (t: Totals) => {
  const { in_minutes, ...rest } = t;
  return { ...rest, avg_in: in_minutes.length ? clock(Math.round(in_minutes.reduce((a, b) => a + b, 0) / in_minutes.length)) : null };
};

/** What a month's attendance costs in pay. Days with pay lost: absent,
 *  unpaid leave (including paid leave past its allowance), half of every
 *  half day, and half a day for every N late marks if the company uses that.
 *  Late days that were already half days aren't counted twice. */
function payroll(days: Day[], s: Settings, sh: Shift, month: string, holidays: Map<string, string>, salary: number | null) {
  const t = tally(days);
  const lateOnly = days.filter(d => d.late_min && d.status === 'present').length;
  const latePenalty = s.late_marks_per_half_day > 0 ? Math.floor(lateOnly / s.late_marks_per_half_day) * 0.5 : 0;
  const halfLeavePaid = days.filter(d => d.status === 'half_day' && d.leave?.paid).length * 0.5;
  const lost = t.absent + t.leave_unpaid + t.half_days * 0.5 - halfLeavePaid + latePenalty;
  const first = `${month}-01`, last = monthEnd(month);
  const calendar = daysBetween(first, last) + 1;
  let working = 0;
  for (let d = first; d <= last; d = addDays(d, 1)) if (sh.work_days.includes(dow(d)) && !holidays.has(d)) working++;
  const basis = s.salary_basis === 'calendar_days' ? calendar : s.salary_basis === 'working_days' ? working : 30;
  const perDay = salary != null ? salary / basis : null;
  const deduction = perDay != null ? Math.round(perDay * lost) : null;
  return {
    days_lost: lost,
    breakdown: { absent: t.absent, unpaid_leave: t.leave_unpaid, half_days: t.half_days, half_days_covered_by_leave: halfLeavePaid * 2,
      late_marks: lateOnly, late_half_days: latePenalty },
    basis, basis_kind: s.salary_basis, working_days_in_month: working,
    salary, per_day: perDay != null ? Math.round(perDay * 100) / 100 : null,
    deduction, net: salary != null && deduction != null ? Math.max(0, Math.round(salary - deduction)) : null,
  };
}

/** Working days a leave would take, for the request form and the approver. */
function leaveDays(ctx: Ctx, p: Person, from: string, to: string, half: boolean) {
  const sh = (p.shift_id && ctx.shifts.get(p.shift_id)) || ctx.def;
  let n = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) if (sh.work_days.includes(dow(d)) && !ctx.holidays.has(d)) n++;
  return half ? Math.min(n, 0.5) : n;
}

// ---------------------------------------------------------------- schemas
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use 24-hour time, like 09:30');
const shiftSchema = z.object({
  name: z.string().trim().min(1).max(60),
  work_days: z.array(z.number().int().min(1).max(7)).min(1, 'Pick at least one working day').max(7),
  start_time: time, end_time: time,
  grace_min: z.number().int().min(0).max(240).default(15),
  half_day_after_min: z.number().int().min(0).max(720).default(120),
  min_hours_full: z.number().min(0).max(24).default(8),
  min_hours_half: z.number().min(0).max(24).default(4),
  timezone: z.string().refine(tz => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } }, 'Unknown time zone').default('Asia/Kolkata'),
  is_default: z.boolean().optional(),
}).refine(s => hm(s.end_time) > hm(s.start_time), { message: 'The day must end after it starts', path: ['end_time'] })
  .refine(s => s.min_hours_half <= s.min_hours_full, { message: 'Half-day hours can\'t be more than full-day hours', path: ['min_hours_half'] });

const settingsSchema = z.object({
  unmarked_day: z.enum(['absent', 'paid_off', 'leave']),
  unmarked_leave_type: z.string().uuid().nullable().optional(),
  late_marks_per_half_day: z.number().int().min(0).max(31),
  missing_day_end: z.enum(['present', 'half_day']),
  salary_basis: z.enum(['calendar_days', 'working_days', 'fixed_30']),
  leave_year_start: z.number().int().min(1).max(12),
});
const leaveTypeSchema = z.object({
  name: z.string().trim().min(1).max(60), paid: z.boolean(),
  quota_days: z.number().min(0).max(366), quota_period: z.enum(['month', 'year', 'none']),
  active: z.boolean().optional(),
});
const kindSchema = z.object({
  name: z.string().trim().min(1).max(40), note_hint: z.string().trim().max(120).nullable().optional(),
  note_required: z.boolean().optional(), active: z.boolean().optional(),
});
const rangeSchema = z.object({ from: z.string().regex(YMD), to: z.string().regex(YMD) })
  .refine(r => r.from <= r.to && daysBetween(r.from, r.to) <= 366, 'Pick up to one year');

// ---------------------------------------------------------------- API
@Controller('attendance')
@UseGuards(TenantGuard)
@RequireFeature('field_tracking')
export class AttendanceController {
  constructor(private readonly db: Db) {}

  /** Everything the screens need to show the rules. Salaries are not here. */
  @Get('settings')
  async settings(@Req() req: Request) {
    return this.db.withTenant(req.tenant!.id, async tx => {
      await ensureAttendance(tx, req.tenant!.id);
      const [s, shifts, types, kinds, hols, staff] = await Promise.all([
        tx.query(`SELECT * FROM attendance_settings`),
        tx.query(`SELECT id, name, is_default, work_days, to_char(start_time,'HH24:MI') AS start_time, to_char(end_time,'HH24:MI') AS end_time,
                    grace_min, half_day_after_min, min_hours_full::float, min_hours_half::float, timezone,
                    (SELECT count(*)::int FROM users u WHERE u.shift_id = work_shifts.id AND u.status = 'active') AS people
                  FROM work_shifts ORDER BY is_default DESC, name`),
        tx.query(`SELECT id, name, paid, quota_days::float, quota_period, active FROM leave_types ORDER BY active DESC, sort, name`),
        tx.query(`SELECT id, name, note_hint, note_required, active FROM checkin_kinds ORDER BY active DESC, sort, name`),
        tx.query(`SELECT id, to_char(day,'YYYY-MM-DD') AS day, name FROM holidays WHERE day >= date_trunc('year', now()) - interval '1 year' ORDER BY day`),
        RULE_ROLES.includes(req.tenantUser!.role as any) || PAY_ROLES.includes(req.tenantUser!.role as any)
          ? tx.query(`SELECT u.id, u.name, r.key AS role, u.shift_id, to_char(u.joined_on,'YYYY-MM-DD') AS joined_on,
                        to_char((u.created_at AT TIME ZONE 'Asia/Kolkata')::date,'YYYY-MM-DD') AS created_on
                      FROM users u JOIN roles r ON r.id = u.role_id WHERE u.status = 'active' AND r.key NOT IN ('channel_partner','owner') ORDER BY u.name`)
          : Promise.resolve({ rows: [] as any[] }),
      ]);
      const { tenant_id, updated_at, ...rules } = s.rows[0];
      return { rules, shifts: shifts.rows, leave_types: types.rows, kinds: kinds.rows, holidays: hols.rows, staff: staff.rows };
    });
  }

  @Put('settings') @TenantRoles(...RULE_ROLES)
  async saveSettings(@Body() body: unknown, @Req() req: Request) {
    const b = parse(settingsSchema, body);
    return this.db.withTenant(req.tenant!.id, async tx => {
      await ensureAttendance(tx, req.tenant!.id);
      if (b.unmarked_day === 'leave') {
        if (!b.unmarked_leave_type) throw new BadRequestException({ message: 'Pick which leave an unmarked day uses', issues: [{ path: 'unmarked_leave_type', message: 'Pick a leave type' }] });
        if (!(await tx.query(`SELECT 1 FROM leave_types WHERE id = $1`, [b.unmarked_leave_type])).rowCount) throw new BadRequestException('Leave type not found');
      }
      await tx.query(
        `UPDATE attendance_settings SET unmarked_day = $1, unmarked_leave_type = $2, late_marks_per_half_day = $3,
           missing_day_end = $4, salary_basis = $5, leave_year_start = $6, updated_at = now()`,
        [b.unmarked_day, b.unmarked_day === 'leave' ? b.unmarked_leave_type : null, b.late_marks_per_half_day, b.missing_day_end, b.salary_basis, b.leave_year_start]);
      await audit(tx, req, 'attendance.rules_changed', 'attendance_settings', undefined, b);
      return { ok: true };
    });
  }

  // ---------- shifts ----------
  @Post('shifts') @TenantRoles(...RULE_ROLES)
  async addShift(@Body() body: unknown, @Req() req: Request) { return this.putShift(null, body, req); }
  @Patch('shifts/:id') @TenantRoles(...RULE_ROLES)
  async editShift(@Param('id') id: string, @Body() body: unknown, @Req() req: Request) { return this.putShift(id, body, req); }

  private async putShift(id: string | null, body: unknown, req: Request) {
    const b = parse(shiftSchema, body);
    return this.db.withTenant(req.tenant!.id, async tx => {
      await ensureAttendance(tx, req.tenant!.id);
      if (b.is_default) await tx.query(`UPDATE work_shifts SET is_default = false WHERE is_default AND id IS DISTINCT FROM $1`, [id]);
      const vals = [b.name, b.work_days, b.start_time, b.end_time, b.grace_min, b.half_day_after_min, b.min_hours_full, b.min_hours_half, b.timezone];
      try {
        const r = id
          ? await tx.query(`UPDATE work_shifts SET name=$2, work_days=$3, start_time=$4, end_time=$5, grace_min=$6, half_day_after_min=$7,
                min_hours_full=$8, min_hours_half=$9, timezone=$10, is_default = is_default OR $11 WHERE id = $1 RETURNING id`, [id, ...vals, !!b.is_default])
          : await tx.query(`INSERT INTO work_shifts (tenant_id, name, work_days, start_time, end_time, grace_min, half_day_after_min, min_hours_full, min_hours_half, timezone, is_default)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`, [req.tenant!.id, ...vals, !!b.is_default]);
        if (!r.rowCount) throw new NotFoundException('Shift not found');
        await audit(tx, req, id ? 'attendance.shift_changed' : 'attendance.shift_added', 'work_shift', r.rows[0].id, { name: b.name });
        return r.rows[0];
      } catch (e: any) {
        if (e?.code === '23505') throw new ConflictException({ message: 'There is already a shift with that name', issues: [{ path: 'name', message: 'Already used' }] });
        throw e;
      }
    });
  }

  @Delete('shifts/:id') @HttpCode(204) @TenantRoles(...RULE_ROLES)
  async dropShift(@Param('id') id: string, @Req() req: Request) {
    await this.db.withTenant(req.tenant!.id, async tx => {
      const s = (await tx.query(`SELECT is_default FROM work_shifts WHERE id = $1`, [id])).rows[0];
      if (!s) throw new NotFoundException('Shift not found');
      if (s.is_default) throw new BadRequestException('Make another shift the default before removing this one');
      await tx.query(`DELETE FROM work_shifts WHERE id = $1`, [id]);   // people on it go back to the default
      await audit(tx, req, 'attendance.shift_removed', 'work_shift', id, {});
    });
  }

  /** Someone's shift, joining date, and (owner, admin, finance only) salary. */
  @Patch('people/:id') @TenantRoles(...RULE_ROLES, 'finance')
  async setPerson(@Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    const b = parse(z.object({
      shift_id: z.string().uuid().nullable().optional(),
      joined_on: z.string().regex(YMD).nullable().optional(),
      monthly_salary: z.number().min(0).max(1e9).nullable().optional(),
    }), body);
    const role = req.tenantUser!.role;
    if ((b.shift_id !== undefined || b.joined_on !== undefined) && !RULE_ROLES.includes(role as any)) throw new ForbiddenException('Only the owner or an admin can change shifts');
    return this.db.withTenant(req.tenant!.id, async tx => {
      if (!(await tx.query(`SELECT 1 FROM users WHERE id = $1`, [id])).rowCount) throw new NotFoundException('Person not found');
      if (b.shift_id && !(await tx.query(`SELECT 1 FROM work_shifts WHERE id = $1`, [b.shift_id])).rowCount) throw new BadRequestException('Shift not found');
      if (b.shift_id !== undefined) await tx.query(`UPDATE users SET shift_id = $2 WHERE id = $1`, [id, b.shift_id]);
      if (b.joined_on !== undefined) await tx.query(`UPDATE users SET joined_on = $2 WHERE id = $1`, [id, b.joined_on]);
      if (b.monthly_salary !== undefined) {
        if (b.monthly_salary === null) await tx.query(`DELETE FROM staff_pay WHERE user_id = $1`, [id]);
        else await tx.query(`INSERT INTO staff_pay (tenant_id, user_id, monthly_salary, updated_by) VALUES ($1,$2,$3,$4)
             ON CONFLICT (user_id) DO UPDATE SET monthly_salary = EXCLUDED.monthly_salary, updated_by = EXCLUDED.updated_by, updated_at = now()`,
          [req.tenant!.id, id, b.monthly_salary, req.tenantUser!.sub]);
      }
      // Salary amounts stay out of the audit log; only the fact of a change.
      await audit(tx, req, 'attendance.person_changed', 'user', id, { shift: b.shift_id !== undefined, joined_on: b.joined_on, salary: b.monthly_salary !== undefined });
      return { ok: true };
    });
  }

  // ---------- leave types, holidays, check-in types ----------
  @Post('leave-types') @TenantRoles(...RULE_ROLES)
  async addType(@Body() body: unknown, @Req() req: Request) {
    const b = parse(leaveTypeSchema, body);
    return this.db.withTenant(req.tenant!.id, async tx => {
      await ensureAttendance(tx, req.tenant!.id);
      try {
        return (await tx.query(`INSERT INTO leave_types (tenant_id, name, paid, quota_days, quota_period, sort)
            VALUES ($1,$2,$3,$4,$5,(SELECT COALESCE(max(sort),0)+1 FROM leave_types)) RETURNING id`,
          [req.tenant!.id, b.name, b.paid, b.paid ? b.quota_days : 0, b.paid ? b.quota_period : 'none'])).rows[0];
      } catch (e: any) { if (e?.code === '23505') throw new ConflictException('There is already a leave type with that name'); throw e; }
    });
  }
  @Patch('leave-types/:id') @TenantRoles(...RULE_ROLES)
  async editType(@Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    const b = parse(leaveTypeSchema, body);
    return this.db.withTenant(req.tenant!.id, async tx => {
      const r = await tx.query(`UPDATE leave_types SET name=$2, paid=$3, quota_days=$4, quota_period=$5, active=COALESCE($6, active) WHERE id = $1 RETURNING id`,
        [id, b.name, b.paid, b.paid ? b.quota_days : 0, b.paid ? b.quota_period : 'none', b.active ?? null]);
      if (!r.rowCount) throw new NotFoundException('Leave type not found');
      return r.rows[0];
    });
  }

  @Post('holidays') @TenantRoles(...RULE_ROLES)
  async addHolidays(@Body() body: unknown, @Req() req: Request) {
    const b = parse(z.object({ holidays: z.array(z.object({ day: z.string().regex(YMD), name: z.string().trim().min(1).max(80) })).min(1).max(100) }), body);
    return this.db.withTenant(req.tenant!.id, async tx => {
      let added = 0;
      for (const h of b.holidays) {
        const r = await tx.query(`INSERT INTO holidays (tenant_id, day, name) VALUES ($1,$2,$3)
            ON CONFLICT (tenant_id, day) DO UPDATE SET name = EXCLUDED.name RETURNING (xmax = 0) AS inserted`, [req.tenant!.id, h.day, h.name]);
        if (r.rows[0].inserted) added++;
      }
      await audit(tx, req, 'attendance.holidays_added', 'holiday', undefined, { count: b.holidays.length });
      return { added, updated: b.holidays.length - added };
    });
  }
  @Delete('holidays/:id') @HttpCode(204) @TenantRoles(...RULE_ROLES)
  async dropHoliday(@Param('id') id: string, @Req() req: Request) {
    await this.db.withTenant(req.tenant!.id, async tx => {
      if (!(await tx.query(`DELETE FROM holidays WHERE id = $1`, [id])).rowCount) throw new NotFoundException('Holiday not found');
    });
  }

  @Post('kinds') @TenantRoles(...RULE_ROLES)
  async addKind(@Body() body: unknown, @Req() req: Request) {
    const b = parse(kindSchema, body);
    return this.db.withTenant(req.tenant!.id, async tx => {
      try {
        return (await tx.query(`INSERT INTO checkin_kinds (tenant_id, name, note_hint, note_required, sort)
            VALUES ($1,$2,$3,$4,(SELECT COALESCE(max(sort),0)+1 FROM checkin_kinds)) RETURNING id`,
          [req.tenant!.id, b.name, b.note_hint || null, !!b.note_required])).rows[0];
      } catch (e: any) { if (e?.code === '23505') throw new ConflictException('There is already a check-in type with that name'); throw e; }
    });
  }
  @Patch('kinds/:id') @TenantRoles(...RULE_ROLES)
  async editKind(@Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    const b = parse(kindSchema, body);
    return this.db.withTenant(req.tenant!.id, async tx => {
      const r = await tx.query(`UPDATE checkin_kinds SET name=$2, note_hint=$3, note_required=$4, active=COALESCE($5, active) WHERE id = $1 RETURNING id`,
        [id, b.name, b.note_hint || null, !!b.note_required, b.active ?? null]);
      if (!r.rowCount) throw new NotFoundException('Check-in type not found');
      return r.rows[0];
    });
  }

  // ---------- views ----------
  /** The signed-in person's own picture: today, this month, leave left,
   *  and the extra check-in types the company added. Used by the phone. */
  @Get('me')
  async me(@Req() req: Request) {
    const id = req.tenantUser!.sub;
    return this.db.withTenant(req.tenant!.id, async tx => {
      const now = today();
      const month = now.slice(0, 7);
      const { ctx, persons, back } = await loadCtx(tx, req.tenant!.id, [id], `${month}-01`, monthEnd(month));
      const kinds = (await tx.query(`SELECT id, name, note_hint, note_required FROM checkin_kinds WHERE active ORDER BY sort, name`)).rows;
      const p = persons[0];
      if (!p) return { shift: null, today: null, month: null, balances: [], kinds };
      const sh = (p.shift_id && ctx.shifts.get(p.shift_id)) || ctx.def;
      const all = personDays(ctx, p, back, monthEnd(month), now);
      const inMonth = all.filter(d => d.date >= `${month}-01`);
      return {
        shift: { name: sh.name, start_time: sh.start_time, end_time: sh.end_time, work_days: sh.work_days, grace_min: sh.grace_min },
        today: inMonth.find(d => d.date === now) ?? null,
        month: finish(tally(inMonth.filter(d => d.date <= now))),
        balances: balances(ctx, all, now), kinds,
      };
    });
  }

  /** One row per person for a date range: the manager's and owner's view.
   *  Team leaders see their team, others only themselves. */
  @Get('summary')
  async summary(@Req() req: Request, @Query() q: Record<string, string>) {
    const r = parse(rangeSchema, q);
    return this.db.withTenant(req.tenant!.id, async tx => {
      const { ctx, persons, back } = await loadCtx(tx, req.tenant!.id, people(req), r.from, r.to);
      const now = today();
      return {
        from: r.from, to: r.to,
        people: persons.map(p => {
          const sh = (p.shift_id && ctx.shifts.get(p.shift_id)) || ctx.def;
          const days = personDays(ctx, p, back, r.to, now).filter(d => d.date >= r.from);
          return { id: p.id, name: p.name, role: p.role, shift: sh.name, ...finish(tally(days)),
            today: r.from <= now && now <= r.to ? days.find(d => d.date === now)?.status ?? null : null };
        }),
      };
    });
  }

  /** Day by day for one person, with each day's check-ins and notes. */
  @Get('people/:id/days')
  async personView(@Param('id') id: string, @Req() req: Request, @Query() q: Record<string, string>) {
    const r = parse(rangeSchema, q);
    const scope = people(req);
    if (scope && !scope.includes(id)) throw new NotFoundException('Person not found');
    return this.db.withTenant(req.tenant!.id, async tx => {
      const { ctx, persons, back } = await loadCtx(tx, req.tenant!.id, [id], r.from, r.to);
      const p = persons[0];
      if (!p) throw new NotFoundException('Person not found');
      const now = today();
      const all = personDays(ctx, p, back, r.to, now);
      const days = all.filter(d => d.date >= r.from);
      const sh = (p.shift_id && ctx.shifts.get(p.shift_id)) || ctx.def;
      const cis = (await tx.query(
        `SELECT c.id, c.type, c.kind_name, c.status, c.captured_at, c.note, c.address, c.lat, c.lng, l.name AS lead_name
         FROM field_checkins c LEFT JOIN leads l ON l.id = c.lead_id
         WHERE c.user_id = $1 AND c.captured_at >= $2::date - 1 AND c.captured_at < $3::date + 2 ORDER BY c.captured_at`, [id, r.from, r.to])).rows;
      const byDay = new Map<string, any[]>();
      for (const c of cis) { const d = wall(new Date(c.captured_at), sh.timezone).day; (byDay.get(d) ?? byDay.set(d, []).get(d)!).push(c); }
      return {
        person: { id: p.id, name: p.name, role: p.role, joined_on: p.start },
        shift: { name: sh.name, start_time: sh.start_time, end_time: sh.end_time, work_days: sh.work_days },
        totals: finish(tally(days)), balances: balances(ctx, all, r.to < now ? r.to : now),
        days: days.reverse().map(d => ({ ...d, entries: byDay.get(d.date) ?? [] })),
      };
    });
  }

  /** Pay lost to attendance for one month. Owner, admin and finance only. */
  @Get('payroll') @TenantRoles(...PAY_ROLES)
  async pay(@Req() req: Request, @Query('month') month?: string) {
    const m = month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? month : today().slice(0, 7);
    return this.db.withTenant(req.tenant!.id, async tx => {
      const from = `${m}-01`, to = monthEnd(m);
      const { ctx, persons, back } = await loadCtx(tx, req.tenant!.id, null, from, to);
      const pay = new Map((await tx.query(`SELECT user_id, monthly_salary::float AS s FROM staff_pay`)).rows.map((r: any) => [r.user_id, r.s]));
      const now = today();
      return {
        month: m, complete: to < now, rules: ctx.settings,
        people: persons.map(p => {
          const sh = (p.shift_id && ctx.shifts.get(p.shift_id)) || ctx.def;
          const days = personDays(ctx, p, back, to, now).filter(d => d.date >= from && d.date <= (to < now ? to : now));
          return { id: p.id, name: p.name, role: p.role, shift: sh.name, ...payroll(days, ctx.settings, sh, m, ctx.holidays, pay.get(p.id) ?? null) };
        }),
      };
    });
  }

  // ---------- leave ----------
  @Get('leaves')
  async leaves(@Req() req: Request, @Query('status') status?: string, @Query('mine') mine?: string) {
    const scope = mine === '1' ? [req.tenantUser!.sub] : people(req);
    return (await this.db.withTenant(req.tenant!.id, tx => tx.query(
      `SELECT lr.id, lr.user_id, u.name AS user_name, lt.name AS type, lt.paid, to_char(lr.from_date,'YYYY-MM-DD') AS from_date,
              to_char(lr.to_date,'YYYY-MM-DD') AS to_date, lr.half_day, lr.reason, lr.status, lr.decision_note, lr.created_at,
              d.name AS decided_by_name, lr.decided_at
       FROM leave_requests lr JOIN users u ON u.id = lr.user_id JOIN leave_types lt ON lt.id = lr.leave_type_id
       LEFT JOIN users d ON d.id = lr.decided_by
       WHERE ($1::uuid[] IS NULL OR lr.user_id = ANY($1::uuid[])) AND ($2::text IS NULL OR lr.status = $2)
       ORDER BY (lr.status = 'pending') DESC, lr.from_date DESC LIMIT 300`,
      [scope, status && ['pending', 'approved', 'rejected', 'cancelled'].includes(status) ? status : null]))).rows;
  }

  /** Ask for leave, or (owner, admin, a manager) record it for someone, approved. */
  @Post('leaves')
  async askLeave(@Body() body: unknown, @Req() req: Request) {
    if (req.tenantUser!.imp) throw new ForbiddenException('Support sessions cannot apply for leave');
    const b = parse(z.object({
      leave_type_id: z.string().uuid(), from_date: z.string().regex(YMD), to_date: z.string().regex(YMD),
      half_day: z.boolean().default(false), reason: z.string().trim().max(500).optional(), user_id: z.string().uuid().optional(),
    }).refine(x => x.from_date <= x.to_date, { message: 'The leave must end on or after the day it starts', path: ['to_date'] })
      .refine(x => !x.half_day || x.from_date === x.to_date, { message: 'A half day is a single day', path: ['half_day'] })
      .refine(x => daysBetween(x.from_date, x.to_date) < 92, { message: 'Up to 3 months at a time', path: ['to_date'] }), body);
    const me = req.tenantUser!;
    const forOther = b.user_id && b.user_id !== me.sub;
    if (forOther) {
      const scope = people(req);
      if (!DECIDE_ROLES.has(me.role) || (scope && !scope.includes(b.user_id!))) throw new ForbiddenException('You can only record leave for your team');
    }
    const who = b.user_id ?? me.sub;
    return this.db.withTenant(req.tenant!.id, async tx => {
      await ensureAttendance(tx, req.tenant!.id);
      const t = (await tx.query(`SELECT id, name, active FROM leave_types WHERE id = $1`, [b.leave_type_id])).rows[0];
      if (!t || !t.active) throw new BadRequestException('Leave type not found');
      const clash = await tx.query(`SELECT 1 FROM leave_requests WHERE user_id = $1 AND status IN ('pending','approved')
          AND from_date <= $3 AND to_date >= $2`, [who, b.from_date, b.to_date]);
      if (clash.rowCount) throw new ConflictException({ code: 'leave_overlaps', message: 'There is already a leave request covering some of these days' });
      const { ctx, persons } = await loadCtx(tx, req.tenant!.id, [who], b.from_date, b.to_date);
      if (!persons[0]) throw new NotFoundException('Person not found');
      const days = leaveDays(ctx, persons[0], b.from_date, b.to_date, b.half_day);
      if (!days) throw new BadRequestException({ code: 'no_working_days', message: 'Those days are all weekly offs or holidays, so no leave is needed' });
      const r = (await tx.query(
        `INSERT INTO leave_requests (tenant_id, user_id, leave_type_id, from_date, to_date, half_day, reason, status, requested_by, decided_by, decided_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id, status`,
        [req.tenant!.id, who, b.leave_type_id, b.from_date, b.to_date, b.half_day, b.reason || null,
         forOther ? 'approved' : 'pending', me.sub, forOther ? me.sub : null, forOther ? new Date() : null])).rows[0];
      await audit(tx, req, forOther ? 'leave.recorded' : 'leave.requested', 'leave_request', r.id, { user: who, days });
      return { ...r, days };
    });
  }

  @Post('leaves/:id/decide') @HttpCode(200)
  async decide(@Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    const b = parse(z.object({ decision: z.enum(['approved', 'rejected']), note: z.string().trim().max(300).optional() }), body);
    const me = req.tenantUser!;
    if (!DECIDE_ROLES.has(me.role)) throw new ForbiddenException('Only managers can approve leave');
    const scope = people(req);
    return this.db.withTenant(req.tenant!.id, async tx => {
      const l = (await tx.query(`SELECT user_id, status FROM leave_requests WHERE id = $1`, [id])).rows[0];
      if (!l || (scope && !scope.includes(l.user_id))) throw new NotFoundException('Leave request not found');
      if (l.user_id === me.sub && me.role !== 'owner') throw new ForbiddenException('Someone else has to approve your own leave');
      if (l.status !== 'pending' && !(l.status === 'approved' && b.decision === 'rejected')) throw new ConflictException('This request was already decided');
      await tx.query(`UPDATE leave_requests SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4 WHERE id = $1`,
        [id, b.decision, me.sub, b.note || null]);
      await audit(tx, req, `leave.${b.decision}`, 'leave_request', id, { note: b.note });
      return { id, status: b.decision };
    });
  }

  @Post('leaves/:id/cancel') @HttpCode(200)
  async cancel(@Param('id') id: string, @Req() req: Request) {
    return this.db.withTenant(req.tenant!.id, async tx => {
      const r = await tx.query(`UPDATE leave_requests SET status = 'cancelled' WHERE id = $1 AND user_id = $2
          AND (status = 'pending' OR (status = 'approved' AND from_date > (now() AT TIME ZONE 'Asia/Kolkata')::date)) RETURNING id`, [id, req.tenantUser!.sub]);
      if (!r.rowCount) throw new ConflictException('Only your own pending leave, or approved leave that hasn\'t started, can be cancelled');
      await audit(tx, req, 'leave.cancelled', 'leave_request', id, {});
      return { id, status: 'cancelled' };
    });
  }
}

/** Leave left in each paid type's current period, as of `on`. */
function balances(ctx: Ctx, days: Day[], on: string) {
  const out: { id: string; name: string; paid: boolean; quota: number | null; period: string; used: number; left: number | null }[] = [];
  for (const t of ctx.types.values()) {
    if (!t.active) continue;
    const start = t.quota_period === 'month' ? `${on.slice(0, 7)}-01` : leaveYearStart(on, ctx.settings.leave_year_start);
    const used = days.filter(d => d.date >= start && d.leave?.type === t.name).reduce((a, d) => a + d.leave!.days, 0);
    const quota = t.paid && t.quota_period !== 'none' ? Number(t.quota_days) : null;
    out.push({ id: t.id, name: t.name, paid: t.paid, quota, period: t.quota_period, used, left: quota == null ? null : Math.max(0, quota - used) });
  }
  return out;
}
