import { BadRequestException } from '@nestjs/common';
import { SIMPLE_EMAIL, isValidTimeZone, localNow } from '../document-tracker/tracker-rules';

// Pure rules for the Appointment Reminders & Waitlist Automation (owner-agreed
// 2026-12-17): plan limits, settings, reminder stages, time zones, waitlist
// matching, message wording. No database here — unit-tested directly.

export const APPT_PIPELINE_TYPE = 'appointment_reminders';
export const isProPlan = (tier?: string) => tier === 'pro' || tier === 'custom';

// ── Plan limits (hard, server-side) ───────────────────────────────────────
export interface ApptLimits { appointmentsPerMonth: number; emailsPerMonth: number; calendars: number; waitlist: number }
export const APPT_LIMITS: Record<'basic' | 'pro' | 'custom', ApptLimits> = {
  basic: { appointmentsPerMonth: 300, emailsPerMonth: 1000, calendars: 1, waitlist: 0 },
  pro: { appointmentsPerMonth: 3000, emailsPerMonth: 10000, calendars: 10, waitlist: 500 },
  custom: { appointmentsPerMonth: 30000, emailsPerMonth: 100000, calendars: 50, waitlist: 5000 },
};
export const APPT_CUSTOM_MAX: ApptLimits = { appointmentsPerMonth: 5_000_000, emailsPerMonth: 5_000_000, calendars: 500, waitlist: 100_000 };

export function apptLimitsFor(tier?: string, custom?: Partial<ApptLimits> | null): ApptLimits {
  const base = APPT_LIMITS[(tier as keyof typeof APPT_LIMITS)] || APPT_LIMITS.basic;
  if (tier !== 'custom' || !custom) return base;
  const ok = (v: any) => Number.isInteger(v) && v > 0;
  return {
    appointmentsPerMonth: ok(custom.appointmentsPerMonth) ? custom.appointmentsPerMonth! : base.appointmentsPerMonth,
    emailsPerMonth: ok(custom.emailsPerMonth) ? custom.emailsPerMonth! : base.emailsPerMonth,
    calendars: ok(custom.calendars) ? custom.calendars! : base.calendars,
    waitlist: ok(custom.waitlist) ? custom.waitlist! : base.waitlist,
  };
}

export function cleanApptCustomLimits(body: any): ApptLimits {
  const names: Record<keyof ApptLimits, string> = {
    appointmentsPerMonth: 'Appointments a month', emailsPerMonth: 'Reminder emails a month', calendars: 'Calendars', waitlist: 'People on the waitlist',
  };
  const out: any = {};
  for (const k of Object.keys(names) as (keyof ApptLimits)[]) {
    const v = Number(body?.[k]);
    if (!Number.isInteger(v) || v < 1 || v > APPT_CUSTOM_MAX[k]) {
      throw new BadRequestException(`${names[k]} must be a whole number from 1 to ${APPT_CUSTOM_MAX[k].toLocaleString('en-US')}`);
    }
    out[k] = v;
  }
  return out;
}

// ── Settings (config.appointments) ───────────────────────────────────────
// Reminder times are minutes before the appointment. One set for everyone.
export const REMINDER_PRESETS = [4320, 2880, 1440, 720, 240, 180, 120, 60];
export const DEFAULT_REMINDERS = [1440, 120];
export const MORNING_MINUTES = [0, 15, 30, 45];

export interface ApptSettings {
  timezone: string;
  reminders: number[];
  morningEmail: boolean;
  morningHour: number;
  morningMinute: number;
  defaultLanguage: 'en' | 'ar';
  defaultDuration: number;      // minutes, for typed-in appointments
  waitlistOn: boolean;          // Pro
}

export function readApptSettings(stored: any): ApptSettings {
  const s = stored || {};
  const rem = Array.isArray(s.reminders) ? s.reminders.filter((m: any) => REMINDER_PRESETS.includes(m)) : [];
  return {
    timezone: isValidTimeZone(s.timezone) ? s.timezone : 'UTC',
    reminders: rem.length ? [...new Set<number>(rem)].sort((a, b) => b - a).slice(0, 3) : DEFAULT_REMINDERS,
    morningEmail: s.morningEmail !== false,
    morningHour: Number.isInteger(s.morningHour) && s.morningHour >= 0 && s.morningHour <= 23 ? s.morningHour : 8,
    morningMinute: MORNING_MINUTES.includes(s.morningMinute) ? s.morningMinute : 0,
    defaultLanguage: s.defaultLanguage === 'ar' ? 'ar' : 'en',
    defaultDuration: Number.isInteger(s.defaultDuration) && s.defaultDuration >= 5 && s.defaultDuration <= 600 ? s.defaultDuration : 30,
    waitlistOn: s.waitlistOn !== false,
  };
}

