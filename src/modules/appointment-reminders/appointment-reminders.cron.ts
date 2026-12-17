import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import * as Sentry from '@sentry/nestjs';
import { ACTIVE_APPT, Appointment, AppointmentDocument, ApptStatus } from './schemas/appointment.schema';
import { ApptClient, ApptClientDocument } from './schemas/appt-client.schema';
import { SlotOffer, SlotOfferDocument } from './schemas/waitlist.schema';
import { PIPELINE_FILTER, PipelineUserService, PipelineUserServiceDocument, UserServiceStatus } from '../userservices/schemas/userservice.schema';
import { EmailService } from '../email/email.service';
import { localNow } from '../document-tracker/tracker-rules';
import {
  APPT_PIPELINE_TYPE, OFFER_CUTOFF_MINUTES, REPEAT_NO_SHOWS, isProPlan, localParts, noShowRate, readApptSettings, reminderDue, zonedToUtc,
} from './appointment-rules';
import { AppointmentRemindersService, frontendUrl } from './appointment-reminders.service';

const STATUS_LABEL: Record<string, string> = {
  scheduled: 'Not confirmed', confirmed: 'Confirmed', cancelled: 'Cancelled', reschedule_requested: 'Wants to reschedule',
  attended: 'Attended', no_show: 'No-show',
};

// Reminder engine. Every 5 minutes: (1) reminders that are due — each stage
// is recorded BEFORE the message goes (a crash skips one, never repeats it);
// (2) waitlist offers that expired go to the next people; (3) at each
// service's local morning time, the owner's list of today's appointments,
// and on the 1st (Pro) last month's report. Unpaid/paused services send nothing.
@Injectable()
export class AppointmentRemindersCron {
  private readonly logger = new Logger(AppointmentRemindersCron.name);

  constructor(
    @InjectModel(PipelineUserService.name) private serviceModel: Model<PipelineUserServiceDocument>,
    @InjectModel(Appointment.name) private apptModel: Model<AppointmentDocument>,
    @InjectModel(ApptClient.name) private clientModel: Model<ApptClientDocument>,
    @InjectModel(SlotOffer.name) private offerModel: Model<SlotOfferDocument>,
    @InjectModel('User') private userModel: Model<any>,
    private email: EmailService,
    private appts: AppointmentRemindersService,
  ) {}

  @Cron('*/5 * * * *')
  async tick() {
    try { await this.runDue(); } catch (err: any) {
      this.logger.error(`Appointment reminders failed: ${err?.message || err}`);
      Sentry.captureException(err, { tags: { area: 'appointment_reminders' } });
    }
  }

  private liveServices() {
    return this.serviceModel.find({
      ...PIPELINE_FILTER, 'config.pipelineType': APPT_PIPELINE_TYPE, isDeleted: false, 'config.paused': { $ne: true },
      $or: [{ isFreeForever: true }, { status: { $in: [UserServiceStatus.TRIAL, UserServiceStatus.ACTIVE] } }],
    }).lean();
  }

  async runDue(now = new Date()) {
    const out = { services: 0, reminders: 0, offers: 0, morning: 0 };
    for (const s of (await this.liveServices()) as any[]) {
      if (!this.appts.isLive(s)) continue;
      out.services++;
      try {
        out.reminders += await this.reminders(s, now);
        out.offers += await this.offers(s, now);
        out.morning += await this.morning(s, now);
        await this.monthly(s, now);
      } catch (err: any) {
        this.appts.report(err, s);
      }
    }
    return out;
  }

  private async reminders(s: any, now: Date): Promise<number> {
    const settings = readApptSettings(s.config?.appointments);
    const horizon = new Date(now.getTime() + Math.max(...settings.reminders) * 60000);
    const rows = await this.apptModel.find({
      userserviceId: s._id, status: { $in: ACTIVE_APPT }, startAt: { $gt: now, $lte: horizon },
    }).select('_id clientId clientName service startAt endAt status token remindersSent calendarId').limit(2000).lean();
    let sent = 0;
    for (const a of rows as any[]) {
      const due = reminderDue(a, settings.reminders, now);
      if (!due) continue;
      // Claim the stages first: only the server whose update lands sends.
      const claimed = await this.apptModel.updateOne(
        { _id: a._id, remindersSent: { $nin: due.mark } }, { $addToSet: { remindersSent: { $each: due.mark } } },
      );
      if (!claimed.modifiedCount || !due.send) continue;
      // A confirmed client still gets the last reminder; a client who switched
      // automatic reminders off (owner) or unsubscribed gets none.
      if (a.clientId) {
        const c: any = await this.clientModel.findById(a.clientId).select('autoReminders optedOut').lean();
        if (c && (c.autoReminders === false || c.optedOut)) continue;
      }
      const r = await this.appts.sendReminder(s, a);
      if (r.ok) sent++;
    }
    return sent;
  }

