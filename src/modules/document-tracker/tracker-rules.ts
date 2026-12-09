import { BadRequestException } from '@nestjs/common';
import { TRACKED_CATEGORIES } from './schemas/tracked-item.schema';

// Pure rules for the Document Expiry & Renewal Tracker: plan limits,
// settings, field validation, dates and reminder stages. No database here,
// so every rule is unit-tested directly (tracker-rules.spec.ts).

export const TRACKER_PIPELINE_TYPE = 'document_tracker';
export const READ_JOB_TYPE = 'document_read';

const MB = 1024 * 1024;
const GB = 1024 * MB;
export const TRACKER_FILE_MAX_BYTES = 25 * MB;

// Owner-confirmed limits (2026-12-06). Hard limits, enforced server-side.
export interface TrackerLimits { documents: number; importsPerMonth: number; storageBytes: number }
export const TRACKER_LIMITS: Record<'basic' | 'pro' | 'custom', TrackerLimits> = {
  basic: { documents: 100, importsPerMonth: 500, storageBytes: 2 * GB },
  pro: { documents: 1000, importsPerMonth: 5000, storageBytes: 20 * GB },
  custom: { documents: 10000, importsPerMonth: 50000, storageBytes: 200 * GB },
};
// Custom customers can have their own limits, set by an admin on the
// tracker's Billing tab (config.tracker.customLimits) — the price is agreed
// with them. Unset, or not on Custom: the plan's standard limits.
export interface CustomLimits { documents: number; importsPerMonth: number; storageGB: number }
export const CUSTOM_LIMIT_MAX: CustomLimits = { documents: 1_000_000, importsPerMonth: 5_000_000, storageGB: 10_000 };
export function limitsFor(tier?: string, custom?: Partial<CustomLimits> | null): TrackerLimits {
  const base = TRACKER_LIMITS[(tier as keyof typeof TRACKER_LIMITS)] || TRACKER_LIMITS.basic;
  if (tier !== 'custom' || !custom) return base;
  const ok = (v: any) => Number.isInteger(v) && v > 0;
  return {
    documents: ok(custom.documents) ? custom.documents! : base.documents,
    importsPerMonth: ok(custom.importsPerMonth) ? custom.importsPerMonth! : base.importsPerMonth,
    storageBytes: ok(custom.storageGB) ? custom.storageGB! * GB : base.storageBytes,
  };
}
export function cleanCustomLimits(body: any): CustomLimits {
  const out: any = {};
  const names: Record<keyof CustomLimits, string> = { documents: 'Documents tracked', importsPerMonth: 'Documents added a month', storageGB: 'Storage (GB)' };
  for (const k of Object.keys(names) as (keyof CustomLimits)[]) {
    const v = Number(body?.[k]);
    if (!Number.isInteger(v) || v < 1 || v > CUSTOM_LIMIT_MAX[k]) {
      throw new BadRequestException(`${names[k]} must be a whole number from 1 to ${CUSTOM_LIMIT_MAX[k].toLocaleString('en-US')}`);
    }
    out[k] = v;
  }
  return out;
}

// Limits at or past 80% (one warning email per limit value; imports per month).
export type LimitKind = 'documents' | 'imports' | 'storage';
export function limitWarnings(
  limits: TrackerLimits, usage: { documents: number; importsThisMonth: number; storageBytes: number }, month: string,
): { kind: LimitKind; used: number; max: number; key: string }[] {
  const rows: { kind: LimitKind; used: number; max: number; key: string }[] = [
    { kind: 'documents', used: usage.documents, max: limits.documents, key: `documents:${limits.documents}` },
    { kind: 'imports', used: usage.importsThisMonth, max: limits.importsPerMonth, key: `imports:${limits.importsPerMonth}:${month}` },
    { kind: 'storage', used: usage.storageBytes, max: limits.storageBytes, key: `storage:${limits.storageBytes}` },
  ];
  return rows.filter((r) => r.max > 0 && r.used >= r.max * 0.8);
}
export const isProOrAbove = (tier?: string) => tier === 'pro' || tier === 'custom';

// ── Settings (stored on the subscription: config.tracker) ──────────────
export interface TrackerSettings {
  timezone: string;
  reminderOffsets: number[];  // days before a deadline
  overdueWeekly: boolean;
  monthlyReport: boolean;     // Pro
  reminderHour: number;       // local time the daily reminder email goes out:
  reminderMinute: number;     // hour 0–23 and minute 0/15/30/45 (the check runs every 15 min)
}
export const REMINDER_MINUTES = [0, 15, 30, 45];
export const DEFAULT_OFFSETS = [90, 60, 30, 7, 0];
export const DEFAULT_SETTINGS: TrackerSettings = {
  timezone: 'UTC', reminderOffsets: DEFAULT_OFFSETS, overdueWeekly: true, monthlyReport: true, reminderHour: 8, reminderMinute: 0,
};