export function cleanApptSettingsPatch(dto: any): Partial<ApptSettings> {
  const out: Partial<ApptSettings> = {};
  if (dto?.timezone !== undefined) {
    if (!isValidTimeZone(dto.timezone)) throw new BadRequestException('Unknown time zone');
    out.timezone = dto.timezone;
  }
  if (dto?.reminders !== undefined) {
    if (!Array.isArray(dto.reminders)) throw new BadRequestException('Reminder times must be a list');
    const r = [...new Set<number>(dto.reminders.map((v: any) => Number(v)))];
    if (!r.length || r.length > 3 || r.some((m) => !REMINDER_PRESETS.includes(m))) {
      throw new BadRequestException('Choose 1 to 3 reminder times, from 3 days to 1 hour before');
    }
    out.reminders = r.sort((a, b) => b - a);
  }
  if (dto?.morningEmail !== undefined) out.morningEmail = !!dto.morningEmail;
  if (dto?.morningHour !== undefined) {
    const h = Number(dto.morningHour);
    if (!Number.isInteger(h) || h < 0 || h > 23) throw new BadRequestException('Morning email hour must be 0–23');
    out.morningHour = h;
  }
  if (dto?.morningMinute !== undefined) {
    const m = Number(dto.morningMinute);
    if (!MORNING_MINUTES.includes(m)) throw new BadRequestException('Minute must be 00, 15, 30 or 45');
    out.morningMinute = m;
  }
  if (dto?.defaultLanguage !== undefined) out.defaultLanguage = dto.defaultLanguage === 'ar' ? 'ar' : 'en';
  if (dto?.defaultDuration !== undefined) {
    const d = Number(dto.defaultDuration);
    if (!Number.isInteger(d) || d < 5 || d > 600) throw new BadRequestException('Default length must be 5–600 minutes');
    out.defaultDuration = d;
  }
  if (dto?.waitlistOn !== undefined) out.waitlistOn = !!dto.waitlistOn;
  return out;
}

export const reminderLabel = (m: number) => (m % 1440 === 0 ? `${m / 1440} day${m === 1440 ? '' : 's'} before` : `${m / 60} hour${m === 60 ? '' : 's'} before`);

// ── Business details (shown to clients) ───────────────────────────────────
export interface ApptBusiness { businessName: string; replyToEmail: string; address: string; phone: string; mapUrl: string }
const oneLine = (v: unknown, max: number) => (v === undefined ? undefined : String(v ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max));

export function readApptBusiness(b: any): ApptBusiness {
  b = b || {};
  return { businessName: b.businessName || '', replyToEmail: b.replyToEmail || '', address: b.address || '', phone: b.phone || '', mapUrl: b.mapUrl || '' };
}

