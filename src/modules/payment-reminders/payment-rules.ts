import { BadRequestException } from '@nestjs/common';
import {
  SIMPLE_EMAIL, addDays, cleanDate, cleanOffsets, daysBetween, isValidTimeZone, REMINDER_MINUTES,
} from '../document-tracker/tracker-rules';

// Pure rules for the Invoice & Payment Reminders Assistant: plan limits,
// settings, invoice fields, customer-reminder stages and email wording. No
// database here, so every rule is unit-tested directly (payment-rules.spec.ts).

export const PAYMENTS_PIPELINE_TYPE = 'payment_reminders';
export const INVOICE_READ_JOB_TYPE = 'invoice_read';
export const INVOICE_READ_RUN_PREFIX = 'invread_';

const MB = 1024 * 1024;
const GB = 1024 * MB;
export const INVOICE_FILE_MAX_BYTES = 25 * MB;
export const LOGO_MAX_BYTES = 2 * MB;

// ── Plan limits (owner-agreed 2026-12-13). Hard limits, enforced server-side.
export interface PaymentLimits { openInvoices: number; readsPerMonth: number; emailsPerMonth: number; storageBytes: number }
export const PAYMENT_LIMITS: Record<'basic' | 'pro' | 'custom', PaymentLimits> = {
  basic: { openInvoices: 200, readsPerMonth: 300, emailsPerMonth: 0, storageBytes: 2 * GB },
  pro: { openInvoices: 2000, readsPerMonth: 3000, emailsPerMonth: 5000, storageBytes: 20 * GB },
  custom: { openInvoices: 20000, readsPerMonth: 30000, emailsPerMonth: 50000, storageBytes: 200 * GB },
};
export interface PaymentCustomLimits { openInvoices: number; readsPerMonth: number; emailsPerMonth: number; storageGB: number }
export const PAYMENT_CUSTOM_MAX: PaymentCustomLimits = { openInvoices: 1_000_000, readsPerMonth: 5_000_000, emailsPerMonth: 5_000_000, storageGB: 10_000 };

export function paymentLimitsFor(tier?: string, custom?: Partial<PaymentCustomLimits> | null): PaymentLimits {
  const base = PAYMENT_LIMITS[(tier as keyof typeof PAYMENT_LIMITS)] || PAYMENT_LIMITS.basic;
  if (tier !== 'custom' || !custom) return base;
  const ok = (v: any) => Number.isInteger(v) && v > 0;
  return {
    openInvoices: ok(custom.openInvoices) ? custom.openInvoices! : base.openInvoices,
    readsPerMonth: ok(custom.readsPerMonth) ? custom.readsPerMonth! : base.readsPerMonth,
    emailsPerMonth: ok(custom.emailsPerMonth) ? custom.emailsPerMonth! : base.emailsPerMonth,
    storageBytes: ok(custom.storageGB) ? custom.storageGB! * GB : base.storageBytes,
  };
}

export function cleanPaymentCustomLimits(body: any): PaymentCustomLimits {
  const names: Record<keyof PaymentCustomLimits, string> = {
    openInvoices: 'Open invoices', readsPerMonth: 'Invoices read a month', emailsPerMonth: 'Customer emails a month', storageGB: 'Storage (GB)',
  };
  const out: any = {};
  for (const k of Object.keys(names) as (keyof PaymentCustomLimits)[]) {
    const v = Number(body?.[k]);
    if (!Number.isInteger(v) || v < 1 || v > PAYMENT_CUSTOM_MAX[k]) {
      throw new BadRequestException(`${names[k]} must be a whole number from 1 to ${PAYMENT_CUSTOM_MAX[k].toLocaleString('en-US')}`);
    }
    out[k] = v;
  }
  return out;
}