export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

export function cleanOffsets(value: unknown): number[] {
  if (!Array.isArray(value)) throw new BadRequestException('Reminder days must be a list');
  const nums = [...new Set(value.map((v) => Math.floor(Number(v))))].filter((n) => Number.isFinite(n) && n >= 0 && n <= 365);
  if (!nums.length || nums.length > 8) throw new BadRequestException('Choose between 1 and 8 reminder days (0–365)');
  return nums.sort((a, b) => b - a);
}

export function readSettings(stored: any): TrackerSettings {
  const s = stored || {};
  return {
    timezone: isValidTimeZone(s.timezone) ? s.timezone : DEFAULT_SETTINGS.timezone,
    reminderOffsets: Array.isArray(s.reminderOffsets) && s.reminderOffsets.length ? s.reminderOffsets : DEFAULT_OFFSETS,
    overdueWeekly: s.overdueWeekly !== false,
    monthlyReport: s.monthlyReport !== false,
    reminderHour: Number.isInteger(s.reminderHour) && s.reminderHour >= 0 && s.reminderHour <= 23 ? s.reminderHour : 8,
    reminderMinute: REMINDER_MINUTES.includes(s.reminderMinute) ? s.reminderMinute : 0,
  };
}

// Validates a settings change; Pro-only options are refused on Basic.
export function cleanSettingsPatch(dto: any, tier?: string): Partial<TrackerSettings> {
  const out: Partial<TrackerSettings> = {};
  if (dto?.timezone !== undefined) {
    if (!isValidTimeZone(dto.timezone)) throw new BadRequestException('Unknown time zone');
    out.timezone = dto.timezone;
  }
  if (dto?.reminderOffsets !== undefined) out.reminderOffsets = cleanOffsets(dto.reminderOffsets);
  if (dto?.overdueWeekly !== undefined) out.overdueWeekly = !!dto.overdueWeekly;
  if (dto?.reminderHour !== undefined) {
    const h = Number(dto.reminderHour);
    if (!Number.isInteger(h) || h < 0 || h > 23) throw new BadRequestException('Reminder hour must be 0–23');
    out.reminderHour = h;
  }
  if (dto?.reminderMinute !== undefined) {
    const m = Number(dto.reminderMinute);
    if (!REMINDER_MINUTES.includes(m)) throw new BadRequestException('Reminder minute must be 00, 15, 30 or 45');
    out.reminderMinute = m;
  }
  if (dto?.monthlyReport !== undefined) {
    if (dto.monthlyReport && !isProOrAbove(tier)) throw new BadRequestException('The monthly report is part of the Pro plan');
    out.monthlyReport = !!dto.monthlyReport;
  }
  return out;
}

// ── Dates ───────────────────────────────────────────────────────────────
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

// A real calendar date "YYYY-MM-DD" between 1900 and 2200, else null.
export function cleanDate(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const m = ISO_DATE.exec(String(value).trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1900 || y > 2200) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

// Today's calendar date and hour in a time zone.
export function localNow(timeZone: string, now = new Date()): { date: string; hour: number; minute: number; day: number; month: string } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), minute: Number(parts.minute), day: Number(parts.day), month: `${parts.year}-${parts.month}` };
}