export function cleanApptBusinessPatch(dto: any): Partial<ApptBusiness> {
  const out: Partial<ApptBusiness> = {};
  const name = oneLine(dto?.businessName, 120);
  if (name !== undefined) out.businessName = name.replace(/["<>\\]/g, '');
  if (dto?.replyToEmail !== undefined) {
    const e = (oneLine(dto.replyToEmail, 254) || '').toLowerCase();
    if (e && !SIMPLE_EMAIL.test(e)) throw new BadRequestException('The reply-to email is not valid');
    if (/[@.]logicmate\.io$/.test(e)) throw new BadRequestException('Use your own business email here (for example bookings@yourbusiness.com) — replies to a LogicMate address never reach you');
    out.replyToEmail = e;
  }
  const address = oneLine(dto?.address, 300); if (address !== undefined) out.address = address;
  if (dto?.phone !== undefined) out.phone = cleanPhone(dto.phone, true);
  if (dto?.mapUrl !== undefined) {
    const u = (oneLine(dto.mapUrl, 500) || '');
    if (u && !/^https:\/\/[^\s<>"]+$/i.test(u)) throw new BadRequestException('The map link must start with https://');
    out.mapUrl = u;
  }
  return out;
}

export function businessReady(b: ApptBusiness): string | null {
  if (!b.businessName) return 'Add your business name';
  if (!b.replyToEmail) return 'Add the email your clients can reply to';
  return null;
}

// ── Contacts ─────────────────────────────────────────────────────────────
export function cleanPhone(v: unknown, allowEmpty = true): string {
  const p = String(v ?? '').replace(/[^\d+]/g, '').replace(/(?!^)\+/g, '').slice(0, 20);
  if (!p) { if (allowEmpty) return ''; throw new BadRequestException('Add a phone number'); }
  if (!/^\+?\d{6,18}$/.test(p)) throw new BadRequestException('The phone number is not valid (include the country code, e.g. +971…)');
  return p;
}
export function cleanEmail(v: unknown): string {
  const e = String(v ?? '').trim().toLowerCase().slice(0, 254);
  if (e && !SIMPLE_EMAIL.test(e)) throw new BadRequestException('The email is not valid');
  return e;
}
export const nameKey = (s: string) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 200);
// WhatsApp wants digits only, with the country code.
export const waNumber = (phone: string) => String(phone || '').replace(/[^\d]/g, '');

// Pulls an email and a phone number out of free calendar text.
export function contactsFromText(text: string): { email: string; phone: string } {
  const t = String(text || '');
  const email = (t.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/i)?.[0] || '').toLowerCase();
  const raw = t.match(/\+\d[\d\s().-]{6,20}\d/)?.[0] || t.match(/\b0\d[\d\s-]{7,12}\d\b/)?.[0] || '';
  const phone = raw.replace(/[^\d+]/g, '');
  return { email: SIMPLE_EMAIL.test(email) ? email : '', phone: /^\+?\d{7,18}$/.test(phone) ? phone : '' };
}

// ── Time zones ───────────────────────────────────────────────────────────
// Offset (minutes) of a time zone at an instant.
export function tzOffsetMinutes(timeZone: string, at: Date): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(at).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return Math.round((asUtc - at.getTime()) / 60000);
}

// "2026-12-20" + "16:30" in a time zone → the UTC instant.
export function zonedToUtc(date: string, time: string, timeZone: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{1,2}:\d{2}$/.test(time)) throw new BadRequestException('Use a date like 2026-12-20 and a time like 16:30');
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  if (h > 23 || mi > 59) throw new BadRequestException('The time is not valid');
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let utc = guess - tzOffsetMinutes(timeZone, new Date(guess)) * 60000;
  utc = guess - tzOffsetMinutes(timeZone, new Date(utc)) * 60000; // DST edge
  const out = new Date(utc);
  if (Number.isNaN(out.getTime())) throw new BadRequestException('The date is not valid');
  return out;
}

export function localParts(at: Date, timeZone: string) {
  const l = localNow(timeZone, at);
  return { date: l.date, time: `${String(l.hour).padStart(2, '0')}:${String(l.minute).padStart(2, '0')}`, dow: new Date(`${l.date}T00:00:00Z`).getUTCDay(), minutes: l.hour * 60 + l.minute };
}

export function fmtWhen(at: Date, timeZone: string, lang: 'en' | 'ar' = 'en'): string {
  try {
    return new Intl.DateTimeFormat(lang === 'ar' ? 'ar-AE' : 'en-GB', {
      timeZone, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
    }).format(at);
  } catch { return at.toISOString(); }
}

// ── Reminder stages ──────────────────────────────────────────────────────
// Which reminder to send now. Reached stages are all marked; only the latest
// is sent — and a stage reached more than 30 minutes late is skipped silently
// when a later stage is still to come (no two messages within the hour).
export function reminderDue(
  appt: { startAt: Date | string; remindersSent?: string[] }, reminders: number[], now = new Date(),
): { send: boolean; mark: string[]; offset: number } | null {
  const start = new Date(appt.startAt).getTime();
  if (start <= now.getTime()) return null;
  const sent = new Set(appt.remindersSent || []);
  const offsets = [...reminders].sort((a, b) => b - a);
  const reached = offsets.filter((m) => now.getTime() >= start - m * 60000 && !sent.has(`r:${m}`));
  if (!reached.length) return null;
  const latest = reached[reached.length - 1];
  const later = offsets.some((m) => m < latest && !sent.has(`r:${m}`) && now.getTime() < start - m * 60000);
  const late = now.getTime() - (start - latest * 60000) > 30 * 60000;
  return { send: !(late && later), mark: reached.map((m) => `r:${m}`), offset: latest };
}

// ── Waitlist ─────────────────────────────────────────────────────────────
export const OFFER_BATCH = 3;
export const OFFER_MINUTES = 30;
export const OFFER_CUTOFF_MINUTES = 120;     // never offer a slot starting within 2 hours
export const OFFERS_PER_DAY = 3;

export interface WaitlistWant {
  service?: string; calendarId?: string; days?: number[]; fromMinute?: number; toMinute?: number; dateFrom?: string; dateTo?: string;
}