  private async offers(s: any, now: Date): Promise<number> {
    const expired = await this.offerModel.find({ userserviceId: s._id, status: 'open', expiresAt: { $lte: now } }).limit(50);
    let n = 0;
    for (const o of expired) {
      const stillTime = o.startAt.getTime() - now.getTime() > OFFER_CUTOFF_MINUTES * 60000;
      const claimed = await this.offerModel.updateOne({ _id: o._id, status: 'open', expiresAt: o.expiresAt }, { $set: { expiresAt: new Date(now.getTime() + 60000) } });
      if (!claimed.modifiedCount) continue;
      const picked = stillTime && isProPlan(s.plan?.tier) ? await this.appts.offerNextBatch(s, o.toObject()) : 0;
      if (picked) n += picked;
      else await this.offerModel.updateOne({ _id: o._id, status: 'open' }, { $set: { status: 'expired' } });
    }
    return n;
  }

  private async morning(s: any, now: Date): Promise<number> {
    const settings = readApptSettings(s.config?.appointments);
    if (!settings.morningEmail) return 0;
    const local = localNow(settings.timezone, now);
    if (local.hour * 60 + local.minute < settings.morningHour * 60 + settings.morningMinute) return 0;
    const claimed = await this.serviceModel.updateOne(
      { _id: s._id, 'config.appointments.lastMorningDate': { $ne: local.date } }, { $set: { 'config.appointments.lastMorningDate': local.date } },
    );
    if (!claimed.modifiedCount) return 0;
    const start = zonedToUtc(local.date, '00:00', settings.timezone);
    const rows = await this.apptModel.find({ userserviceId: s._id, startAt: { $gte: start, $lt: new Date(start.getTime() + 86400000) } })
      .sort({ startAt: 1 }).limit(200).lean();
    if (!rows.length) return 0;
    const owner: any = await this.userModel.findById(s.userId).select('name email').lean();
    if (!owner?.email) return 0;
    const list = (rows as any[]).map((a) => ({ time: localParts(new Date(a.startAt), settings.timezone).time, client: a.clientName, service: a.service || '', status: STATUS_LABEL[a.status] || a.status }));
    await this.email.sendApptMorning({ name: owner.name || '', email: owner.email }, {
      serviceName: s.name || 'Appointment Reminders', day: local.date, rows: list,
      unconfirmed: (rows as any[]).filter((a) => a.status === ApptStatus.SCHEDULED).length,
      link: `${frontendUrl()}/dashboard/modules/${String(s._id)}?tab=appointments`,
    });
    return 1;
  }

  private async monthly(s: any, now: Date) {
    if (!isProPlan(s.plan?.tier)) return;
    const settings = readApptSettings(s.config?.appointments);
    const local = localNow(settings.timezone, now);
    if (local.day !== 1 || local.hour * 60 + local.minute < settings.morningHour * 60 + settings.morningMinute) return;
    const claimed = await this.serviceModel.updateOne(
      { _id: s._id, 'config.appointments.lastMonthlyReport': { $ne: local.month } }, { $set: { 'config.appointments.lastMonthlyReport': local.month } },
    );
    if (!claimed.modifiedCount) return;
    const end = zonedToUtc(`${local.month}-01`, '00:00', settings.timezone);
    const prev = new Date(end.getTime() - 15 * 86400000).toISOString().slice(0, 7);
    const start = zonedToUtc(`${prev}-01`, '00:00', settings.timezone);
    const rows = await this.apptModel.find({ userserviceId: s._id, startAt: { $gte: start, $lt: end } }).select('status source clientId').lean();
    if (!rows.length) return;
    const count = (st: string) => (rows as any[]).filter((a) => a.status === st).length;
    const attended = count(ApptStatus.ATTENDED); const noShows = count(ApptStatus.NO_SHOW);
    const repeat = await this.clientModel.find({ userserviceId: s._id, noShows: { $gte: REPEAT_NO_SHOWS } }).select('name').limit(20).lean();
    const owner: any = await this.userModel.findById(s.userId).select('name email').lean();
    if (!owner?.email) return;
    const rate = noShowRate(attended, noShows);
    await this.email.sendApptMonthly({ name: owner.name || '', email: owner.email }, {
      serviceName: s.name || 'Appointment Reminders', period: prev, total: rows.length, attended, noShows, cancelled: count(ApptStatus.CANCELLED),
      fromWaitlist: (rows as any[]).filter((a) => a.source === 'waitlist').length, rate: rate === null ? '—' : `${rate}%`,
      repeat: (repeat as any[]).map((c) => c.name), link: `${frontendUrl()}/dashboard/modules/${String(s._id)}?tab=appointments`,
    });
  }
}