export function daysBetween(fromIso: string, toIso: string): number {
  const a = Date.parse(`${fromIso}T00:00:00Z`);
  const b = Date.parse(`${toIso}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

export function addDays(iso: string, days: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

// Contracts/leases: the last day to give notice before an automatic renewal.
export function cancelByDate(item: { renewalDate?: string; expiryDate?: string; noticeDays?: number }): string | null {
  const end = item.renewalDate || item.expiryDate;
  if (!end || !item.noticeDays) return null;
  return addDays(end, -item.noticeDays);
}

// What the dashboard shows for a confirmed item.
export function displayState(item: { status: string; expiryDate?: string }, today: string, soonDays = 30): string {
  if (item.status !== 'active') return item.status;
  if (!item.expiryDate) return 'no_expiry';
  const d = daysBetween(today, item.expiryDate);
  if (d < 0) return 'expired';
  if (d <= soonDays) return 'expiring';
  return 'active';
}

// ── Reminder stages ─────────────────────────────────────────────────────
export interface DueReminder {
  kind: 'expiry' | 'cancel_by' | 'overdue';
  date: string;        // the deadline
  daysLeft: number;    // negative when overdue
  stageKeys: string[]; // keys to record as sent
}

// Which reminders are due today for one active item. A deadline gets at most
// one reminder a day: the nearest stage reached. Stages already passed are
// marked sent together, so a late-added document never gets a backlog of
// emails. Overdue documents get one reminder a week.
export function dueReminders(
  item: { expiryDate?: string; renewalDate?: string; noticeDays?: number; autoRenews?: boolean; remindersSent?: string[]; lastOverdueReminderAt?: Date | string | null },
  offsets: number[],
  today: string,
  opts: { overdueWeekly: boolean; now?: Date },
): DueReminder[] {
  const sent = new Set(item.remindersSent || []);
  const out: DueReminder[] = [];
  const stage = (kind: 'expiry' | 'cancel_by', date: string | null) => {
    if (!date) return;
    const daysLeft = daysBetween(today, date);
    if (daysLeft < 0) return;
    const prefix = kind === 'expiry' ? 'exp' : 'cb';
    const reached = offsets.filter((o) => daysLeft <= o);
    if (!reached.length) return;
    const keys = reached.map((o) => `${prefix}:${date}:${o}`);
    if (keys.every((k) => sent.has(k))) return;
    out.push({ kind, date, daysLeft, stageKeys: keys.filter((k) => !sent.has(k)) });
  };
  stage('expiry', item.expiryDate || null);
  stage('cancel_by', cancelByDate(item));

  if (opts.overdueWeekly && item.expiryDate && daysBetween(today, item.expiryDate) < 0) {
    const last = item.lastOverdueReminderAt ? new Date(item.lastOverdueReminderAt).getTime() : 0;
    const now = (opts.now || new Date()).getTime();
    if (!last || now - last >= 7 * 86400000 - 3600000) {
      out.push({ kind: 'overdue', date: item.expiryDate, daysLeft: daysBetween(today, item.expiryDate), stageKeys: [] });
    }
  }
  return out;
}

// ── Item fields ─────────────────────────────────────────────────────────
const str = (v: unknown, max: number): string | undefined => {
  if (v === undefined || v === null) return undefined;
  const s = String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return s ? s.slice(0, max) : '';
};

export const SIMPLE_EMAIL = /^[^\s@<>"'()\\,;:]+@[^\s@<>"'()\\,;:]+\.[a-z]{2,}$/i;

// Only these fields can be set by the customer; everything else is server-set.
// Returns only the fields present in dto ('' clears a field).
export function cleanItemFields(dto: any): Record<string, any> {
  const out: Record<string, any> = {};
  if (!dto || typeof dto !== 'object') return out;
  const t = str(dto.title, 200); if (t !== undefined) out.title = t;
  if (dto.category !== undefined) {
    if (!TRACKED_CATEGORIES.includes(dto.category)) throw new BadRequestException('Unknown category');
    out.category = dto.category;
  }
  for (const [k, max] of [['holderName', 200], ['documentNumber', 120], ['issuer', 200], ['notes', 2000]] as const) {
    const v = str(dto[k], max); if (v !== undefined) out[k] = v;
  }
  if (dto.holderEmail !== undefined) {
    const e = str(dto.holderEmail, 254) || '';
    if (e && !SIMPLE_EMAIL.test(e)) throw new BadRequestException('The holder email is not valid');
    out.holderEmail = e.toLowerCase();
  }
  for (const k of ['issueDate', 'expiryDate', 'renewalDate'] as const) {
    if (dto[k] === undefined) continue;
    if (dto[k] === '' || dto[k] === null) { out[k] = ''; continue; }
    const d = cleanDate(dto[k]);
    if (!d) throw new BadRequestException(`${k} must be a real date (YYYY-MM-DD)`);
    out[k] = d;
  }
  if (dto.noticeDays !== undefined) {
    if (dto.noticeDays === '' || dto.noticeDays === null) out.noticeDays = 0;
    else {
      const n = Number(dto.noticeDays);
      if (!Number.isInteger(n) || n < 0 || n > 3650) throw new BadRequestException('Notice period must be 0–3650 days');
      out.noticeDays = n;
    }
  }
  if (dto.autoRenews !== undefined) out.autoRenews = !!dto.autoRenews;
  return out;
}

// ── CSV export ──────────────────────────────────────────────────────────
// Cells are quoted, and anything a spreadsheet could run as a formula
// (=, +, -, @, tab, CR) is prefixed with a quote.
export function csvCell(v: unknown): string {
  let s = v === undefined || v === null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}
export function toCsv(rows: unknown[][]): string {
  return '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
