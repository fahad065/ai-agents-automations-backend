import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { lookup } from 'dns/promises';
import { isIP } from 'net';
import { RRule, rrulestr } from 'rrule';
import * as Sentry from '@sentry/nestjs';
import { ActivityAction } from '../activity-logs/schemas/activity-log.schema';
import { ACTIVE_APPT, Appointment, AppointmentDocument, ApptStatus } from './schemas/appointment.schema';
import { ApptClient, ApptClientDocument } from './schemas/appt-client.schema';
import { PIPELINE_FILTER, PipelineUserService, PipelineUserServiceDocument, UserServiceStatus } from '../userservices/schemas/userservice.schema';
import { APPT_PIPELINE_TYPE, contactsFromText, isProPlan, zonedToUtc } from './appointment-rules';
import { AppointmentRemindersService, Caller, apiBase, frontendUrl } from './appointment-reminders.service';

// Reads appointments from the business's calendars (never writes to them):
// a private calendar link (.ics — every plan), and on Pro Google Calendar,
// Outlook / Microsoft 365 (sign-in, read-only) and Calendly (personal access
// token). Checked every 15 minutes; tokens and links are stored encrypted.

export interface CalEvent {
  externalId: string; title: string; text: string; start: Date; end: Date; cancelled: boolean;
  attendees: { name: string; email: string }[]; phone?: string; service?: string;
}

const WINDOW_BACK_MS = 86400000;
const WINDOW_AHEAD_MS = 60 * 86400000;
const MAX_ICS_BYTES = 5 * 1024 * 1024;
const MAX_EVENTS = 3000;
const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/calendar.readonly openid email';
const MS_SCOPE = 'offline_access Calendars.Read User.Read';

const WINDOWS_TZ: Record<string, string> = {
  'Arabian Standard Time': 'Asia/Dubai', 'Arab Standard Time': 'Asia/Riyadh', 'E. Africa Standard Time': 'Africa/Nairobi',
  'GMT Standard Time': 'Europe/London', 'Greenwich Standard Time': 'Atlantic/Reykjavik', 'India Standard Time': 'Asia/Kolkata',
  'Pakistan Standard Time': 'Asia/Karachi', 'Eastern Standard Time': 'America/New_York', 'Pacific Standard Time': 'America/Los_Angeles',
  'Central Standard Time': 'America/Chicago', 'Mountain Standard Time': 'America/Denver', 'W. Europe Standard Time': 'Europe/Berlin',
  'Romance Standard Time': 'Europe/Paris', 'Egypt Standard Time': 'Africa/Cairo', 'South Africa Standard Time': 'Africa/Johannesburg',
  'Singapore Standard Time': 'Asia/Singapore', 'AUS Eastern Standard Time': 'Australia/Sydney', 'Turkey Standard Time': 'Europe/Istanbul',
  'Arabic Standard Time': 'Asia/Baghdad', 'UTC': 'UTC', 'Coordinated Universal Time': 'UTC',
};

// ── .ics parsing (RFC 5545, the parts calendars actually publish) ─────────
function parseIcsDate(value: string, params: Record<string, string>, fallbackTz: string): { at: Date; allDay: boolean } | null {
  const v = value.trim();
  if (params.VALUE === 'DATE' || /^\d{8}$/.test(v)) return { at: new Date(`${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}T00:00:00Z`), allDay: true };
  const m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/);
  if (!m) return null;
  if (m[7]) return { at: new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0))), allDay: false };
  let tz = params.TZID ? params.TZID.replace(/^"|"$/g, '') : fallbackTz;
  tz = WINDOWS_TZ[tz] || tz;
  try { return { at: zonedToUtc(`${m[1]}-${m[2]}-${m[3]}`, `${m[4]}:${m[5]}`, tz), allDay: false }; } catch {
    return { at: zonedToUtc(`${m[1]}-${m[2]}-${m[3]}`, `${m[4]}:${m[5]}`, fallbackTz), allDay: false };
  }
}

const icsText = (s: string) => s.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');

