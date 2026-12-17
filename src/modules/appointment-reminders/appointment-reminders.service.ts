import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { randomBytes } from 'crypto';
import * as CryptoJS from 'crypto-js';
import * as Sentry from '@sentry/nestjs';
import { ACTIVE_APPT, Appointment, AppointmentDocument, ApptStatus } from './schemas/appointment.schema';
import { ApptClient, ApptClientDocument } from './schemas/appt-client.schema';
import { SlotOffer, SlotOfferDocument, WaitlistEntry, WaitlistEntryDocument } from './schemas/waitlist.schema';
import {
  PIPELINE_FILTER, PipelineUserService, PipelineUserServiceDocument, UserServiceStatus,
} from '../userservices/schemas/userservice.schema';
import { ActivityLogsService } from '../activity-logs/activity-logs.service';
import { ActivityAction, ActorRole } from '../activity-logs/schemas/activity-log.schema';
import { EmailService } from '../email/email.service';
import { apptClientHtml, apptClientText } from '../email/appointment-emails';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationPriority, NotificationType } from '../notifications/schemas/notification.schema';
import { SIMPLE_EMAIL, localNow, toCsv } from '../document-tracker/tracker-rules';
import {
  APPT_PIPELINE_TYPE, ApptBusiness, ApptSettings, OFFERS_PER_DAY, OFFER_BATCH, OFFER_CUTOFF_MINUTES, REPEAT_NO_SHOWS,
  apptLimitsFor, businessReady, cleanApptBusinessPatch, cleanApptCustomLimits, cleanApptSettingsPatch, cleanApptWordingPatch,
  cleanEmail, cleanPhone, fillApptWording, fmtWhen, isProPlan, localParts, nameKey, noShowRate, offerExpiry,
  readApptBusiness, readApptSettings, readApptWording, senderHeader, slotMatches, waNumber, zonedToUtc,
} from './appointment-rules';

export interface Caller { userId: string; isAdmin: boolean }

const MAX_IMPORT_ROWS = 500;
const PAGE_GRACE_DAYS = 7;          // the client page works until a week after the appointment
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const token = () => randomBytes(24).toString('base64url');
export const frontendUrl = () => (process.env.FRONTEND_URL || 'https://www.logicmate.io').replace(/\/+$/, '');
export const apiBase = () => {
  const b = (process.env.PUBLIC_API_URL || process.env.BACKEND_URL || 'https://api.logicmate.io').replace(/\/+$/, '');
  return b.endsWith('/api/v1') ? b : `${b}/api/v1`;
};

// Appointment Reminders & Waitlist Automation (owner-approved 2026-12-17).
// One service = one `userservices` row (automation, pipelineType
// 'appointment_reminders'). Everything is scoped by owner (another customer
// gets 404); admins may act for a customer and that is logged.
@Injectable()
export class AppointmentRemindersService {
  private readonly logger = new Logger(AppointmentRemindersService.name);

  constructor(
    @InjectModel(Appointment.name) private apptModel: Model<AppointmentDocument>,
    @InjectModel(ApptClient.name) private clientModel: Model<ApptClientDocument>,
    @InjectModel(WaitlistEntry.name) private waitModel: Model<WaitlistEntryDocument>,
    @InjectModel(SlotOffer.name) private offerModel: Model<SlotOfferDocument>,
    @InjectModel(PipelineUserService.name) private serviceModel: Model<PipelineUserServiceDocument>,
    @InjectModel('User') private userModel: Model<any>,
    private activity: ActivityLogsService,
    private config: ConfigService,
    private email: EmailService,
    private notifications: NotificationsService,
  ) {}

  // ── Access ──────────────────────────────────────────────────────────────

  async service(serviceId: string, caller: Caller): Promise<PipelineUserServiceDocument> {
    if (!Types.ObjectId.isValid(serviceId)) throw new NotFoundException('Service not found');
    const filter: any = { _id: new Types.ObjectId(serviceId), ...PIPELINE_FILTER, isDeleted: false, 'config.pipelineType': APPT_PIPELINE_TYPE };
    if (!caller.isAdmin) filter.userId = new Types.ObjectId(caller.userId);
    const row = await this.serviceModel.findOne(filter);
    if (!row) throw new NotFoundException('Service not found');
    return row;
  }

  isLive(row: any): boolean {
    if (row.isFreeForever) return true;
    const lapsedTrial = row.status === UserServiceStatus.TRIAL && row.trialEndDate && new Date(row.trialEndDate).getTime() < Date.now();
    return !lapsedTrial && [UserServiceStatus.TRIAL, UserServiceStatus.ACTIVE].includes(row.status);
  }

  assertLive(row: any) {
    if (!this.isLive(row)) throw new ForbiddenException('Your subscription is not active — renew it in the Billing tab to add or change appointments.');
  }

  private assertPro(row: any, what: string) {
    if (!isProPlan(row.plan?.tier)) throw new BadRequestException(`${what} is part of the Pro plan — upgrade on the Billing tab.`);
  }

  async logAdmin(caller: Caller, row: any, action: ActivityAction, description: string, entityId?: string) {
    if (!caller.isAdmin || String(row.userId) === caller.userId) return;
    await this.activity.record({
      userId: String(row.userId), actorId: caller.userId, actorRole: ActorRole.ADMIN,
      action, entityType: 'appointment', entityId: entityId || String(row._id), description,
    }).catch(() => undefined);
  }

  private async appt(row: any, id: string): Promise<AppointmentDocument> {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Appointment not found');
    const a = await this.apptModel.findOne({ _id: new Types.ObjectId(id), userserviceId: row._id });
    if (!a) throw new NotFoundException('Appointment not found');
    return a;
  }

  private async client(row: any, id: string): Promise<ApptClientDocument> {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Client not found');
    const c = await this.clientModel.findOne({ _id: new Types.ObjectId(id), userserviceId: row._id });
    if (!c) throw new NotFoundException('Client not found');
    return c;
  }

  settingsOf(row: any): ApptSettings { return readApptSettings(row?.config?.appointments); }
  businessOf(row: any): ApptBusiness { return readApptBusiness(row?.config?.appointments?.business); }
  tz(row: any) { return this.settingsOf(row).timezone; }

  senderAddress(): string {
    const v = String(this.config.get<string>('PAYMENT_REMINDERS_FROM') || '').trim();
    return SIMPLE_EMAIL.test(v) ? v : '';
  }

  // Calendar tokens and the WhatsApp token are stored encrypted (AES, ENCRYPTION_KEY).
  seal(text: string): string { return CryptoJS.AES.encrypt(text, String(this.config.get('ENCRYPTION_KEY') || '')).toString(); }
  open(cipher: string): string {
    try { return CryptoJS.AES.decrypt(cipher || '', String(this.config.get('ENCRYPTION_KEY') || '')).toString(CryptoJS.enc.Utf8); } catch { return ''; }
  }

  // ── Limits ──────────────────────────────────────────────────────────────

  limitsOf(row: any) { return apptLimitsFor(row?.plan?.tier, row?.config?.appointments?.customLimits); }

  usageOf(row: any) {
    const month = new Date().toISOString().slice(0, 7);
    const u = row.config?.appointments?.usage;
    const same = u?.month === month;
    return { appointmentsThisMonth: same ? u.appointments || 0 : 0, emailsThisMonth: same ? u.emails || 0 : 0 };
  }

  private upgradeHint(row: any) {
    return row.plan?.tier === 'custom' ? 'contact us at hello@logicmate.io to raise your limit'
      : isProPlan(row.plan?.tier) ? 'contact us about the Custom plan' : 'move to the Pro plan on the Billing tab';
  }