export type PaymentLimitKind = 'invoices' | 'reads' | 'emails' | 'storage';
export function paymentLimitWarnings(
  limits: PaymentLimits, usage: { openInvoices: number; readsThisMonth: number; emailsThisMonth: number; storageBytes: number }, month: string,
): { kind: PaymentLimitKind; used: number; max: number; key: string }[] {
  const rows: { kind: PaymentLimitKind; used: number; max: number; key: string }[] = [
    { kind: 'invoices', used: usage.openInvoices, max: limits.openInvoices, key: `invoices:${limits.openInvoices}` },
    { kind: 'reads', used: usage.readsThisMonth, max: limits.readsPerMonth, key: `reads:${limits.readsPerMonth}:${month}` },
    { kind: 'emails', used: usage.emailsThisMonth, max: limits.emailsPerMonth, key: `emails:${limits.emailsPerMonth}:${month}` },
    { kind: 'storage', used: usage.storageBytes, max: limits.storageBytes, key: `storage:${limits.storageBytes}` },
  ];
  return rows.filter((r) => r.max > 0 && r.used >= r.max * 0.8);
}

export const isProPlan = (tier?: string) => tier === 'pro' || tier === 'custom';

// Customer emails a day (on top of the monthly allowance): a brand-new
// subscription starts low so a mistaken import can't flood people, and a
// shared sending address keeps a good name.
export function dailyEmailCap(tier: string | undefined, subscribedAt: Date | string | undefined, now = new Date()): number {
  if (!isProPlan(tier)) return 0;
  const ageDays = subscribedAt ? (now.getTime() - new Date(subscribedAt).getTime()) / 86400000 : 0;
  if (ageDays < 7) return 100;
  return tier === 'custom' ? 10000 : 2000;
}

// ── Settings (stored on the subscription: config.payments) ─────────────
export type WorkingDays = 'mon_fri' | 'sun_thu' | 'all';
export const WORKING_DAYS: WorkingDays[] = ['mon_fri', 'sun_thu', 'all'];
export const DEFAULT_OWNER_OFFSETS = [7, 3, 0];
export const DEFAULT_CUSTOMER_SCHEDULE = [-3, 0, 3, 7, 14, 30];

export interface PaymentSettings {
  timezone: string;
  reminderOffsets: number[];   // owner list: days before the due date
  overdueWeekly: boolean;      // owner list: overdue invoices once a week — always on (simplified 2026-12-15)
  reminderHour: number;
  reminderMinute: number;
  weeklySummary: boolean;
  monthlyReport: boolean;      // Pro: automatic, no setting (simplified 2026-12-15)
  workingDays: WorkingDays;    // customer emails only go out on these days
  customerEmails: boolean;     // Pro: automatic reminders to customers
  customerSchedule: number[];  // days relative to the due date (negative = before)
  defaultCurrency: string;
  defaultLanguage: 'en' | 'ar';
}

export function readPaymentSettings(stored: any): PaymentSettings {
  const s = stored || {};
  return {
    timezone: isValidTimeZone(s.timezone) ? s.timezone : 'UTC',
    reminderOffsets: Array.isArray(s.reminderOffsets) && s.reminderOffsets.length ? s.reminderOffsets : DEFAULT_OWNER_OFFSETS,
    overdueWeekly: true,
    reminderHour: Number.isInteger(s.reminderHour) && s.reminderHour >= 0 && s.reminderHour <= 23 ? s.reminderHour : 9,
    reminderMinute: REMINDER_MINUTES.includes(s.reminderMinute) ? s.reminderMinute : 0,
    weeklySummary: s.weeklySummary !== false,
    monthlyReport: true,
    workingDays: WORKING_DAYS.includes(s.workingDays) ? s.workingDays : 'mon_fri',
    customerEmails: !!s.customerEmails,
    customerSchedule: Array.isArray(s.customerSchedule) && s.customerSchedule.length ? s.customerSchedule : DEFAULT_CUSTOMER_SCHEDULE,
    defaultCurrency: cleanCurrency(s.defaultCurrency) || 'USD',
    defaultLanguage: s.defaultLanguage === 'ar' ? 'ar' : 'en',
  };
}