// Does a freed slot suit this person? Times are in the business time zone.
export function slotMatches(want: WaitlistWant, slot: { startAt: Date; service?: string; calendarId?: string }, timeZone: string): boolean {
  const l = localParts(slot.startAt, timeZone);
  if (want.service && slot.service && nameKey(want.service) !== nameKey(slot.service)) return false;
  if (want.calendarId && slot.calendarId && want.calendarId !== slot.calendarId) return false;
  if (want.days?.length && !want.days.includes(l.dow)) return false;
  if (Number.isInteger(want.fromMinute) && l.minutes < want.fromMinute!) return false;
  if (Number.isInteger(want.toMinute) && l.minutes > want.toMinute!) return false;
  if (want.dateFrom && l.date < want.dateFrom) return false;
  if (want.dateTo && l.date > want.dateTo) return false;
  return true;
}

export function offerExpiry(slotStart: Date, now = new Date()): Date {
  return new Date(Math.min(now.getTime() + OFFER_MINUTES * 60000, slotStart.getTime() - OFFER_CUTOFF_MINUTES * 60000));
}

// ── Wording (EN/AR defaults; editable on Pro, plain text) ─────────────────
export interface ApptWording { subject: string; body: string }
export const DEFAULT_APPT_WORDING: Record<'en' | 'ar', { reminder: ApptWording; offer: ApptWording }> = {
  en: {
    reminder: { subject: 'Reminder: your appointment with {business} on {when}', body: 'Hello {client},\n\nThis is a reminder of your appointment with {business}.\nPlease confirm, or let us know if you can\'t come so we can offer the time to someone else.' },
    offer: { subject: 'A slot just opened at {business}: {when}', body: 'Hello {client},\n\nA slot you were waiting for has opened up. It goes to the first person who takes it.' },
  },
  ar: {
    reminder: { subject: 'تذكير: موعدك مع {business} يوم {when}', body: 'مرحبا {client}،\n\nهذا تذكير بموعدك مع {business}.\nنرجو تأكيد الموعد، أو خبرنا إذا ما تقدر تجي عشان نعطي الوقت لأحد ثاني.' },
    offer: { subject: 'موعد فاضي الحين عند {business}: {when}', body: 'مرحبا {client}،\n\nفضى موعد كنت تنتظره. الموعد لأول واحد ياخذه.' },
  },
};
export type ApptWordingSet = typeof DEFAULT_APPT_WORDING;

export function readApptWording(stored: any): ApptWordingSet {
  const out: any = JSON.parse(JSON.stringify(DEFAULT_APPT_WORDING));
  for (const lang of ['en', 'ar'] as const) for (const k of ['reminder', 'offer'] as const) {
    const w = stored?.[lang]?.[k];
    if (w?.subject) out[lang][k].subject = String(w.subject);
    if (w?.body) out[lang][k].body = String(w.body);
  }
  return out;
}

export function cleanApptWordingPatch(dto: any): any {
  const out: any = {};
  for (const lang of ['en', 'ar'] as const) for (const k of ['reminder', 'offer'] as const) {
    const w = dto?.[lang]?.[k];
    if (!w) continue;
    const subject = String(w.subject ?? '').replace(/[\r\n]+/g, ' ').trim();
    const body = String(w.body ?? '').replace(/\r/g, '').trim();
    if (!subject || subject.length > 150) throw new BadRequestException('The subject must be 1–150 characters');
    if (!body || body.length > 1500) throw new BadRequestException('The message must be 1–1,500 characters');
    if (/<[a-z/!]/i.test(subject + body)) throw new BadRequestException('Plain text only — no HTML');
    out[`${lang}.${k}`] = { subject, body };
  }
  if (dto?.reset === true) return { reset: true };
  if (!Object.keys(out).length) throw new BadRequestException('Nothing to save');
  return out;
}

export function fillApptWording(text: string, v: { client: string; business: string; when: string; service?: string }): string {
  return text.replace(/\{client\}/g, v.client || '').replace(/\{business\}/g, v.business || '').replace(/\{when\}/g, v.when || '').replace(/\{service\}/g, v.service || '');
}

export function senderHeader(businessName: string, address: string): string {
  const name = String(businessName || 'Your appointment').replace(/["<>\\\r\n]/g, '').slice(0, 70);
  return `"${name} via LogicMate" <${address}>`;
}

// ── Stats ────────────────────────────────────────────────────────────────
export function noShowRate(attended: number, noShows: number): number | null {
  const n = attended + noShows;
  return n ? Math.round((noShows / n) * 1000) / 10 : null;
}
export const REPEAT_NO_SHOWS = 2;