  // Reserves `n` of this month's appointments/emails atomically.
  async reserve(row: any, kind: 'appointments' | 'emails', n: number): Promise<boolean> {
    if (n <= 0) return true;
    const limits = this.limitsOf(row);
    const limit = kind === 'appointments' ? limits.appointmentsPerMonth : limits.emailsPerMonth;
    if (n > limit) return false;
    const month = new Date().toISOString().slice(0, 7);
    const field = `config.appointments.usage.${kind}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const same = await this.serviceModel.updateOne(
        { _id: row._id, 'config.appointments.usage.month': month, $or: [{ [field]: { $exists: false } }, { [field]: { $lte: limit - n } }] },
        { $inc: { [field]: n } },
      );
      if (same.modifiedCount) return true;
      const fresh = await this.serviceModel.updateOne(
        { _id: row._id, 'config.appointments.usage.month': { $ne: month } },
        { $set: { 'config.appointments.usage': { month, appointments: kind === 'appointments' ? n : 0, emails: kind === 'emails' ? n : 0 } } },
      );
      if (fresh.modifiedCount) return true;
    }
    return false;
  }

  async reserveAppointments(row: any, n: number) {
    if (!(await this.reserve(row, 'appointments', n))) {
      const limits = this.limitsOf(row);
      throw new BadRequestException(`Your plan includes ${limits.appointmentsPerMonth.toLocaleString('en-US')} appointments a month, and this month's are used up. It resets on the 1st — or ${this.upgradeHint(row)}.`);
    }
    this.warnIfNearLimit(row).catch(() => undefined);
  }

  async warnIfNearLimit(row: any) {
    try {
      const fresh: any = await this.serviceModel.findById(row._id).lean();
      if (!fresh) return;
      const limits = this.limitsOf(fresh);
      const u = this.usageOf(fresh);
      const month = new Date().toISOString().slice(0, 7);
      const rows = [
        { kind: 'appointments', label: 'appointments this month', used: u.appointmentsThisMonth, max: limits.appointmentsPerMonth },
        { kind: 'emails', label: 'reminder emails this month', used: u.emailsThisMonth, max: limits.emailsPerMonth },
      ].filter((r) => r.max > 0 && r.used >= r.max * 0.8);
      for (const w of rows) {
        const key = `${w.kind}:${w.max}:${month}`;
        const claimed = await this.serviceModel.updateOne(
          { _id: row._id, 'config.appointments.limitWarnings': { $ne: key } },
          { $push: { 'config.appointments.limitWarnings': { $each: [key], $slice: -20 } } },
        );
        if (!claimed.modifiedCount) continue;
        const owner: any = await this.userModel.findById(fresh.userId).select('name email').lean();
        const tier = fresh.plan?.tier || 'basic';
        const next = tier === 'custom' ? 'Reply to this email and we\'ll agree a higher limit with you.'
          : tier === 'pro' ? 'To go higher, ask us about the Custom plan.' : 'To go higher, move to the Pro plan on the Billing tab.';
        const data = {
          trackerName: fresh.name || 'Appointment Reminders', label: w.label, used: w.used.toLocaleString('en-US'), max: w.max.toLocaleString('en-US'),
          percent: Math.min(100, Math.floor((w.used / w.max) * 100)), next, monthly: true, link: `${frontendUrl()}/dashboard/modules/${String(row._id)}`,
        };
        if (owner?.email) await this.email.sendTrackerLimitWarning({ name: owner.name || '', email: owner.email }, data);
        await this.notifications.create({
          userId: String(fresh.userId), type: NotificationType.SYSTEM_ALERT, priority: NotificationPriority.HIGH,
          title: `${data.percent}% of your ${w.label} used`, message: `"${data.trackerName}": ${data.used} of ${data.max}. ${next}`,
          actionUrl: `/dashboard/modules/${String(row._id)}`, metadata: { kind: 'appointments_limit', limit: w.kind },
        }).catch(() => undefined);
      }
    } catch (err: any) {
      Sentry.captureException(err, { tags: { tenantUserId: String(row.userId), userserviceId: String(row._id) } });
    }
  }

  async setCustomLimits(serviceId: string, caller: Caller, body: any) {
    if (!caller.isAdmin) throw new ForbiddenException('Only an admin can change plan limits');
    const row = await this.service(serviceId, caller);
    if (row.plan?.tier !== 'custom') throw new BadRequestException('Own limits are only for the Custom plan');
    if (body?.reset === true) {
      await this.serviceModel.updateOne({ _id: row._id }, { $unset: { 'config.appointments.customLimits': 1 } });
    } else {
      await this.serviceModel.updateOne({ _id: row._id }, { $set: { 'config.appointments.customLimits': cleanApptCustomLimits(body) } });
    }
    await this.logAdmin(caller, row, ActivityAction.UPDATE, 'Admin changed Custom appointment limits');
    return this.summary(serviceId, caller);
  }

  // ── Views ───────────────────────────────────────────────────────────────

  view(a: any, row: any, client?: any) {
    const tz = this.tz(row);
    const l = localParts(new Date(a.startAt), tz);
    const now = Date.now();
    return {
      _id: a._id, clientId: a.clientId || null, clientName: a.clientName, service: a.service || '', notes: a.notes || '',
      startAt: a.startAt, endAt: a.endAt, date: l.date, time: l.time,
      duration: Math.round((new Date(a.endAt).getTime() - new Date(a.startAt).getTime()) / 60000),
      when: fmtWhen(new Date(a.startAt), tz),
      status: a.status, past: new Date(a.startAt).getTime() <= now,
      answeredAt: a.answeredAt || null, clientMessage: a.clientMessage || '', cancelledBy: a.cancelledBy || '',
      source: a.source, calendarId: a.calendarId || '', pageUrl: a.token ? `${frontendUrl()}/a/${a.token}` : '',
      remindersSent: (a.remindersSent || []).length, lastReminderAt: a.lastReminderAt || null, lastChannel: a.lastChannel || '', lastSendError: a.lastSendError || '',
      email: client?.email || '', phone: client?.phone || '', language: client?.language || 'en',
      noContact: !!client ? !client.email && !client.phone : true,
      repeatNoShow: (client?.noShows || 0) >= REPEAT_NO_SHOWS,
      clientOptedOut: !!client?.optedOut, clientAutoReminders: client ? client.autoReminders !== false : true,
    };
  }

  private async withClients(rows: any[], row: any) {
    const ids = [...new Set(rows.map((r) => r.clientId && String(r.clientId)).filter(Boolean))];
    const cs = ids.length ? await this.clientModel.find({ _id: { $in: ids.map((i) => new Types.ObjectId(i)) } }).lean() : [];
    const by = new Map((cs as any[]).map((c) => [String(c._id), c]));
    return rows.map((r) => this.view(r, row, r.clientId ? by.get(String(r.clientId)) : undefined));
  }

  calendarsView(row: any) {
    const cals: any[] = row.config?.appointments?.calendars || [];
    return cals.map((c) => ({
      id: c.id, kind: c.kind, label: c.label || '', service: c.service || '', accountEmail: c.accountEmail || '',
      lastSyncAt: c.lastSyncAt || null, lastError: c.lastError || '', events: c.events || 0, urlHint: c.urlHint || '',
    }));
  }

  whatsappView(row: any) {
    const w = row.config?.appointments?.whatsapp || {};
    return {
      enabled: !!w.enabled, phoneNumberId: w.phoneNumberId || '', hasToken: !!w.accessToken,
      reminderTemplate: w.reminderTemplate || 'appointment_reminder', offerTemplate: w.offerTemplate || 'waitlist_offer',
      templateLanguage: w.templateLanguage || 'en', lastError: w.lastError || '', lastSentAt: w.lastSentAt || null,
    };
  }

  async summary(serviceId: string, caller: Caller) {
    const row = await this.service(serviceId, caller);
    const tz = this.tz(row);
    const today = localNow(tz).date;
    const dayStart = zonedToUtc(today, '00:00', tz);
    const dayEnd = new Date(dayStart.getTime() + 86400000);
    const monthStart = zonedToUtc(`${today.slice(0, 7)}-01`, '00:00', tz);
    const now = new Date();
    const [todayRows, upcoming, unconfirmed, monthAgg, waiting, noContact] = await Promise.all([
      this.apptModel.countDocuments({ userserviceId: row._id, startAt: { $gte: dayStart, $lt: dayEnd }, status: { $ne: ApptStatus.CANCELLED } }),
      this.apptModel.countDocuments({ userserviceId: row._id, startAt: { $gte: now }, status: { $in: ACTIVE_APPT } }),
      this.apptModel.countDocuments({ userserviceId: row._id, startAt: { $gte: now }, status: ApptStatus.SCHEDULED }),
      this.apptModel.aggregate([
        { $match: { userserviceId: row._id, startAt: { $gte: monthStart, $lt: now } } },
        { $group: { _id: '$status', n: { $sum: 1 } } },
      ]),
      this.waitModel.countDocuments({ userserviceId: row._id, status: 'waiting' }),
      this.apptModel.countDocuments({ userserviceId: row._id, startAt: { $gte: now }, status: { $in: ACTIVE_APPT }, clientId: { $exists: false } }),
    ]);
    const m = Object.fromEntries((monthAgg as any[]).map((x) => [x._id, x.n]));
    const business = this.businessOf(row);
    const pro = isProPlan(row.plan?.tier);
    const w = this.whatsappView(row);
    return {
      tier: row.plan?.tier || 'basic', pro, live: this.isLive(row), today,
      settings: this.settingsOf(row), business, businessMissing: businessReady(business),
      senderConfigured: !!this.senderAddress(), timezoneSet: !!row.config?.appointments?.timezone,
      limits: this.limitsOf(row), usage: { ...this.usageOf(row), waiting, calendars: (row.config?.appointments?.calendars || []).length },
      counts: {
        today: todayRows, upcoming, unconfirmed, noContact,
        monthAttended: m[ApptStatus.ATTENDED] || 0, monthNoShows: m[ApptStatus.NO_SHOW] || 0, monthCancelled: m[ApptStatus.CANCELLED] || 0,
      },
      noShowRate: noShowRate(m[ApptStatus.ATTENDED] || 0, m[ApptStatus.NO_SHOW] || 0),
      calendars: this.calendarsView(row), whatsapp: pro ? w : { ...w, enabled: false },
      oauth: { google: !!this.googleCreds().id, outlook: !!this.msCreds().id },
    };
  }

  googleCreds() {
    return {
      id: String(this.config.get('GOOGLE_CALENDAR_CLIENT_ID') || this.config.get('GOOGLE_CLIENT_ID') || ''),
      secret: String(this.config.get('GOOGLE_CALENDAR_CLIENT_SECRET') || this.config.get('GOOGLE_CLIENT_SECRET') || ''),
    };
  }

  msCreds() {
    return { id: String(this.config.get('MS_CALENDAR_CLIENT_ID') || ''), secret: String(this.config.get('MS_CALENDAR_CLIENT_SECRET') || '') };
  }

  // ── Appointments ────────────────────────────────────────────────────────

  async list(serviceId: string, caller: Caller, q: any) {
    const row = await this.service(serviceId, caller);
    const tz = this.tz(row);
    const now = new Date();
    const filter: any = { userserviceId: row._id };
    let sort: any = { startAt: 1 };
    const today = localNow(tz).date;
    switch (q.range) {
      case 'today': {
        const s = zonedToUtc(today, '00:00', tz);
        filter.startAt = { $gte: s, $lt: new Date(s.getTime() + 86400000) };
        break;
      }
      case 'past': filter.startAt = { $lt: now }; sort = { startAt: -1 }; break;
      case 'all': sort = { startAt: -1 }; break;
      default: filter.startAt = { $gte: new Date(now.getTime() - 2 * 3600000) };
    }
    if (q.date && /^\d{4}-\d{2}-\d{2}$/.test(q.date)) {
      const s = zonedToUtc(q.date, '00:00', tz);
      filter.startAt = { $gte: s, $lt: new Date(s.getTime() + 86400000) };
      sort = { startAt: 1 };
    }
    const statuses = Object.values(ApptStatus) as string[];
    if (q.status === 'unconfirmed') filter.status = ApptStatus.SCHEDULED;
    else if (q.status === 'needs_mark') { filter.status = { $in: ACTIVE_APPT }; filter.startAt = { $lt: now }; sort = { startAt: -1 }; }
    else if (q.status === 'no_contact') { filter.clientId = { $exists: false }; filter.status = { $in: ACTIVE_APPT }; }
    else if (statuses.includes(q.status)) filter.status = q.status;
    const search = typeof q.search === 'string' ? q.search.trim().slice(0, 80) : '';
    if (search) { const rx = new RegExp(esc(search), 'i'); filter.$or = [{ clientName: rx }, { service: rx }]; }
    const page = Math.max(1, Math.floor(Number(q.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(q.limit) || 25)));
    const [rows, total] = await Promise.all([
      this.apptModel.find(filter).sort(sort).skip((page - 1) * limit).limit(limit).lean(),
      this.apptModel.countDocuments(filter),
    ]);
    return { data: await this.withClients(rows, row), total, page, limit, pages: Math.ceil(total / limit) };
  }

  // Finds (or creates) the client by name; fills in an email/phone the
  // client didn't have yet. Returns undefined when there's no contact at all.
  async upsertClient(row: any, f: { name: string; email?: string; phone?: string; language?: string }) {
    const key = nameKey(f.name);
    if (!key) return undefined;
    const existing = await this.clientModel.findOne({ userserviceId: row._id, nameKey: key });
    if (existing) {
      let changed = false;
      if (f.email && !existing.email) { existing.email = f.email; changed = true; }
      if (f.phone && !existing.phone) { existing.phone = f.phone; changed = true; }
      if (changed) await existing.save();
      return existing;
    }
    if (!f.email && !f.phone) return undefined;
    try {
      return await this.clientModel.create({
        userId: row.userId, userserviceId: row._id, name: f.name.slice(0, 200), nameKey: key,
        email: f.email || '', phone: f.phone || '', language: f.language === 'ar' ? 'ar' : this.settingsOf(row).defaultLanguage,
      });
    } catch (e: any) {
      if (e?.code === 11000) return (await this.clientModel.findOne({ userserviceId: row._id, nameKey: key })) || undefined;
      throw e;
    }
  }

  private cleanAppointmentInput(row: any, body: any, partial = false) {
    const out: any = {};
    if (!partial || body?.clientName !== undefined) {
      const n = String(body?.clientName ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200);
      if (!n) throw new BadRequestException('Add the client\'s name');
      out.clientName = n;
    }
    if (body?.service !== undefined) out.service = String(body.service ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 120);
    if (body?.notes !== undefined) out.notes = String(body.notes ?? '').slice(0, 1000);
    if (body?.email !== undefined) out.email = cleanEmail(body.email);
    if (body?.phone !== undefined) out.phone = cleanPhone(body.phone);
    if (body?.language !== undefined) out.language = body.language === 'ar' ? 'ar' : 'en';
    if (!partial || body?.date !== undefined || body?.time !== undefined) {
      if (!body?.date || !body?.time) throw new BadRequestException('Add the date and time');
      out.startAt = zonedToUtc(String(body.date), String(body.time), this.tz(row));
      const dur = Number(body?.duration) || this.settingsOf(row).defaultDuration;
      if (!Number.isInteger(dur) || dur < 5 || dur > 600) throw new BadRequestException('Length must be 5–600 minutes');
      out.endAt = new Date(out.startAt.getTime() + dur * 60000);
    } else if (body?.duration !== undefined) {
      const dur = Number(body.duration);
      if (!Number.isInteger(dur) || dur < 5 || dur > 600) throw new BadRequestException('Length must be 5–600 minutes');
      out.duration = dur;
    }
    return out;
  }

  async addManual(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    const f = this.cleanAppointmentInput(row, body);
    if (f.startAt.getTime() < Date.now() - 86400000) throw new BadRequestException('That date is in the past');
    await this.reserveAppointments(row, 1);
    const client = await this.upsertClient(row, { name: f.clientName, email: f.email, phone: f.phone, language: f.language });
    const a = await this.apptModel.create({
      userId: row.userId, userserviceId: row._id, clientId: client?._id, clientName: f.clientName, service: f.service || '',
      notes: f.notes, startAt: f.startAt, endAt: f.endAt, source: 'manual', token: token(),
    });
    await this.logAdmin(caller, row, ActivityAction.CREATE, `Admin added an appointment for "${f.clientName}"`, String(a._id));
    return this.view(a.toObject(), row, client?.toObject?.() || client);
  }

  async importRows(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    const rows = Array.isArray(body?.rows) ? body.rows : [];
    if (!rows.length) throw new BadRequestException('No rows to import');
    if (rows.length > MAX_IMPORT_ROWS) throw new BadRequestException(`Import up to ${MAX_IMPORT_ROWS} rows at a time`);
    const problems: { row: number; message: string }[] = [];
    const clean: any[] = [];
    rows.forEach((r: any, i: number) => {
      try { clean.push(this.cleanAppointmentInput(row, r)); } catch (e: any) { problems.push({ row: i + 1, message: e?.message || 'Invalid row' }); }
    });
    if (problems.length) throw new BadRequestException({ message: 'Nothing was imported — fix these rows and try again', problems: problems.slice(0, 50) });
    await this.reserveAppointments(row, clean.length);
    const docs: any[] = [];
    for (const f of clean) {
      const client = await this.upsertClient(row, { name: f.clientName, email: f.email, phone: f.phone, language: f.language });
      docs.push({ userId: row.userId, userserviceId: row._id, clientId: client?._id, clientName: f.clientName, service: f.service || '', notes: f.notes, startAt: f.startAt, endAt: f.endAt, source: 'import', token: token() });
    }
    await this.apptModel.insertMany(docs, { ordered: true });
    await this.logAdmin(caller, row, ActivityAction.CREATE, `Admin imported ${docs.length} appointments`);
    return { imported: docs.length };
  }

  async update(serviceId: string, id: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    const a = await this.appt(row, id);
    const f = this.cleanAppointmentInput(row, body, true);
    if (f.clientName) a.clientName = f.clientName;
    if (f.service !== undefined) a.service = f.service;
    if (f.notes !== undefined) a.notes = f.notes;
    if (f.startAt) {
      if (a.startAt.getTime() !== f.startAt.getTime()) { a.remindersSent = []; a.status = a.status === ApptStatus.CONFIRMED ? ApptStatus.SCHEDULED : a.status; }
      a.startAt = f.startAt; a.endAt = f.endAt;
    } else if (f.duration) a.endAt = new Date(a.startAt.getTime() + f.duration * 60000);
    if (f.email !== undefined || f.phone !== undefined || f.clientName) {
      let client = a.clientId ? await this.clientModel.findOne({ _id: a.clientId, userserviceId: row._id }) : null;
      if (!client || (f.clientName && nameKey(f.clientName) !== client.nameKey)) {
        client = (await this.upsertClient(row, { name: a.clientName, email: f.email, phone: f.phone, language: f.language })) || null;
      } else {
        if (f.email !== undefined) client.email = f.email;
        if (f.phone !== undefined) client.phone = f.phone;
        if (f.language) client.language = f.language;
        await client.save();
      }
      a.clientId = client?._id as any;
    }
    await a.save();
    await this.logAdmin(caller, row, ActivityAction.UPDATE, `Admin changed an appointment for "${a.clientName}"`, String(a._id));
    const c = a.clientId ? await this.clientModel.findById(a.clientId).lean() : undefined;
    return this.view(a.toObject(), row, c);
  }

  async setStatus(serviceId: string, id: string, caller: Caller, status: string) {
    const row = await this.service(serviceId, caller);
    const a = await this.appt(row, id);
    const prev = a.status;
    if (status === ApptStatus.ATTENDED || status === ApptStatus.NO_SHOW) {
      if (a.startAt.getTime() > Date.now() + 15 * 60000) throw new BadRequestException('You can mark attendance once the appointment has started');
      if (prev === ApptStatus.CANCELLED) throw new BadRequestException('This appointment was cancelled');
    } else if (status === ApptStatus.CANCELLED) {
      this.assertLive(row);
      if (prev === ApptStatus.CANCELLED) return this.view(a.toObject(), row);
      a.cancelledAt = new Date(); a.cancelledBy = 'owner';
    } else if (status === ApptStatus.SCHEDULED || status === ApptStatus.CONFIRMED) {
      this.assertLive(row);
    } else throw new BadRequestException('Unknown status');
    a.status = status;
    await a.save();
    if (a.clientId) {
      const inc: any = {};
      if (prev === ApptStatus.ATTENDED) inc.attended = -1;
      if (prev === ApptStatus.NO_SHOW) inc.noShows = -1;
      if (status === ApptStatus.ATTENDED) inc.attended = (inc.attended || 0) + 1;
      if (status === ApptStatus.NO_SHOW) inc.noShows = (inc.noShows || 0) + 1;
      if (Object.keys(inc).length) await this.clientModel.updateOne({ _id: a.clientId }, { $inc: inc });
    }
    if (status === ApptStatus.CANCELLED) await this.freeSlot(row, a).catch((e) => this.report(e, row));
    await this.logAdmin(caller, row, ActivityAction.UPDATE, `Admin marked an appointment ${status}`, String(a._id));
    const c = a.clientId ? await this.clientModel.findById(a.clientId).lean() : undefined;
    return this.view(a.toObject(), row, c);
  }

  async remove(serviceId: string, id: string, caller: Caller) {
    const row = await this.service(serviceId, caller);
    const a = await this.appt(row, id);
    await a.deleteOne();
    await this.logAdmin(caller, row, ActivityAction.DELETE, `Admin deleted an appointment for "${a.clientName}"`, String(a._id));
    return { ok: true };
  }

  // Owner: send the reminder for one appointment now (at most every 6 hours).
  async remindNow(serviceId: string, id: string, caller: Caller) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    const a = await this.appt(row, id);
    if (!ACTIVE_APPT.includes(a.status as ApptStatus) || a.startAt.getTime() < Date.now()) throw new BadRequestException('Only upcoming appointments can be reminded');
    const claimed = await this.apptModel.updateOne(
      { _id: a._id, $or: [{ lastReminderAt: { $exists: false } }, { lastReminderAt: { $lt: new Date(Date.now() - 6 * 3600000) } }] },
      { $set: { lastReminderAt: new Date() } },
    );
    if (!claimed.modifiedCount) throw new BadRequestException('A reminder went out in the last 6 hours');
    const res = await this.sendReminder(row, a.toObject());
    if (!res.ok) {
      await this.apptModel.updateOne({ _id: a._id }, { $unset: { lastReminderAt: 1 } });
      throw new BadRequestException(res.reason || 'The reminder could not be sent');
    }
    return { ok: true, channel: res.channel };
  }

  // ── Sending ─────────────────────────────────────────────────────────────

  pageUrl(tok: string) { return `${frontendUrl()}/a/${tok}`; }

  // One reminder by WhatsApp (Pro, connected, client has a phone) or email.
  async sendReminder(row: any, a: any): Promise<{ ok: boolean; channel?: 'email' | 'whatsapp'; reason?: string }> {
    const client: any = a.clientId ? await this.clientModel.findById(a.clientId).lean() : null;
    if (!client) return { ok: false, reason: 'Add the client\'s email or phone first' };
    if (client.optedOut) return { ok: false, reason: `${client.name} unsubscribed from reminders` };
    const business = this.businessOf(row);
    const missing = businessReady(business);
    if (missing) return { ok: false, reason: `${missing} on the Business details tab first` };
    const tz = this.tz(row);
    const lang = (client.language === 'ar' ? 'ar' : 'en') as 'en' | 'ar';
    const when = fmtWhen(new Date(a.startAt), tz, lang);
    const link = this.pageUrl(a.token);
    const pro = isProPlan(row.plan?.tier);
    const wa = row.config?.appointments?.whatsapp;
    let waError = '';
    if (pro && wa?.enabled && wa.phoneNumberId && wa.accessToken && client.phone) {
      const r = await this.sendWhatsAppTemplate(row, wa.reminderTemplate || 'appointment_reminder', client.phone,
        [client.name, business.businessName, when, a.service || '-', link]);
      if (r.ok) {
        await this.apptModel.updateOne({ _id: a._id }, { $set: { lastChannel: 'whatsapp', lastReminderAt: new Date() }, $unset: { lastSendError: 1 } });
        return { ok: true, channel: 'whatsapp' };
      }
      waError = r.error || 'WhatsApp failed';
    }
    if (!client.email || client.bounced) {
      const reason = waError || (client.bounced ? 'The client\'s email bounced' : 'No email for this client');
      await this.apptModel.updateOne({ _id: a._id }, { $set: { lastSendError: reason.slice(0, 300) } });
      return { ok: false, reason };
    }
    const from = this.senderAddress();
    if (!from) return { ok: false, reason: 'Reminder emails aren\'t switched on for this site yet' };
    if (!(await this.reserve(row, 'emails', 1))) {
      await this.apptModel.updateOne({ _id: a._id }, { $set: { lastSendError: 'Monthly email allowance used up' } });
      this.warnIfNearLimit(row).catch(() => undefined);
      return { ok: false, reason: 'This month\'s reminder emails are used up' };
    }
    const wording = readApptWording(row.config?.appointments?.wording)[lang].reminder;
    const vars = { client: client.name, business: business.businessName, when, service: a.service };
    const data = {
      lang, kind: 'reminder' as const, businessName: business.businessName, address: business.address, mapUrl: business.mapUrl,
      businessPhone: business.phone, replyToEmail: business.replyToEmail, intro: fillApptWording(wording.body, vars), when, service: a.service || '',
      pageUrl: link, confirmUrl: `${link}?do=confirm`, cancelUrl: `${link}?do=cancel`, unsubscribeUrl: `${link}?do=unsubscribe`,
    };
    const id = await this.email.sendExternal({
      from: senderHeader(business.businessName, from), to: client.email, replyTo: business.replyToEmail,
      subject: fillApptWording(wording.subject, vars), html: apptClientHtml(data), text: apptClientText(data),
      headers: { 'List-Unsubscribe': `<${apiBase()}/appt/${a.token}/unsubscribe>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    });
    if (!id) {
      await this.apptModel.updateOne({ _id: a._id }, { $set: { lastSendError: 'The email could not be sent' } });
      return { ok: false, reason: 'The email could not be sent — please try again later' };
    }
    await this.apptModel.updateOne({ _id: a._id }, { $set: { lastChannel: 'email', lastReminderAt: new Date() }, $unset: { lastSendError: 1 } });
    this.warnIfNearLimit(row).catch(() => undefined);
    return { ok: true, channel: 'email' };
  }

  // WhatsApp Cloud API template message from the business's own number. Meta
  // only allows business-started messages through an approved template.
  async sendWhatsAppTemplate(row: any, template: string, phone: string, params: string[]): Promise<{ ok: boolean; error?: string }> {
    const wa = row.config?.appointments?.whatsapp || {};
    const accessToken = this.open(wa.accessToken);
    if (!accessToken || !wa.phoneNumberId) return { ok: false, error: 'WhatsApp isn\'t connected' };
    try {
      const res = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(wa.phoneNumberId)}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp', to: waNumber(phone), type: 'template',
          template: {
            name: template, language: { code: wa.templateLanguage || 'en' },
            components: [{ type: 'body', parameters: params.map((t) => ({ type: 'text', text: String(t || '-').replace(/[\r\n\t]+/g, ' ').slice(0, 300) })) }],
          },
        }),
      });
      if (!res.ok) {
        const body: any = await res.json().catch(() => ({}));
        const msg = String(body?.error?.message || `WhatsApp error ${res.status}`).slice(0, 200);
        await this.serviceModel.updateOne({ _id: row._id }, { $set: { 'config.appointments.whatsapp.lastError': msg } });
        return { ok: false, error: msg };
      }
      await this.serviceModel.updateOne({ _id: row._id }, { $set: { 'config.appointments.whatsapp.lastSentAt': new Date() }, $unset: { 'config.appointments.whatsapp.lastError': 1 } });
      return { ok: true };
    } catch (e: any) {
      this.report(e, row);
      return { ok: false, error: 'WhatsApp could not be reached' };
    }
  }

  report(err: any, row: any) {
    this.logger.warn(`Appointments: ${err?.message || err}`);
    Sentry.captureException(err, { tags: { area: 'appointment_reminders', tenantUserId: String(row?.userId || ''), userserviceId: String(row?._id || '') } });
  }

  // ── Owner alerts ────────────────────────────────────────────────────────

  async alertOwner(row: any, head: string, icon: string, lines: string[], message?: string) {
    const owner: any = await this.userModel.findById(row.userId).select('name email').lean();
    const link = `${frontendUrl()}/dashboard/modules/${String(row._id)}?tab=appointments`;
    if (owner?.email) {
      await this.email.sendApptAlert({ name: owner.name || '', email: owner.email }, { serviceName: row.name || 'Appointment Reminders', head, icon, lines, message, link }).catch(() => undefined);
    }
    await this.notifications.create({
      userId: String(row.userId), type: NotificationType.SYSTEM_ALERT, priority: NotificationPriority.HIGH,
      title: head, message: [...lines, message ? `"${message}"` : ''].filter(Boolean).join(' · ').slice(0, 500),
      actionUrl: `/dashboard/modules/${String(row._id)}?tab=appointments`, metadata: { kind: 'appointment_alert' },
    }).catch(() => undefined);
  }

  // ── Client page (public, by token) ──────────────────────────────────────

  private async byToken(tok: string) {
    if (!/^[A-Za-z0-9_-]{20,60}$/.test(String(tok || ''))) throw new NotFoundException('This link is not valid');
    const a = await this.apptModel.findOne({ token: tok });
    if (!a || a.startAt.getTime() < Date.now() - PAGE_GRACE_DAYS * 86400000) throw new NotFoundException('This link has expired');
    const row: any = await this.serviceModel.findOne({ _id: a.userserviceId, isDeleted: false }).lean();
    if (!row) throw new NotFoundException('This link has expired');
    return { a, row };
  }

  private publicView(a: any, row: any, client: any) {
    const business = this.businessOf(row);
    const lang = (client?.language === 'ar' ? 'ar' : 'en') as 'en' | 'ar';
    return {
      lang, business: { name: business.businessName, address: business.address, phone: business.phone, mapUrl: business.mapUrl, replyToEmail: business.replyToEmail },
      clientName: a.clientName, service: a.service || '', when: fmtWhen(new Date(a.startAt), this.tz(row), lang),
      status: a.status, past: a.startAt.getTime() < Date.now(), optedOut: !!client?.optedOut,
      waitlistAvailable: isProPlan(row.plan?.tier) && this.settingsOf(row).waitlistOn,
    };
  }

  async publicPage(tok: string) {
    const { a, row } = await this.byToken(tok);
    const client = a.clientId ? await this.clientModel.findById(a.clientId).lean() : null;
    return this.publicView(a.toObject(), row, client);
  }

  async publicAnswer(tok: string, body: any) {
    const { a, row } = await this.byToken(tok);
    const action = String(body?.action || '');
    if (!['confirm', 'cancel', 'reschedule'].includes(action)) throw new BadRequestException('Unknown answer');
    if (a.startAt.getTime() < Date.now()) throw new BadRequestException('This appointment has already passed');
    if (![ApptStatus.SCHEDULED, ApptStatus.CONFIRMED, ApptStatus.RESCHEDULE].includes(a.status as ApptStatus)) {
      throw new BadRequestException('This appointment was cancelled — please contact the business');
    }
    const message = String(body?.message || '').replace(/\r/g, '').trim().slice(0, 500);
    const next = action === 'confirm' ? ApptStatus.CONFIRMED : action === 'cancel' ? ApptStatus.CANCELLED : ApptStatus.RESCHEDULE;
    const wasFree = a.status === ApptStatus.CANCELLED || a.status === ApptStatus.RESCHEDULE;
    const set: any = { status: next, answeredAt: new Date() };
    if (message) set.clientMessage = message;
    if (next === ApptStatus.CANCELLED) { set.cancelledAt = new Date(); set.cancelledBy = 'client'; }
    await this.apptModel.updateOne({ _id: a._id }, { $set: set });
    const fresh: any = await this.apptModel.findById(a._id).lean();
    const client: any = a.clientId ? await this.clientModel.findById(a.clientId).lean() : null;
    const when = fmtWhen(new Date(a.startAt), this.tz(row));
    if (next !== ApptStatus.CONFIRMED) {
      await this.alertOwner(row, next === ApptStatus.CANCELLED ? `${a.clientName} can't come` : `${a.clientName} wants to reschedule`,
        next === ApptStatus.CANCELLED ? '❌' : '🔁', [`${when}${a.service ? ` · ${a.service}` : ''}`,
          client?.phone ? `Phone: ${client.phone}` : client?.email ? `Email: ${client.email}` : ''].filter(Boolean), message);
      if (!wasFree) await this.freeSlot(row, fresh).catch((e) => this.report(e, row));
      if (next === ApptStatus.RESCHEDULE && body?.joinWaitlist === true && client && isProPlan(row.plan?.tier)) {
        await this.addToWaitlistInternal(row, {
          name: client.name, email: client.email, phone: client.phone, language: client.language, service: a.service || '',
          clientId: client._id, dateFrom: localNow(this.tz(row)).date,
        }).catch(() => undefined);
      }
    }
    return this.publicView(fresh, row, client);
  }

  async publicUnsubscribe(tok: string) {
    const { a, row } = await this.byToken(tok);
    if (a.clientId) await this.clientModel.updateOne({ _id: a.clientId }, { $set: { optedOut: true } });
    const client = a.clientId ? await this.clientModel.findById(a.clientId).lean() : null;
    return this.publicView(a.toObject(), row, client);
  }

  // ── Clients ─────────────────────────────────────────────────────────────

  async clients(serviceId: string, caller: Caller, q: any) {
    const row = await this.service(serviceId, caller);
    const filter: any = { userserviceId: row._id };
    const search = typeof q.search === 'string' ? q.search.trim().slice(0, 80) : '';
    if (search) { const rx = new RegExp(esc(search), 'i'); filter.$or = [{ name: rx }, { email: rx }, { phone: rx }]; }
    if (q.filter === 'repeat') filter.noShows = { $gte: REPEAT_NO_SHOWS };
    const page = Math.max(1, Math.floor(Number(q.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(q.limit) || 25)));
    const [rows, total] = await Promise.all([
      this.clientModel.find(filter).sort({ name: 1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.clientModel.countDocuments(filter),
    ]);
    return {
      data: (rows as any[]).map((c) => ({
        _id: c._id, name: c.name, email: c.email || '', phone: c.phone || '', language: c.language, notes: c.notes || '',
        autoReminders: c.autoReminders !== false, optedOut: !!c.optedOut, bounced: !!c.bounced,
        attended: c.attended || 0, noShows: c.noShows || 0, repeatNoShow: (c.noShows || 0) >= REPEAT_NO_SHOWS,
      })),
      total, page, limit, pages: Math.ceil(total / limit),
    };
  }

  private cleanClient(body: any, partial: boolean) {
    const out: any = {};
    if (!partial || body?.name !== undefined) {
      const n = String(body?.name ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200);
      if (!n) throw new BadRequestException('Give the client a name');
      out.name = n; out.nameKey = nameKey(n);
    }
    if (body?.email !== undefined) out.email = cleanEmail(body.email);
    if (body?.phone !== undefined) out.phone = cleanPhone(body.phone);
    if (body?.language !== undefined) out.language = body.language === 'ar' ? 'ar' : 'en';
    if (body?.notes !== undefined) out.notes = String(body.notes ?? '').slice(0, 1000);
    if (body?.autoReminders !== undefined) out.autoReminders = body.autoReminders !== false;
    return out;
  }

  async createClient(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    const f = this.cleanClient(body, false);
    if (await this.clientModel.exists({ userserviceId: row._id, nameKey: f.nameKey })) throw new BadRequestException('A client with this name already exists');
    const c = await this.clientModel.create({ ...f, language: f.language || this.settingsOf(row).defaultLanguage, userId: row.userId, userserviceId: row._id });
    // Link appointments (e.g. from a calendar) that only had the name.
    await this.apptModel.updateMany({ userserviceId: row._id, clientId: { $exists: false }, clientName: new RegExp(`^${esc(c.name)}$`, 'i') }, { $set: { clientId: c._id } });
    await this.logAdmin(caller, row, ActivityAction.CREATE, `Admin added client "${c.name}"`, String(c._id));
    return c;
  }

  async updateClient(serviceId: string, id: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    const c = await this.client(row, id);
    const f = this.cleanClient(body, true);
    if (f.nameKey && f.nameKey !== c.nameKey && await this.clientModel.exists({ userserviceId: row._id, nameKey: f.nameKey })) {
      throw new BadRequestException('A client with this name already exists');
    }
    if (f.email !== undefined && f.email !== c.email) c.bounced = false;
    c.set(f);
    if (body?.resubscribe === true) c.optedOut = false;
    await c.save();
    await this.apptModel.updateMany({ userserviceId: row._id, clientId: { $exists: false }, clientName: new RegExp(`^${esc(c.name)}$`, 'i') }, { $set: { clientId: c._id } });
    await this.logAdmin(caller, row, ActivityAction.UPDATE, `Admin changed client "${c.name}"`, String(c._id));
    return c;
  }

  async removeClient(serviceId: string, id: string, caller: Caller) {
    const row = await this.service(serviceId, caller);
    const c = await this.client(row, id);
    await this.apptModel.updateMany({ clientId: c._id }, { $unset: { clientId: 1 } });
    await c.deleteOne();
    await this.logAdmin(caller, row, ActivityAction.DELETE, `Admin deleted client "${c.name}"`, String(c._id));
    return { ok: true };
  }

  // ── Waitlist (Pro) ──────────────────────────────────────────────────────

  private cleanWait(row: any, body: any) {
    const name = String(body?.name ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200);
    if (!name) throw new BadRequestException('Add the person\'s name');
    const email = cleanEmail(body?.email);
    const phone = cleanPhone(body?.phone);
    if (!email && !phone) throw new BadRequestException('Add an email or a phone number so they can be offered a slot');
    const days = Array.isArray(body?.days) ? [...new Set<number>(body.days.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6) : [];
    const minute = (v: any) => {
      if (v === undefined || v === null || v === '') return undefined;
      const m = String(v).match(/^(\d{1,2}):(\d{2})$/);
      if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new BadRequestException('Times look like 16:00');
      return Number(m[1]) * 60 + Number(m[2]);
    };
    const date = (v: any) => {
      if (!v) return undefined;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw new BadRequestException('Dates look like 2026-12-20');
      return String(v);
    };
    const fromMinute = minute(body?.from); const toMinute = minute(body?.to);
    if (fromMinute !== undefined && toMinute !== undefined && fromMinute >= toMinute) throw new BadRequestException('"From" must be before "to"');
    const calendarId = String(body?.calendarId || '').slice(0, 60);
    if (calendarId && !(row.config?.appointments?.calendars || []).some((c: any) => c.id === calendarId)) throw new BadRequestException('Unknown calendar');
    return {
      name, email, phone, language: body?.language === 'ar' ? 'ar' : body?.language === 'en' ? 'en' : this.settingsOf(row).defaultLanguage,
      service: String(body?.service ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 120), calendarId, days, fromMinute, toMinute,
      dateFrom: date(body?.dateFrom), dateTo: date(body?.dateTo),
    };
  }

  private waitView(w: any, row: any) {
    const hm = (m?: number) => (Number.isInteger(m) ? `${String(Math.floor(m! / 60)).padStart(2, '0')}:${String(m! % 60).padStart(2, '0')}` : '');
    return {
      _id: w._id, name: w.name, email: w.email || '', phone: w.phone || '', language: w.language, service: w.service || '',
      calendarId: w.calendarId || '', days: w.days || [], from: hm(w.fromMinute), to: hm(w.toMinute), dateFrom: w.dateFrom || '', dateTo: w.dateTo || '',
      status: w.status, joinedAt: w.createdAt,
    };
  }

  async waitlist(serviceId: string, caller: Caller, q: any) {
    const row = await this.service(serviceId, caller);
    const filter: any = { userserviceId: row._id, status: q.status === 'booked' ? 'booked' : 'waiting' };
    const page = Math.max(1, Math.floor(Number(q.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(q.limit) || 50)));
    const [rows, total, offers] = await Promise.all([
      this.waitModel.find(filter).sort({ createdAt: 1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.waitModel.countDocuments(filter),
      this.offerModel.find({ userserviceId: row._id }).sort({ createdAt: -1 }).limit(10).lean(),
    ]);
    const tz = this.tz(row);
    return {
      data: (rows as any[]).map((w) => this.waitView(w, row)), total, page, limit, pages: Math.ceil(total / limit),
      offers: (offers as any[]).map((o) => ({
        _id: o._id, when: fmtWhen(new Date(o.startAt), tz), service: o.service || '', status: o.status,
        offeredTo: o.candidates.length, expiresAt: o.expiresAt, createdAt: o.createdAt,
      })),
    };
  }

  async addToWaitlistInternal(row: any, f: any) {
    const limit = this.limitsOf(row).waitlist;
    if (await this.waitModel.countDocuments({ userserviceId: row._id, status: 'waiting' }) >= limit) {
      throw new BadRequestException(`Your waitlist holds up to ${limit.toLocaleString('en-US')} people — remove people who no longer need a slot.`);
    }
    return this.waitModel.create({ ...f, userId: row.userId, userserviceId: row._id, token: token() });
  }

  async addWaiting(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    this.assertPro(row, 'The waitlist');
    const f = this.cleanWait(row, body);
    const client = await this.upsertClient(row, { name: f.name, email: f.email, phone: f.phone, language: f.language });
    const w = await this.addToWaitlistInternal(row, { ...f, clientId: client?._id });
    await this.logAdmin(caller, row, ActivityAction.CREATE, `Admin added "${f.name}" to the waitlist`, String(w._id));
    return this.waitView(w.toObject(), row);
  }

  async updateWaiting(serviceId: string, id: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertPro(row, 'The waitlist');
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Not found');
    const w = await this.waitModel.findOne({ _id: new Types.ObjectId(id), userserviceId: row._id });
    if (!w) throw new NotFoundException('Not found');
    const f = this.cleanWait(row, { ...this.waitView(w.toObject(), row), ...body });
    w.set(f);
    if (f.fromMinute === undefined) w.set('fromMinute', undefined);
    if (f.toMinute === undefined) w.set('toMinute', undefined);
    await w.save();
    return this.waitView(w.toObject(), row);
  }

  async removeWaiting(serviceId: string, id: string, caller: Caller) {
    const row = await this.service(serviceId, caller);
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Not found');
    await this.waitModel.updateOne({ _id: new Types.ObjectId(id), userserviceId: row._id }, { $set: { status: 'removed' } });
    return { ok: true };
  }

  // A slot was freed: offer it to matching waitlist people (Pro, waitlist on).
  async freeSlot(row: any, a: any) {
    if (!isProPlan(row.plan?.tier) || !this.settingsOf(row).waitlistOn || !this.isLive(row)) return null;
    if (new Date(a.startAt).getTime() - Date.now() < OFFER_CUTOFF_MINUTES * 60000) return null;
    const offer = await this.offerModel.create({
      userId: row.userId, userserviceId: row._id, fromAppointmentId: a._id, startAt: a.startAt, endAt: a.endAt,
      service: a.service || '', calendarId: a.calendarId || '', expiresAt: offerExpiry(new Date(a.startAt)),
    });
    const sent = await this.offerNextBatch(row, offer);
    if (!sent) await this.offerModel.updateOne({ _id: offer._id }, { $set: { status: 'expired' } });
    return offer;
  }

  // Offers the slot to the next few matching people (in joining order).
  async offerNextBatch(row: any, offer: any): Promise<number> {
    const tz = this.tz(row);
    const today = localNow(tz).date;
    const already = new Set((offer.candidates || []).map((c: any) => String(c.entryId)));
    const waiting = await this.waitModel.find({ userserviceId: row._id, status: 'waiting' }).sort({ createdAt: 1 }).limit(2000).lean();
    const slot = { startAt: new Date(offer.startAt), service: offer.service, calendarId: offer.calendarId };
    const picks = (waiting as any[]).filter((w) => !already.has(String(w._id))
      && !(w.offerDay === today && (w.offersThatDay || 0) >= OFFERS_PER_DAY)
      && slotMatches(w, slot, tz),
    ).slice(0, OFFER_BATCH);
    if (!picks.length) return 0;
    const expiresAt = offerExpiry(new Date(offer.startAt));
    let sent = 0;
    for (const w of picks) {
      const tok = token();
      const res = await this.sendOffer(row, offer, w, tok);
      await this.offerModel.updateOne({ _id: offer._id }, {
        $push: { candidates: { entryId: w._id, token: tok, sentAt: new Date(), channel: res.channel || 'none' } }, $set: { expiresAt },
      });
      await this.waitModel.updateOne({ _id: w._id }, w.offerDay === today ? { $inc: { offersThatDay: 1 } } : { $set: { offerDay: today, offersThatDay: 1 } });
      if (res.ok) sent++;
    }
    if (!sent) this.logger.warn(`Waitlist offer ${String(offer._id)}: no message could be sent`);
    return picks.length;
  }

  private async sendOffer(row: any, offer: any, w: any, tok: string): Promise<{ ok: boolean; channel?: string }> {
    const business = this.businessOf(row);
    if (businessReady(business)) return { ok: false };
    const tz = this.tz(row);
    const lang = (w.language === 'ar' ? 'ar' : 'en') as 'en' | 'ar';
    const when = fmtWhen(new Date(offer.startAt), tz, lang);
    const link = `${frontendUrl()}/a/offer/${tok}`;
    const wa = row.config?.appointments?.whatsapp;
    if (wa?.enabled && wa.phoneNumberId && wa.accessToken && w.phone) {
      const r = await this.sendWhatsAppTemplate(row, wa.offerTemplate || 'waitlist_offer', w.phone, [w.name, business.businessName, when, offer.service || '-', link]);
      if (r.ok) return { ok: true, channel: 'whatsapp' };
    }
    const from = this.senderAddress();
    if (!w.email || !from || !(await this.reserve(row, 'emails', 1))) return { ok: false };
    const wording = readApptWording(row.config?.appointments?.wording)[lang].offer;
    const vars = { client: w.name, business: business.businessName, when, service: offer.service };
    const data = {
      lang, kind: 'offer' as const, businessName: business.businessName, address: business.address, mapUrl: business.mapUrl,
      businessPhone: business.phone, replyToEmail: business.replyToEmail, intro: fillApptWording(wording.body, vars), when, service: offer.service || '', pageUrl: link,
    };
    const id = await this.email.sendExternal({
      from: senderHeader(business.businessName, from), to: w.email, replyTo: business.replyToEmail,
      subject: fillApptWording(wording.subject, vars), html: apptClientHtml(data), text: apptClientText(data),
    });
    return { ok: !!id, channel: id ? 'email' : undefined };
  }

  private async offerByToken(tok: string) {
    if (!/^[A-Za-z0-9_-]{20,60}$/.test(String(tok || ''))) throw new NotFoundException('This link is not valid');
    const offer = await this.offerModel.findOne({ 'candidates.token': tok });
    if (!offer) throw new NotFoundException('This link is not valid');
    const row: any = await this.serviceModel.findOne({ _id: offer.userserviceId, isDeleted: false }).lean();
    if (!row) throw new NotFoundException('This link has expired');
    const cand = offer.candidates.find((c) => c.token === tok)!;
    const entry: any = await this.waitModel.findById(cand.entryId).lean();
    return { offer, row, cand, entry };
  }

  private offerView(offer: any, row: any, entry: any, mine: boolean) {
    const business = this.businessOf(row);
    const lang = (entry?.language === 'ar' ? 'ar' : 'en') as 'en' | 'ar';
    const open = offer.status === 'open' && new Date(offer.expiresAt).getTime() > Date.now();
    return {
      lang, business: { name: business.businessName, address: business.address, phone: business.phone, mapUrl: business.mapUrl },
      name: entry?.name || '', service: offer.service || '', when: fmtWhen(new Date(offer.startAt), this.tz(row), lang),
      state: mine ? 'yours' : open ? 'open' : offer.status === 'taken' ? 'taken' : 'expired',
    };
  }

  async offerPage(tok: string) {
    const { offer, row, entry, cand } = await this.offerByToken(tok);
    return this.offerView(offer.toObject(), row, entry, String(offer.takenBy || '') === String(cand.entryId));
  }

  // First tap wins: the offer is claimed atomically.
  async takeOffer(tok: string) {
    const { offer, row, cand, entry } = await this.offerByToken(tok);
    if (String(offer.takenBy || '') === String(cand.entryId)) return this.offerView(offer.toObject(), row, entry, true);
    const won = await this.offerModel.findOneAndUpdate(
      { _id: offer._id, status: 'open', expiresAt: { $gt: new Date() } },
      { $set: { status: 'taken', takenBy: cand.entryId } }, { new: true },
    );
    if (!won) return this.offerView((await this.offerModel.findById(offer._id).lean()) || offer.toObject(), row, entry, false);
    const client = entry ? await this.upsertClient(row, { name: entry.name, email: entry.email, phone: entry.phone, language: entry.language }) : undefined;
    await this.reserve(row, 'appointments', 1); // counted, never refused: the slot was already in the plan
    const a = await this.apptModel.create({
      userId: row.userId, userserviceId: row._id, clientId: client?._id, clientName: entry?.name || 'Waitlist client', service: offer.service || '',
      startAt: offer.startAt, endAt: offer.endAt, calendarId: offer.calendarId || undefined, source: 'waitlist',
      status: ApptStatus.CONFIRMED, answeredAt: new Date(), token: token(),
    });
    await this.offerModel.updateOne({ _id: offer._id }, { $set: { bookedAppointmentId: a._id } });
    if (entry) await this.waitModel.updateOne({ _id: entry._id }, { $set: { status: 'booked' } });
    const when = fmtWhen(new Date(offer.startAt), this.tz(row));
    await this.alertOwner(row, `Waitlist slot taken by ${entry?.name || 'a client'}`, '🎉',
      [`${when}${offer.service ? ` · ${offer.service}` : ''}`, entry?.phone ? `Phone: ${entry.phone}` : entry?.email ? `Email: ${entry.email}` : '',
        'Add the booking to your own calendar or booking system.'].filter(Boolean));
    return this.offerView(won.toObject(), row, entry, true);
  }

  async leaveWaitlist(tok: string) {
    if (!/^[A-Za-z0-9_-]{20,60}$/.test(String(tok || ''))) throw new NotFoundException('This link is not valid');
    const { entry } = await this.offerByToken(tok);
    if (entry) await this.waitModel.updateOne({ _id: entry._id, status: 'waiting' }, { $set: { status: 'removed' } });
    return { ok: true };
  }

  // ── Settings, business, wording, WhatsApp ───────────────────────────────

  async updateSettings(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    const patch = cleanApptSettingsPatch(body);
    if (patch.waitlistOn !== undefined && patch.waitlistOn) this.assertPro(row, 'The waitlist');
    const set: any = {};
    for (const [k, v] of Object.entries(patch)) set[`config.appointments.${k}`] = v;
    if (Object.keys(set).length) await this.serviceModel.updateOne({ _id: row._id }, { $set: set });
    await this.logAdmin(caller, row, ActivityAction.UPDATE, 'Admin changed appointment reminder settings');
    return readApptSettings({ ...(row.config as any)?.appointments, ...patch });
  }

  async updateBusiness(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    const patch = cleanApptBusinessPatch(body);
    const set: any = {};
    for (const [k, v] of Object.entries(patch)) set[`config.appointments.business.${k}`] = v;
    if (Object.keys(set).length) await this.serviceModel.updateOne({ _id: row._id }, { $set: set });
    return readApptBusiness({ ...(row.config as any)?.appointments?.business, ...patch });
  }

  async getWording(serviceId: string, caller: Caller) {
    const row = await this.service(serviceId, caller);
    return readApptWording(row.config?.appointments?.wording);
  }

  async updateWording(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertPro(row, 'Editing the wording');
    const patch = cleanApptWordingPatch(body);
    if (patch.reset) await this.serviceModel.updateOne({ _id: row._id }, { $unset: { 'config.appointments.wording': 1 } });
    else {
      const set: any = {};
      for (const [k, v] of Object.entries(patch)) set[`config.appointments.wording.${k}`] = v;
      await this.serviceModel.updateOne({ _id: row._id }, { $set: set });
    }
    return this.getWording(serviceId, caller);
  }

  async updateWhatsApp(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertPro(row, 'Automatic WhatsApp reminders');
    const set: any = {};
    const unset: any = {};
    if (body?.phoneNumberId !== undefined) {
      const id = String(body.phoneNumberId || '').trim();
      if (id && !/^\d{6,25}$/.test(id)) throw new BadRequestException('The phone number ID is the long number from Meta (digits only)');
      set['config.appointments.whatsapp.phoneNumberId'] = id;
    }
    if (body?.accessToken !== undefined) {
      const t = String(body.accessToken || '').trim();
      if (t && (t.length < 20 || t.length > 1000 || /\s/.test(t))) throw new BadRequestException('That access token doesn\'t look right');
      if (t) set['config.appointments.whatsapp.accessToken'] = this.seal(t); else unset['config.appointments.whatsapp.accessToken'] = 1;
    }
    for (const k of ['reminderTemplate', 'offerTemplate'] as const) {
      if (body?.[k] !== undefined) {
        const v = String(body[k] || '').trim().toLowerCase();
        if (!/^[a-z0-9_]{1,512}$/.test(v)) throw new BadRequestException('Template names use lower-case letters, numbers and _');
        set[`config.appointments.whatsapp.${k}`] = v;
      }
    }
    if (body?.templateLanguage !== undefined) {
      const v = String(body.templateLanguage || '').trim();
      if (!/^[a-z]{2}(_[A-Z]{2})?$/.test(v)) throw new BadRequestException('Template language looks like en, en_US or ar');
      set['config.appointments.whatsapp.templateLanguage'] = v;
    }
    if (body?.enabled !== undefined) {
      const w = { ...(row.config?.appointments?.whatsapp || {}), ...Object.fromEntries(Object.entries(set).map(([k, v]) => [k.split('.').pop(), v])) };
      if (body.enabled && (!w.phoneNumberId || !(w.accessToken || row.config?.appointments?.whatsapp?.accessToken))) {
        throw new BadRequestException('Add the phone number ID and access token first');
      }
      set['config.appointments.whatsapp.enabled'] = !!body.enabled;
    }
    await this.serviceModel.updateOne({ _id: row._id }, { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) });
    await this.logAdmin(caller, row, ActivityAction.UPDATE, 'Admin changed the WhatsApp connection');
    return this.whatsappView(await this.service(serviceId, caller));
  }

  async testWhatsApp(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertPro(row, 'Automatic WhatsApp reminders');
    const to = cleanPhone(body?.to, false);
    const business = this.businessOf(row);
    const r = await this.sendWhatsAppTemplate(row, row.config?.appointments?.whatsapp?.reminderTemplate || 'appointment_reminder', to,
      ['Test', business.businessName || 'Your business', fmtWhen(new Date(Date.now() + 86400000), this.tz(row)), 'Test appointment', `${frontendUrl()}/a/test`]);
    if (!r.ok) throw new BadRequestException(`WhatsApp said: ${r.error}`);
    return { ok: true };
  }

  // ── Stats, export, account data ─────────────────────────────────────────

  async stats(serviceId: string, caller: Caller) {
    const row = await this.service(serviceId, caller);
    const tz = this.tz(row);
    const since = new Date(Date.now() - 370 * 86400000);
    const agg = await this.apptModel.aggregate([
      { $match: { userserviceId: row._id, startAt: { $gte: since, $lt: new Date() } } },
      { $group: { _id: { m: { $dateToString: { format: '%Y-%m', date: '$startAt', timezone: tz } }, s: '$status', src: '$source' }, n: { $sum: 1 } } },
    ]);
    const months: Record<string, any> = {};
    for (const x of agg as any[]) {
      const m = months[x._id.m] || (months[x._id.m] = { month: x._id.m, total: 0, attended: 0, noShows: 0, cancelled: 0, fromWaitlist: 0 });
      m.total += x.n;
      if (x._id.s === ApptStatus.ATTENDED) m.attended += x.n;
      if (x._id.s === ApptStatus.NO_SHOW) m.noShows += x.n;
      if (x._id.s === ApptStatus.CANCELLED) m.cancelled += x.n;
      if (x._id.src === 'waitlist') m.fromWaitlist += x.n;
    }
    return Object.values(months).sort((a: any, b: any) => (a.month < b.month ? 1 : -1)).map((m: any) => ({ ...m, rate: noShowRate(m.attended, m.noShows) }));
  }

  async exportCsv(serviceId: string, caller: Caller) {
    const row = await this.service(serviceId, caller);
    const tz = this.tz(row);
    const rows = await this.apptModel.find({ userserviceId: row._id }).sort({ startAt: -1 }).limit(50000).lean();
    const clients = new Map((await this.clientModel.find({ userserviceId: row._id }).lean() as any[]).map((c) => [String(c._id), c]));
    const out: unknown[][] = [['Date', 'Time', 'Client', 'Email', 'Phone', 'Service', 'Status', 'Source', 'Answered at', 'Client message']];
    for (const a of rows as any[]) {
      const l = localParts(new Date(a.startAt), tz);
      const c: any = a.clientId ? clients.get(String(a.clientId)) : null;
      out.push([l.date, l.time, a.clientName, c?.email || '', c?.phone || '', a.service || '', a.status, a.source, a.answeredAt ? new Date(a.answeredAt).toISOString() : '', a.clientMessage || '']);
    }
    return { filename: `appointments-${localNow(tz).date}.csv`, csv: toCsv(out) };
  }

  async exportForUser(userId: string) {
    const uid = new Types.ObjectId(userId);
    const [appointments, clients, waitlist] = await Promise.all([
      this.apptModel.find({ userId: uid }).select('-token -__v').lean(),
      this.clientModel.find({ userId: uid }).select('-__v').lean(),
      this.waitModel.find({ userId: uid }).select('-token -__v').lean(),
    ]);
    return { appointments, clients, waitlist };
  }

  async purgeForUser(userId: string) {
    const uid = new Types.ObjectId(userId);
    await Promise.all([
      this.apptModel.deleteMany({ userId: uid }), this.clientModel.deleteMany({ userId: uid }),
      this.waitModel.deleteMany({ userId: uid }), this.offerModel.deleteMany({ userId: uid }),
    ]);
  }
}