export function parseIcs(raw: string, fallbackTz: string, from: Date, to: Date): CalEvent[] {
  const lines = raw.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const events: any[] = [];
  let cur: any = null;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { cur = { props: {} as Record<string, { value: string; params: Record<string, string> }[]> }; continue; }
    if (line === 'END:VEVENT') { if (cur) events.push(cur); cur = null; continue; }
    if (!cur) continue;
    const i = line.indexOf(':');
    if (i < 1) continue;
    const [name, ...paramParts] = line.slice(0, i).split(';');
    const params: Record<string, string> = {};
    for (const p of paramParts) { const [k, ...rest] = p.split('='); params[k.toUpperCase()] = rest.join('='); }
    (cur.props[name.toUpperCase()] ||= []).push({ value: line.slice(i + 1), params });
  }
  const get = (e: any, k: string) => e.props[k]?.[0];
  const out: CalEvent[] = [];
  const overrides = new Map<string, any>();
  for (const e of events) if (get(e, 'RECURRENCE-ID')) overrides.set(`${get(e, 'UID')?.value}|${parseIcsDate(get(e, 'RECURRENCE-ID').value, get(e, 'RECURRENCE-ID').params, fallbackTz)?.at.getTime()}`, e);

  const build = (e: any, start: Date, end: Date, id: string): CalEvent => {
    const attendees = (e.props.ATTENDEE || []).map((a: any) => ({
      name: icsText(String(a.params.CN || '').replace(/^"|"$/g, '')), email: String(a.value || '').replace(/^mailto:/i, '').toLowerCase(),
    })).filter((a: any) => a.email || a.name);
    const title = icsText(get(e, 'SUMMARY')?.value || '');
    const text = [title, icsText(get(e, 'DESCRIPTION')?.value || ''), icsText(get(e, 'LOCATION')?.value || '')].join('\n');
    return { externalId: id.slice(0, 300), title, text, start, end, cancelled: String(get(e, 'STATUS')?.value || '').toUpperCase() === 'CANCELLED', attendees };
  };

  for (const e of events) {
    if (out.length >= MAX_EVENTS) break;
    const uid = get(e, 'UID')?.value || '';
    const ds = get(e, 'DTSTART');
    if (!uid || !ds) continue;
    const s = parseIcsDate(ds.value, ds.params, fallbackTz);
    if (!s || s.allDay) continue;
    const de = get(e, 'DTEND');
    const eParsed = de ? parseIcsDate(de.value, de.params, fallbackTz) : null;
    const dur = eParsed ? Math.max(5 * 60000, eParsed.at.getTime() - s.at.getTime()) : 30 * 60000;
    if (get(e, 'RECURRENCE-ID')) {
      if (s.at >= from && s.at <= to) out.push(build(e, s.at, new Date(s.at.getTime() + dur), `${uid}|${parseIcsDate(get(e, 'RECURRENCE-ID').value, get(e, 'RECURRENCE-ID').params, fallbackTz)?.at.toISOString()}`));
      continue;
    }
    const rr = get(e, 'RRULE');
    if (!rr) {
      if (s.at >= from && s.at <= to) out.push(build(e, s.at, new Date(s.at.getTime() + dur), uid));
      continue;
    }
    // Recurring: expand in "floating" local time, then convert each to UTC.
    const tz = WINDOWS_TZ[ds.params.TZID] || ds.params.TZID?.replace(/^"|"$/g, '') || (/Z$/.test(ds.value) ? 'UTC' : fallbackTz);
    const m = ds.value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})/);
    if (!m) continue;
    const floatingStart = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]));
    let rule: RRule;
    try { rule = rrulestr(`RRULE:${rr.value}`, { dtstart: floatingStart }) as RRule; } catch { continue; }
    const exdates = new Set<number>((e.props.EXDATE || []).flatMap((x: any) => x.value.split(',').map((v: string) => parseIcsDate(v, x.params, fallbackTz)?.at.getTime())).filter(Boolean));
    const pad = 2 * 86400000;
    const occ = rule.between(new Date(from.getTime() - pad), new Date(to.getTime() + pad), true).slice(0, 500);
    for (const f of occ) {
      const iso = f.toISOString();
      let at: Date;
      try { at = tz === 'UTC' ? f : zonedToUtc(iso.slice(0, 10), iso.slice(11, 16), tz); } catch { continue; }
      if (at < from || at > to || exdates.has(at.getTime())) continue;
      const ov = overrides.get(`${uid}|${at.getTime()}`);
      if (ov) continue; // the override itself is added above
      out.push(build(e, at, new Date(at.getTime() + dur), `${uid}|${at.toISOString()}`));
    }
  }
  return out;
}