// A customer schedule: 1–8 distinct days from 30 before to 120 after the due date.
export function cleanSchedule(value: unknown): number[] {
  if (!Array.isArray(value)) throw new BadRequestException('Reminder days must be a list');
  const nums = [...new Set(value.map((v) => Math.round(Number(v))))].filter((n) => Number.isFinite(n) && n >= -30 && n <= 120);
  if (!nums.length || nums.length > 8) throw new BadRequestException('Choose between 1 and 8 reminder days (30 days before to 120 after the due date)');
  return nums.sort((a, b) => a - b);
}

export function cleanPaymentSettingsPatch(dto: any, tier?: string): Partial<PaymentSettings> {
  const out: Partial<PaymentSettings> = {};
  if (dto?.timezone !== undefined) {
    if (!isValidTimeZone(dto.timezone)) throw new BadRequestException('Unknown time zone');
    out.timezone = dto.timezone;
  }
  if (dto?.reminderOffsets !== undefined) out.reminderOffsets = cleanOffsets(dto.reminderOffsets);
  if (dto?.weeklySummary !== undefined) out.weeklySummary = !!dto.weeklySummary;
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
  if (dto?.workingDays !== undefined) {
    if (!WORKING_DAYS.includes(dto.workingDays)) throw new BadRequestException('Unknown working week');
    out.workingDays = dto.workingDays;
  }
  if (dto?.defaultCurrency !== undefined) {
    const c = cleanCurrency(dto.defaultCurrency);
    if (!c) throw new BadRequestException('Currency must be a 3-letter code like USD, AED or KES');
    out.defaultCurrency = c;
  }
  if (dto?.defaultLanguage !== undefined) out.defaultLanguage = dto.defaultLanguage === 'ar' ? 'ar' : 'en';
  const pro = isProPlan(tier);
  if (dto?.customerEmails !== undefined) {
    if (dto.customerEmails && !pro) throw new BadRequestException('Automatic reminders to your customers are part of the Pro plan');
    out.customerEmails = !!dto.customerEmails;
  }
  if (dto?.customerSchedule !== undefined) {
    if (!pro) throw new BadRequestException('Reminders to your customers are part of the Pro plan');
    out.customerSchedule = cleanSchedule(dto.customerSchedule);
  }
  return out;
}

// ── Business details (config.payments.business) — shown to customers ──
export interface BusinessProfile {
  businessName: string;
  replyToEmail: string;
  bankDetails: string;
  paymentLink: string;
  mpesa: string;
  address: string;
}
const text = (v: unknown, max: number): string | undefined => {
  if (v === undefined || v === null) return undefined;
  return String(v).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max);
};
const oneLine = (v: unknown, max: number): string | undefined => {
  const s = text(v, max);
  return s === undefined ? undefined : s.replace(/[\r\n]+/g, ' ');
};

export function readBusiness(stored: any): BusinessProfile & { logoUrl: string } {
  const b = stored || {};
  return {
    businessName: b.businessName || '', replyToEmail: b.replyToEmail || '', bankDetails: b.bankDetails || '',
    paymentLink: b.paymentLink || '', mpesa: b.mpesa || '', address: b.address || '', logoUrl: b.logoUrl || '',
  };
}

export function cleanBusinessPatch(dto: any): Partial<BusinessProfile> {
  const out: Partial<BusinessProfile> = {};
  const name = oneLine(dto?.businessName, 120);
  if (name !== undefined) out.businessName = name.replace(/["<>\\]/g, '');
  if (dto?.replyToEmail !== undefined) {
    const e = (oneLine(dto.replyToEmail, 254) || '').toLowerCase();
    if (e && !SIMPLE_EMAIL.test(e)) throw new BadRequestException('The reply-to email is not valid');
    // Replies must reach the business: our own sending addresses never do.
    if (/[@.]logicmate\.io$/.test(e)) throw new BadRequestException('Use your own business email here (for example accounts@yourcompany.com) — replies to a LogicMate address never reach you');
    out.replyToEmail = e;
  }
  const bank = text(dto?.bankDetails, 1000); if (bank !== undefined) out.bankDetails = bank;
  const mpesa = oneLine(dto?.mpesa, 120); if (mpesa !== undefined) out.mpesa = mpesa;
  const addr = text(dto?.address, 300); if (addr !== undefined) out.address = addr;
  if (dto?.paymentLink !== undefined) {
    const l = oneLine(dto.paymentLink, 500) || '';
    if (l && !/^https:\/\/[^\s<>"']+$/i.test(l)) throw new BadRequestException('The payment link must start with https://');
    out.paymentLink = l;
  }
  return out;
}

// What customer emails need before Pro reminders can go out.
export function businessReady(b: BusinessProfile): string | null {
  if (!b.businessName) return 'Add your business name';
  if (!b.replyToEmail) return 'Add the email your customers can reply to';
  if (!b.bankDetails && !b.paymentLink && !b.mpesa) return 'Add how customers pay you (bank details, a payment link or M-Pesa)';
  return null;
}

// ── Invoice fields ──────────────────────────────────────────────────────
export function cleanCurrency(v: unknown): string | null {
  const c = String(v ?? '').trim().toUpperCase();
  return /^[A-Z]{3}$/.test(c) ? c : null;
}

export const money = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

export function cleanAmount(v: unknown, label = 'Amount'): number {
  const n = typeof v === 'string' ? Number(v.replace(/[,\s]/g, '')) : Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1e12) throw new BadRequestException(`${label} must be a number from 0`);
  return money(n);
}

export const nameKey = (s: string) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 200);

// Only these fields can be set by the customer; returns only those present.
export function cleanInvoiceFields(dto: any): Record<string, any> {
  const out: Record<string, any> = {};
  if (!dto || typeof dto !== 'object') return out;
  if (dto.direction !== undefined) {
    if (!['collect', 'pay'].includes(dto.direction)) throw new BadRequestException('Choose "To collect" or "To pay"');
    out.direction = dto.direction;
  }
  const party = oneLine(dto.partyName, 200); if (party !== undefined) out.partyName = party;
  const num = oneLine(dto.invoiceNumber, 80); if (num !== undefined) out.invoiceNumber = num;
  if (dto.currency !== undefined && dto.currency !== '') {
    const c = cleanCurrency(dto.currency);
    if (!c) throw new BadRequestException('Currency must be a 3-letter code like USD, AED or KES');
    out.currency = c;
  }
  if (dto.amount !== undefined && dto.amount !== '') out.amount = cleanAmount(dto.amount);
  for (const k of ['issueDate', 'dueDate'] as const) {
    if (dto[k] === undefined) continue;
    if (dto[k] === '' || dto[k] === null) { out[k] = ''; continue; }
    const d = cleanDate(dto[k]);
    if (!d) throw new BadRequestException(`${k === 'dueDate' ? 'Due date' : 'Issue date'} must be a real date (YYYY-MM-DD)`);
    out[k] = d;
  }
  const notes = text(dto.notes, 2000); if (notes !== undefined) out.notes = notes;
  return out;
}

// What an invoice needs before it can be confirmed (tracked).
export function missingForConfirm(inv: { partyName?: string; amount?: number; dueDate?: string }): string | null {
  if (!inv.partyName) return 'Add who the invoice is from or to';
  if (!(Number(inv.amount) > 0)) return 'Add the amount';
  if (!inv.dueDate) return 'Add the due date';
  return null;
}

export const balanceOf = (inv: { amount?: number; amountPaid?: number }) => money(Math.max(0, (inv.amount || 0) - (inv.amountPaid || 0)));

// Dashboard state of an invoice.
export function invoiceState(inv: { status: string; dueDate?: string; customerAnswer?: string; promisedDate?: string }, today: string): string {
  if (inv.status !== 'open') return inv.status;
  if (inv.customerAnswer === 'claimed_paid') return 'claimed';
  if (inv.customerAnswer === 'disputed') return 'disputed';
  if (inv.customerAnswer === 'promised' && inv.promisedDate && inv.promisedDate >= today) return 'promised';
  if (!inv.dueDate) return 'open';
  const d = daysBetween(today, inv.dueDate);
  if (d < 0) return 'overdue';
  if (d <= 7) return 'due_soon';
  return 'open';
}

// Days-overdue bucket for the dashboard.
export function agingBucket(dueDate: string | undefined, today: string): 'not_due' | 'd1_30' | 'd31_60' | 'd61_90' | 'd90_plus' {
  if (!dueDate) return 'not_due';
  const late = daysBetween(dueDate, today);
  if (late <= 0) return 'not_due';
  if (late <= 30) return 'd1_30';
  if (late <= 60) return 'd31_60';
  if (late <= 90) return 'd61_90';
  return 'd90_plus';
}

// ── Customer reminders ──────────────────────────────────────────────────
export type Tone = 'before' | 'due' | 'reminder' | 'firm' | 'final';

export function toneFor(offset: number, schedule: number[]): Tone {
  const last = Math.max(...schedule);
  if (offset < 0) return 'before';
  if (offset === 0) return 'due';
  if (offset === last && offset >= 14) return 'final';
  if (offset >= 10) return 'firm';
  return 'reminder';
}

// Which customer reminder is due today for one open invoice. At most one
// email per invoice per day, for the latest stage reached; earlier stages
// that were missed (a pause, a late import) are marked sent with it, so
// customers never get a backlog. `first` = nothing was sent before.
export function customerStageDue(
  inv: { dueDate?: string; customerStagesSent?: string[] },
  schedule: number[],
  today: string,
): { offset: number; keys: string[]; isLast: boolean; first: boolean; daysLate: number } | null {
  if (!inv.dueDate || !schedule.length) return null;
  const since = daysBetween(inv.dueDate, today); // days after the due date (negative = before)
  const reached = schedule.filter((o) => since >= o);
  if (!reached.length) return null;
  const sent = new Set(inv.customerStagesSent || []);
  const keys = reached.map((o) => `c:${inv.dueDate}:${o}`).filter((k) => !sent.has(k));
  if (!keys.length) return null;
  const offset = Math.max(...reached);
  return { offset, keys, isLast: offset === Math.max(...schedule), first: sent.size === 0, daysLate: since };
}

// The tone of an email: by how late the invoice is, and never "final" as
// the very first email (e.g. an old invoice imported today).
export function toneForStage(stage: { offset: number; isLast: boolean; first: boolean; daysLate: number }, schedule: number[]): Tone {
  const t = toneFor(stage.offset, schedule);
  if (t === 'final' && stage.first) return stage.daysLate >= 10 ? 'firm' : 'reminder';
  return t;
}

// Working days in the business's own week.
export function isWorkingDay(isoDate: string, week: WorkingDays): boolean {
  if (week === 'all') return true;
  const dow = new Date(`${isoDate}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return week === 'mon_fri' ? dow >= 1 && dow <= 5 : dow >= 0 && dow <= 4;
}

// ── Email wording (Pro, editable; placeholders filled at send time) ─────
export interface Wording { subject: string; body: string }
export const TONES: Tone[] = ['before', 'due', 'reminder', 'firm', 'final'];
export const DEFAULT_WORDING: Record<'en' | 'ar', Record<Tone, Wording>> = {
  en: {
    before: { subject: 'Upcoming payment: {count} invoice(s) from {business}', body: 'Hello {customer},\n\nA friendly reminder that the invoice(s) below will be due soon. If you have already arranged payment, thank you — please ignore this message.' },
    due: { subject: 'Payment due today: {count} invoice(s) from {business}', body: 'Hello {customer},\n\nThe invoice(s) below are due for payment today. Thank you for arranging payment.' },
    reminder: { subject: 'Reminder: {count} invoice(s) from {business} are overdue', body: 'Hello {customer},\n\nOur records show the invoice(s) below are now past their due date. If you have already paid, please let us know using the button below; otherwise we would appreciate payment at your earliest convenience.' },
    firm: { subject: 'Overdue invoice(s) from {business} — please arrange payment', body: 'Hello {customer},\n\nThe invoice(s) below remain unpaid. Please arrange payment, or reply with the date you will pay so we can update our records.' },
    final: { subject: 'Final reminder: overdue invoice(s) from {business}', body: 'Hello {customer},\n\nThis is our final automatic reminder about the invoice(s) below. Please arrange payment or contact us to discuss — we would like to resolve this with you.' },
  },
  ar: {
    before: { subject: 'دفعة قريبة: {count} فاتورة من {business}', body: 'مرحبا {customer}،\n\nنذكركم بإن الفاتورة/الفواتير اللي تحت بتستحق قريب. إذا رتبتوا الدفع، مشكورين — وتقدرون تتجاهلون هالرسالة.' },
    due: { subject: 'الدفع مستحق اليوم: {count} فاتورة من {business}', body: 'مرحبا {customer}،\n\nالفاتورة/الفواتير اللي تحت مستحقة الدفع اليوم. شاكرين لكم ترتيب الدفع.' },
    reminder: { subject: 'تذكير: {count} فاتورة من {business} متأخرة', body: 'مرحبا {customer}،\n\nحسب سجلاتنا الفاتورة/الفواتير اللي تحت فات موعد استحقاقها. إذا دفعتوا، خبرونا من الزر اللي تحت؛ وإذا لا، نقدّر الدفع بأقرب وقت يناسبكم.' },
    firm: { subject: 'فواتير متأخرة من {business} — نرجو ترتيب الدفع', body: 'مرحبا {customer}،\n\nالفاتورة/الفواتير اللي تحت للحين مب مدفوعة. نرجو ترتيب الدفع، أو خبرونا بالتاريخ اللي بتدفعون فيه عشان نحدّث سجلاتنا.' },
    final: { subject: 'تذكير أخير: فواتير متأخرة من {business}', body: 'مرحبا {customer}،\n\nهذا آخر تذكير تلقائي عن الفاتورة/الفواتير اللي تحت. نرجو ترتيب الدفع أو التواصل معنا — نبي نحل الموضوع وياكم.' },
  },
};

export function readWording(stored: any): Record<'en' | 'ar', Record<Tone, Wording>> {
  const out: any = { en: {}, ar: {} };
  for (const lang of ['en', 'ar'] as const) {
    for (const tone of TONES) {
      const s = stored?.[lang]?.[tone];
      out[lang][tone] = {
        subject: typeof s?.subject === 'string' && s.subject.trim() ? s.subject : DEFAULT_WORDING[lang][tone].subject,
        body: typeof s?.body === 'string' && s.body.trim() ? s.body : DEFAULT_WORDING[lang][tone].body,
      };
    }
  }
  return out;
}

// Only the wording the owner changed is kept; the rest follows the defaults.
export function cleanWordingPatch(dto: any): Record<string, Record<string, Wording>> {
  const out: any = {};
  for (const lang of ['en', 'ar'] as const) {
    for (const tone of TONES) {
      const s = dto?.[lang]?.[tone];
      if (!s) continue;
      const subject = oneLine(s.subject, 150) || '';
      const body = text(s.body, 1500) || '';
      if (!subject || !body) throw new BadRequestException('Each email needs a subject and a message');
      if (/<[a-z/!]/i.test(subject + body)) throw new BadRequestException('Email wording is plain text — no HTML');
      out[lang] = out[lang] || {};
      out[lang][tone] = { subject, body };
    }
  }
  return out;
}

export function fillWording(t: string, vars: Record<string, string>): string {
  return t.replace(/\{(customer|business|count|total)\}/g, (_, k) => vars[k] ?? '');
}

// "Acme Supplies via LogicMate" <reminders@notify.logicmate.io> — no quotes,
// angle brackets or line breaks from the business name can reach the header.
export function senderHeader(businessName: string, address: string): string {
  const name = (businessName || 'Your supplier').replace(/["<>\\\r\n]/g, '').trim().slice(0, 80);
  return `"${name} via LogicMate" <${address}>`;
}

export { addDays, daysBetween };