// Private/internal addresses a calendar link may never point to.
function privateIp(ip: string): boolean {
  if (ip.includes(':')) {
    const v = ip.toLowerCase();
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('::ffff:127.') || v.startsWith('::ffff:10.') || v.startsWith('::ffff:192.168.');
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

export function normaliseIcsUrl(input: string): URL {
  let s = String(input || '').trim();
  if (/^webcals?:\/\//i.test(s)) s = s.replace(/^webcals?:\/\//i, 'https://');
  let u: URL;
  try { u = new URL(s); } catch { throw new BadRequestException('That doesn\'t look like a calendar link'); }
  if (u.protocol !== 'https:') throw new BadRequestException('The calendar link must start with https:// (or webcal://)');
  if (u.username || u.password) throw new BadRequestException('That calendar link isn\'t supported');
  if (isIP(u.hostname) || /^(localhost|.*\.local|.*\.internal)$/i.test(u.hostname)) throw new BadRequestException('That calendar link isn\'t supported');
  return u;
}

@Injectable()
export class CalendarSyncService {
  private readonly logger = new Logger(CalendarSyncService.name);

  constructor(
    @InjectModel(Appointment.name) private apptModel: Model<AppointmentDocument>,
    @InjectModel(ApptClient.name) private clientModel: Model<ApptClientDocument>,
    @InjectModel(PipelineUserService.name) private serviceModel: Model<PipelineUserServiceDocument>,
    private appts: AppointmentRemindersService,
    private config: ConfigService,
  ) {}

  // ── Safe fetching ───────────────────────────────────────────────────────
  private async safeFetch(urlStr: string, init: RequestInit = {}, maxBytes = MAX_ICS_BYTES): Promise<string> {
    let url = normaliseIcsUrl(urlStr);
    for (let hop = 0; hop < 4; hop++) {
      if (process.env.APP_ENV !== 'test') {
        const addrs: { address: string }[] = await lookup(url.hostname, { all: true }).catch(() => []);
        if (!addrs.length || addrs.some((a) => privateIp(a.address))) throw new Error('The calendar address could not be reached');
      }
      const res = await fetch(url.toString(), { ...init, redirect: 'manual', signal: AbortSignal.timeout(15000) });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get('location');
        if (!loc) throw new Error('The calendar link redirected nowhere');
        url = normaliseIcsUrl(new URL(loc, url).toString());
        continue;
      }
      if (!res.ok) throw new Error(`The calendar answered ${res.status}`);
      const len = Number(res.headers.get('content-length') || 0);
      if (len > maxBytes) throw new Error('The calendar is too large');
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) throw new Error('The calendar is too large');
      return buf.toString('utf8');
    }
    throw new Error('Too many redirects');
  }

  private async json(url: string, init: RequestInit): Promise<any> {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = body?.error_description || body?.error?.message || body?.message || (typeof body?.error === 'string' ? body.error : '') || `HTTP ${res.status}`;
      const err: any = new Error(String(msg).slice(0, 200));
      err.status = res.status;
      throw err;
    }
    return body;
  }

  // ── Calendar list management ────────────────────────────────────────────
  private cals(row: any): any[] { return row.config?.appointments?.calendars || []; }

  private assertRoomForCalendar(row: any, kind: string) {
    const max = this.appts.limitsOf(row).calendars;
    if (this.cals(row).length >= max) {
      throw new BadRequestException(max === 1 ? 'Basic includes 1 calendar link — remove it first, or move to Pro for up to 10 calendars.' : `Your plan includes up to ${max} calendars.`);
    }
    if (kind !== 'ics' && !isProPlan(row.plan?.tier)) throw new BadRequestException('Google Calendar, Outlook and Calendly sign-in are part of the Pro plan.');
  }

  private cleanLabel(body: any, fallback: string) {
    return {
      label: String(body?.label || fallback).replace(/[\r\n\t]+/g, ' ').trim().slice(0, 60) || fallback,
      service: String(body?.service || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 120),
    };
  }

  private async pushCalendar(row: any, cal: any) {
    const id = randomBytes(6).toString('hex');
    await this.serviceModel.updateOne({ _id: row._id }, { $push: { 'config.appointments.calendars': { id, ...cal, createdAt: new Date() } } });
    const fresh: any = await this.serviceModel.findById(row._id).lean();
    this.syncOne(fresh, id).catch((e) => this.appts.report(e, row));
    return id;
  }

  async addIcs(serviceId: string, caller: Caller, body: any) {
    const row = await this.appts.service(serviceId, caller);
    this.appts.assertLive(row);
    this.assertRoomForCalendar(row, 'ics');
    const u = normaliseIcsUrl(body?.url);
    const raw = await this.safeFetch(u.toString()).catch((e) => { throw new BadRequestException(`We couldn't read that calendar: ${e.message}`); });
    if (!/BEGIN:VCALENDAR/i.test(raw)) throw new BadRequestException('That link didn\'t return a calendar (.ics). Copy the "secret address in iCal format" or the calendar\'s ICS link.');
    const { label, service } = this.cleanLabel(body, u.hostname.replace(/^www\./, ''));
    await this.pushCalendar(row, { kind: 'ics', label, service, url: this.appts.seal(u.toString()), urlHint: u.hostname });
    return this.appts.summary(serviceId, caller);
  }

  async addCalendly(serviceId: string, caller: Caller, body: any) {
    const row = await this.appts.service(serviceId, caller);
    this.appts.assertLive(row);
    this.assertRoomForCalendar(row, 'calendly');
    const tok = String(body?.token || '').trim();
    if (tok.length < 20 || tok.length > 2000 || /\s/.test(tok)) throw new BadRequestException('Paste the Calendly personal access token');
    const me = await this.json('https://api.calendly.com/users/me', { headers: { Authorization: `Bearer ${tok}` } })
      .catch((e) => { throw new BadRequestException(`Calendly didn't accept that token: ${e.message}`); });
    const { label, service } = this.cleanLabel(body, 'Calendly');
    await this.pushCalendar(row, {
      kind: 'calendly', label, service, token: this.appts.seal(tok), userUri: me?.resource?.uri || '', accountEmail: me?.resource?.email || '',
    });
    return this.appts.summary(serviceId, caller);
  }

  async removeCalendar(serviceId: string, id: string, caller: Caller) {
    const row = await this.appts.service(serviceId, caller);
    const cal = this.cals(row).find((c) => c.id === id);
    if (!cal) throw new BadRequestException('Calendar not found');
    await this.serviceModel.updateOne({ _id: row._id }, { $pull: { 'config.appointments.calendars': { id } } });
    // Future appointments that only came from this calendar would otherwise keep getting reminders.
    await this.apptModel.deleteMany({ userserviceId: row._id, calendarId: id, source: 'calendar', startAt: { $gt: new Date() }, status: { $in: ACTIVE_APPT } });
    await this.appts.logAdmin(caller, row, ActivityAction.UPDATE, `Admin removed calendar "${cal.label}"`);
    return this.appts.summary(serviceId, caller);
  }

  async syncNow(serviceId: string, caller: Caller) {
    const row = await this.appts.service(serviceId, caller);
    this.appts.assertLive(row);
    const claimed = await this.serviceModel.updateOne(
      { _id: row._id, $or: [{ 'config.appointments.lastManualSync': { $exists: false } }, { 'config.appointments.lastManualSync': { $lt: new Date(Date.now() - 60000) } }] },
      { $set: { 'config.appointments.lastManualSync': new Date() } },
    );
    if (!claimed.modifiedCount) throw new BadRequestException('Calendars were checked less than a minute ago');
    const fresh: any = await this.serviceModel.findById(row._id).lean();
    for (const c of this.cals(fresh)) await this.syncOne(fresh, c.id);
    return this.appts.summary(serviceId, caller);
  }

  // ── OAuth (Google / Microsoft), server side, read-only ──────────────────
  private signState(payload: object): string {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = createHmac('sha256', String(this.config.get('JWT_SECRET') || '')).update(body).digest('base64url');
    return `${body}.${sig}`;
  }

  private readState(state: string): any {
    const [body, sig] = String(state || '').split('.');
    if (!body || !sig || !this.config.get('JWT_SECRET')) return null;
    const want = createHmac('sha256', String(this.config.get('JWT_SECRET'))).update(body).digest();
    const got = Buffer.from(sig, 'base64url');
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    return p.exp > Date.now() ? p : null;
  }

  private redirectUri(kind: 'google' | 'outlook') { return `${apiBase()}/appointment-reminders/oauth/${kind}/callback`; }

  async oauthStart(serviceId: string, caller: Caller, kind: 'google' | 'outlook') {
    const row = await this.appts.service(serviceId, caller);
    this.appts.assertLive(row);
    this.assertRoomForCalendar(row, kind);
    const state = this.signState({ sid: String(row._id), uid: caller.userId, kind, exp: Date.now() + 15 * 60000, n: randomBytes(6).toString('hex') });
    if (kind === 'google') {
      const c = this.appts.googleCreds();
      if (!c.id || !c.secret) throw new BadRequestException('Google Calendar sign-in isn\'t switched on yet — use a calendar link for now.');
      const q = new URLSearchParams({ client_id: c.id, redirect_uri: this.redirectUri('google'), response_type: 'code', scope: GOOGLE_SCOPE, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false', state });
      return { url: `https://accounts.google.com/o/oauth2/v2/auth?${q}` };
    }
    const c = this.appts.msCreds();
    if (!c.id || !c.secret) throw new BadRequestException('Outlook sign-in isn\'t switched on yet — use a calendar link for now.');
    const q = new URLSearchParams({ client_id: c.id, redirect_uri: this.redirectUri('outlook'), response_type: 'code', scope: MS_SCOPE, response_mode: 'query', prompt: 'select_account', state });
    return { url: `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?${q}` };
  }

  // The provider sends the browser here; we keep the refresh token (sealed)
  // as a pending account and send the owner back to pick calendars.
  async oauthCallback(kind: 'google' | 'outlook', code: string, state: string, error?: string): Promise<string> {
    const p = this.readState(state);
    const back = (sid: string, q: string) => `${frontendUrl()}/dashboard/modules/${sid}?tab=calendars&${q}`;
    if (!p || p.kind !== kind) return `${frontendUrl()}/dashboard/modules`;
    if (error || !code) return back(p.sid, 'calendar_error=cancelled');
    try {
      const row = await this.appts.service(p.sid, { userId: p.uid, isAdmin: false }).catch(() => this.appts.service(p.sid, { userId: p.uid, isAdmin: true }));
      let refresh = ''; let email = '';
      if (kind === 'google') {
        const c = this.appts.googleCreds();
        const t = await this.json('https://oauth2.googleapis.com/token', {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ code, client_id: c.id, client_secret: c.secret, redirect_uri: this.redirectUri('google'), grant_type: 'authorization_code' }),
        });
        refresh = t.refresh_token || '';
        try { email = JSON.parse(Buffer.from(String(t.id_token || '').split('.')[1] || '', 'base64url').toString()).email || ''; } catch { /* optional */ }
      } else {
        const c = this.appts.msCreds();
        const t = await this.json('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ code, client_id: c.id, client_secret: c.secret, redirect_uri: this.redirectUri('outlook'), grant_type: 'authorization_code', scope: MS_SCOPE }),
        });
        refresh = t.refresh_token || '';
        const me = await this.json('https://graph.microsoft.com/v1.0/me', { headers: { Authorization: `Bearer ${t.access_token}` } }).catch(() => ({}));
        email = me?.mail || me?.userPrincipalName || '';
      }
      if (!refresh) return back(p.sid, 'calendar_error=no_offline_access');
      await this.serviceModel.updateOne({ _id: row._id }, {
        $set: { 'config.appointments.pendingAccount': { kind, refreshToken: this.appts.seal(refresh), accountEmail: String(email).slice(0, 254), at: new Date() } },
      });
      return back(p.sid, `pick=${kind}`);
    } catch (e: any) {
      this.appts.report(e, { _id: p.sid, userId: p.uid });
      return back(p.sid, 'calendar_error=failed');
    }
  }

  private async accessToken(kind: 'google' | 'outlook', sealedRefresh: string): Promise<{ token: string; newRefresh?: string }> {
    const refresh = this.appts.open(sealedRefresh);
    if (!refresh) throw new Error('Sign-in expired — reconnect the calendar');
    if (kind === 'google') {
      const c = this.appts.googleCreds();
      const t = await this.json('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, refresh_token: refresh, grant_type: 'refresh_token' }),
      });
      return { token: t.access_token };
    }
    const c = this.appts.msCreds();
    const t = await this.json('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, refresh_token: refresh, grant_type: 'refresh_token', scope: MS_SCOPE }),
    });
    return { token: t.access_token, newRefresh: t.refresh_token && t.refresh_token !== refresh ? t.refresh_token : undefined };
  }

  // Calendars of the account that just signed in, for the owner to pick.
  async remoteCalendars(serviceId: string, caller: Caller) {
    const row = await this.appts.service(serviceId, caller);
    const p = row.config?.appointments?.pendingAccount;
    if (!p || Date.now() - new Date(p.at).getTime() > 2 * 3600000) throw new BadRequestException('Sign in again to choose calendars');
    const { token } = await this.accessToken(p.kind, p.refreshToken);
    if (p.kind === 'google') {
      const r = await this.json('https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=250&minAccessRole=reader', { headers: { Authorization: `Bearer ${token}` } });
      return { kind: 'google', accountEmail: p.accountEmail, calendars: (r.items || []).map((c: any) => ({ id: c.id, name: c.summaryOverride || c.summary || c.id, primary: !!c.primary })) };
    }
    const r = await this.json('https://graph.microsoft.com/v1.0/me/calendars?$top=100&$select=id,name,isDefaultCalendar', { headers: { Authorization: `Bearer ${token}` } });
    return { kind: 'outlook', accountEmail: p.accountEmail, calendars: (r.value || []).map((c: any) => ({ id: c.id, name: c.name, primary: !!c.isDefaultCalendar })) };
  }

  async addRemote(serviceId: string, caller: Caller, body: any) {
    const row = await this.appts.service(serviceId, caller);
    this.appts.assertLive(row);
    const p = row.config?.appointments?.pendingAccount;
    if (!p) throw new BadRequestException('Sign in again to choose calendars');
    this.assertRoomForCalendar(row, p.kind);
    const remoteId = String(body?.remoteId || '').slice(0, 300);
    if (!remoteId) throw new BadRequestException('Pick a calendar');
    if (this.cals(row).some((c) => c.kind === p.kind && c.remoteId === remoteId)) throw new BadRequestException('That calendar is already connected');
    const { label, service } = this.cleanLabel(body, p.kind === 'google' ? 'Google Calendar' : 'Outlook');
    await this.pushCalendar(row, { kind: p.kind, label, service, remoteId, refreshToken: p.refreshToken, accountEmail: p.accountEmail });
    return this.appts.summary(serviceId, caller);
  }

  // ── Reading events ──────────────────────────────────────────────────────
  private async fetchEvents(row: any, cal: any, from: Date, to: Date): Promise<CalEvent[]> {
    const tz = this.appts.tz(row);
    if (cal.kind === 'ics') return parseIcs(await this.safeFetch(this.appts.open(cal.url)), tz, from, to);
    if (cal.kind === 'google') {
      const { token } = await this.accessToken('google', cal.refreshToken);
      const out: CalEvent[] = [];
      let pageToken = '';
      for (let i = 0; i < 10; i++) {
        const q = new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', showDeleted: 'true', maxResults: '2500', ...(pageToken ? { pageToken } : {}) });
        const r = await this.json(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal.remoteId)}/events?${q}`, { headers: { Authorization: `Bearer ${token}` } });
        for (const e of r.items || []) {
          if (!e.start?.dateTime) continue;
          out.push({
            externalId: e.id, title: e.summary || '', text: [e.summary, e.description, e.location].filter(Boolean).join('\n'),
            start: new Date(e.start.dateTime), end: new Date(e.end?.dateTime || e.start.dateTime), cancelled: e.status === 'cancelled',
            attendees: (e.attendees || []).filter((a: any) => !a.self && !a.organizer && !a.resource).map((a: any) => ({ name: a.displayName || '', email: String(a.email || '').toLowerCase() })),
          });
        }
        if (!r.nextPageToken) break;
        pageToken = r.nextPageToken;
      }
      return out;
    }
    if (cal.kind === 'outlook') {
      const { token, newRefresh } = await this.accessToken('outlook', cal.refreshToken);
      if (newRefresh) await this.serviceModel.updateOne({ _id: row._id, 'config.appointments.calendars.id': cal.id }, { $set: { 'config.appointments.calendars.$.refreshToken': this.appts.seal(newRefresh) } });
      const out: CalEvent[] = [];
      let url = `https://graph.microsoft.com/v1.0/me/calendars/${encodeURIComponent(cal.remoteId)}/calendarView?${new URLSearchParams({
        startDateTime: from.toISOString(), endDateTime: to.toISOString(), $top: '500', $select: 'id,subject,bodyPreview,start,end,isCancelled,isAllDay,attendees,location',
      })}`;
      for (let i = 0; i < 10 && url; i++) {
        const r = await this.json(url, { headers: { Authorization: `Bearer ${token}`, Prefer: 'outlook.timezone="UTC"' } });
        for (const e of r.value || []) {
          if (e.isAllDay || !e.start?.dateTime) continue;
          out.push({
            externalId: e.id, title: e.subject || '', text: [e.subject, e.bodyPreview, e.location?.displayName].filter(Boolean).join('\n'),
            start: new Date(`${String(e.start.dateTime).slice(0, 19)}Z`), end: new Date(`${String(e.end.dateTime).slice(0, 19)}Z`), cancelled: !!e.isCancelled,
            attendees: (e.attendees || []).filter((a: any) => a.type !== 'resource').map((a: any) => ({ name: a.emailAddress?.name || '', email: String(a.emailAddress?.address || '').toLowerCase() })),
          });
        }
        url = r['@odata.nextLink'] || '';
      }
      return out;
    }
    if (cal.kind === 'calendly') {
      const tok = this.appts.open(cal.token);
      const out: CalEvent[] = [];
      for (const status of ['active', 'canceled']) {
        let url = `https://api.calendly.com/scheduled_events?${new URLSearchParams({ user: cal.userUri, min_start_time: from.toISOString(), max_start_time: to.toISOString(), status, count: '100' })}`;
        for (let i = 0; i < 10 && url; i++) {
          const r = await this.json(url, { headers: { Authorization: `Bearer ${tok}` } });
          for (const e of r.collection || []) {
            const inv = await this.json(`${e.uri}/invitees?count=10`, { headers: { Authorization: `Bearer ${tok}` } }).catch(() => ({ collection: [] }));
            const first = (inv.collection || [])[0] || {};
            const phoneQa = (first.questions_and_answers || []).map((q: any) => `${q.question}: ${q.answer}`).join('\n');
            out.push({
              externalId: String(e.uri).split('/').pop() || e.uri, title: e.name || '', service: e.name || '',
              text: [e.name, phoneQa, first.text_reminder_number || ''].join('\n'), start: new Date(e.start_time), end: new Date(e.end_time),
              cancelled: status === 'canceled', attendees: first.email ? [{ name: first.name || '', email: String(first.email).toLowerCase() }] : [],
              phone: first.text_reminder_number || '',
            });
          }
          url = r.pagination?.next_page || '';
        }
      }
      return out;
    }
    return [];
  }

  // Brings one calendar's appointments up to date.
  async syncOne(row: any, calId: string): Promise<{ added: number; updated: number; cancelled: number }> {
    const cal = this.cals(row).find((c) => c.id === calId);
    const res = { added: 0, updated: 0, cancelled: 0 };
    if (!cal) return res;
    const started = new Date();
    const from = new Date(started.getTime() - WINDOW_BACK_MS);
    const to = new Date(started.getTime() + WINDOW_AHEAD_MS);
    let events: CalEvent[];
    try {
      events = await this.fetchEvents(row, cal, from, to);
    } catch (e: any) {
      await this.serviceModel.updateOne({ _id: row._id, 'config.appointments.calendars.id': calId }, {
        $set: { 'config.appointments.calendars.$.lastError': String(e?.message || 'Could not read the calendar').slice(0, 200), 'config.appointments.calendars.$.lastSyncAt': started },
      });
      if (!(e?.status >= 400 && e?.status < 500)) this.appts.report(e, row);
      return res;
    }
    let limitHit = false;
    for (const ev of events) {
      try {
        const existing = await this.apptModel.findOne({ userserviceId: row._id, calendarId: calId, externalId: ev.externalId });
        if (existing) {
          if (ev.cancelled) {
            if (ACTIVE_APPT.includes(existing.status as ApptStatus)) {
              existing.status = ApptStatus.CANCELLED; existing.cancelledAt = new Date(); existing.cancelledBy = 'calendar';
              await existing.save(); res.cancelled++;
              await this.appts.freeSlot(row, existing.toObject()).catch(() => undefined);
            }
            continue;
          }
          const moved = existing.startAt.getTime() !== ev.start.getTime();
          if (moved || existing.endAt.getTime() !== ev.end.getTime()) {
            existing.startAt = ev.start; existing.endAt = ev.end;
            if (moved) { existing.remindersSent = []; if (existing.status === ApptStatus.CONFIRMED) existing.status = ApptStatus.SCHEDULED; }
            res.updated++;
          }
          existing.lastSeenAt = started;
          await existing.save();
          continue;
        }
        if (ev.cancelled || ev.start.getTime() < started.getTime() || limitHit) continue;
        if (!(await this.appts.reserve(row, 'appointments', 1))) { limitHit = true; continue; }
        const guest = ev.attendees[0];
        const found = contactsFromText(ev.text);
        const clientName = (guest?.name || ev.title || 'Appointment').slice(0, 200);
        const client = await this.appts.upsertClient(row, { name: clientName, email: guest?.email || found.email, phone: ev.phone?.replace(/[^\d+]/g, '') || found.phone });
        await this.apptModel.create({
          userId: row.userId, userserviceId: row._id, clientId: client?._id, clientName,
          service: (cal.service || ev.service || (guest?.name ? ev.title : '') || '').slice(0, 120), startAt: ev.start, endAt: ev.end,
          source: 'calendar', calendarId: calId, externalId: ev.externalId, lastSeenAt: started, token: randomBytes(24).toString('base64url'),
        });
        res.added++;
      } catch (e: any) {
        if (e?.code !== 11000) this.appts.report(e, row);
      }
    }
    // Deleted from the calendar: future appointments it no longer has.
    const gone = await this.apptModel.find({
      userserviceId: row._id, calendarId: calId, source: 'calendar', status: { $in: ACTIVE_APPT },
      startAt: { $gt: started, $lte: to }, $or: [{ lastSeenAt: { $lt: started } }, { lastSeenAt: { $exists: false } }],
    });
    for (const g of gone) {
      g.status = ApptStatus.CANCELLED; g.cancelledAt = new Date(); g.cancelledBy = 'calendar';
      await g.save(); res.cancelled++;
      await this.appts.freeSlot(row, g.toObject()).catch(() => undefined);
    }
    await this.serviceModel.updateOne({ _id: row._id, 'config.appointments.calendars.id': calId }, {
      $set: {
        'config.appointments.calendars.$.lastSyncAt': started, 'config.appointments.calendars.$.events': events.filter((e) => !e.cancelled).length,
        'config.appointments.calendars.$.lastError': limitHit ? 'Monthly appointment limit reached — some new appointments were not added' : '',
      },
    });
    if (res.added) this.appts.warnIfNearLimit(row).catch(() => undefined);
    return res;
  }

  @Cron('*/15 * * * *')
  async tick() {
    try { await this.syncAll(); } catch (err: any) {
      this.logger.error(`Calendar sync failed: ${err?.message || err}`);
      Sentry.captureException(err, { tags: { area: 'appointment_calendar_sync' } });
    }
  }

  async syncAll() {
    const rows = await this.serviceModel.find({
      ...PIPELINE_FILTER, 'config.pipelineType': APPT_PIPELINE_TYPE, isDeleted: false, 'config.paused': { $ne: true },
      'config.appointments.calendars.0': { $exists: true },
      $or: [{ isFreeForever: true }, { status: { $in: [UserServiceStatus.TRIAL, UserServiceStatus.ACTIVE] } }],
    }).lean();
    let n = 0;
    for (const row of rows as any[]) {
      if (!this.appts.isLive(row)) continue;
      const claimed = await this.serviceModel.updateOne(
        { _id: row._id, $or: [{ 'config.appointments.lastSyncRun': { $exists: false } }, { 'config.appointments.lastSyncRun': { $lt: new Date(Date.now() - 10 * 60000) } }] },
        { $set: { 'config.appointments.lastSyncRun': new Date() } },
      );
      if (!claimed.modifiedCount) continue;
      for (const c of row.config.appointments.calendars) { await this.syncOne(row, c.id); n++; }
    }
    return { calendars: n };
  }

}
