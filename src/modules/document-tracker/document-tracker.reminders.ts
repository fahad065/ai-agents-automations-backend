import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as Sentry from '@sentry/nestjs';
import { TrackedItem, TrackedItemDocument, TrackedItemStatus } from './schemas/tracked-item.schema';
import {
  PIPELINE_FILTER, PipelineUserService, PipelineUserServiceDocument, UserServiceStatus,
} from '../userservices/schemas/userservice.schema';
import { EmailService, TrackerReminderLine } from '../email/email.service';
import {
  DueReminder, TRACKER_PIPELINE_TYPE, addDays, daysBetween, dueReminders, isProOrAbove, localNow, readSettings,
} from './tracker-rules';

// Reminder engine for the Document Expiry & Renewal Tracker.
//
// Runs every 15 minutes. Each tracker sends at most ONE reminder email a day
// to each person (a digest of everything due), at its own local reminder
// hour. A tracker is claimed atomically for the day before anything is sent
// (config.tracker.lastDigestDate), so a second server never sends twice.
// Pro: a document's own person (holderEmail) also gets their documents, and
// the owner gets a monthly report on the 1st. Unpaid trackers send nothing.
// Emails carry only titles, holders and dates — never files or numbers.
@Injectable()
export class DocumentTrackerReminders {
  private readonly logger = new Logger(DocumentTrackerReminders.name);

  constructor(
    @InjectModel(PipelineUserService.name) private serviceModel: Model<PipelineUserServiceDocument>,
    @InjectModel(TrackedItem.name) private itemModel: Model<TrackedItemDocument>,
    @InjectModel('User') private userModel: Model<any>,
    private email: EmailService,
  ) {}

  @Cron('*/15 * * * *')
  async tick() {
    try {
      await this.runDue();
    } catch (err: any) {
      this.logger.error(`Tracker reminders failed: ${err?.message || err}`);
      Sentry.captureException(err, { tags: { area: 'document_tracker_reminders' } });
    }
  }

  // Exposed for tests: `now` decides what "today" and "the hour" are.
  async runDue(now = new Date()) {
    const trackers = await this.serviceModel.find({
      ...PIPELINE_FILTER, 'config.pipelineType': TRACKER_PIPELINE_TYPE, isDeleted: false, 'config.paused': { $ne: true },
      $or: [{ isFreeForever: true }, { status: { $in: [UserServiceStatus.TRIAL, UserServiceStatus.ACTIVE] } }],
    }).select('_id userId name status trialEndDate isFreeForever plan config.tracker').lean();

    let sent = 0;
    for (const t of trackers as any[]) {
      if (!t.isFreeForever && t.status === UserServiceStatus.TRIAL && t.trialEndDate && new Date(t.trialEndDate) < now) continue;
      const settings = readSettings(t.config?.tracker);
      const local = localNow(settings.timezone, now);
      // Not before the tracker's local send time (hour:minute; the check runs every 15 min).
      if (local.hour * 60 + local.minute < settings.reminderHour * 60 + settings.reminderMinute) continue;
      try {
        if (t.config?.tracker?.lastDigestDate !== local.date) sent += await this.digest(t, settings, local.date, now);
        if (isProOrAbove(t.plan?.tier) && settings.monthlyReport && local.day === 1 && t.config?.tracker?.lastMonthlyReport !== local.month) {
          await this.monthlyReport(t, local.date, local.month);
        }
      } catch (err: any) {
        Sentry.captureException(err, { tags: { area: 'document_tracker_reminders', tenantUserId: String(t.userId) } });
      }
    }
    return { trackers: trackers.length, emails: sent };
  }

  private async digest(t: any, settings: ReturnType<typeof readSettings>, today: string, now: Date): Promise<number> {
    // Claim today for this tracker first.
    const claimed = await this.serviceModel.updateOne(
      { _id: t._id, 'config.tracker.lastDigestDate': { $ne: today } },
      { $set: { 'config.tracker.lastDigestDate': today } },
    );
    if (!claimed.modifiedCount) return 0;

    const maxOffset = Math.max(...settings.reminderOffsets, 0, 365);
    const horizon = addDays(today, maxOffset);
    const items = await this.itemModel.find({
      userserviceId: t._id, status: TrackedItemStatus.ACTIVE,
      $or: [{ expiryDate: { $gt: '', $lte: horizon } }, { renewalDate: { $gt: '', $lte: addDays(horizon, 3650) } }],
    }).select('title holderName holderEmail expiryDate renewalDate noticeDays autoRenews reminderOffsets remindersSent lastOverdueReminderAt').lean();

    const pro = isProOrAbove(t.plan?.tier);
    const perRecipient = new Map<string, TrackerReminderLine[]>();
    const updates: any[] = [];
    const owner: any = await this.userModel.findById(t.userId).select('name email').lean();
    if (!owner?.email) return 0;
    const ownerKey = String(owner.email).toLowerCase();

    for (const it of items as any[]) {
      const offsets = pro && it.reminderOffsets?.length ? it.reminderOffsets : settings.reminderOffsets;
      const due: DueReminder[] = dueReminders(it, offsets, today, { overdueWeekly: settings.overdueWeekly, now });
      if (!due.length) continue;
      const recipients = [ownerKey];
      if (pro && it.holderEmail && it.holderEmail.toLowerCase() !== ownerKey) recipients.push(it.holderEmail.toLowerCase());
      for (const d of due) {
        const line: TrackerReminderLine = { title: it.title, holderName: it.holderName || '', kind: d.kind, date: d.date, daysLeft: d.daysLeft };
        for (const r of recipients) {
          if (!perRecipient.has(r)) perRecipient.set(r, []);
          perRecipient.get(r)!.push(line);
        }
      }
      const keys = due.flatMap((d) => d.stageKeys);
      const overdue = due.some((d) => d.kind === 'overdue');
      updates.push({
        updateOne: {
          filter: { _id: it._id },
          update: {
            ...(keys.length ? { $addToSet: { remindersSent: { $each: keys } } } : {}),
            ...(overdue ? { $set: { lastOverdueReminderAt: now } } : {}),
            $push: { reminderLog: { $each: recipients.map((to) => ({ at: now, to, stage: due.map((d) => d.kind).join(',') })), $slice: -50 } },
          },
        },
      });
    }
    if (!perRecipient.size) {
      // Nothing due: a change made later today (new send time, new reminder
      // days, a document added or confirmed) re-opens the day — see
      // DocumentTrackerService.reopenToday(). Stage keys still stop repeats.
      await this.serviceModel.updateOne({ _id: t._id }, { $set: { 'config.tracker.lastDigestEmpty': true } });
      return 0;
    }
    await this.serviceModel.updateOne({ _id: t._id }, { $unset: { 'config.tracker.lastDigestEmpty': 1 } });

    // Record first, then send: a crash between the two skips a reminder
    // rather than repeating it.
    if (updates.length) await this.itemModel.bulkWrite(updates, { ordered: false });
    const link = `${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/modules/${String(t._id)}?tab=documents`;
    let sent = 0;
    for (const [to, lines] of perRecipient) {
      const isOwner = to === ownerKey;
      lines.sort((a, b) => a.daysLeft - b.daysLeft);
      await this.email.sendTrackerReminderEmail(
        { name: isOwner ? owner.name : '', email: to },
        { trackerName: t.name, lines: lines.slice(0, 100), more: Math.max(0, lines.length - 100), link: isOwner ? link : null, forHolder: !isOwner },
      );
      sent++;
    }
    return sent;
  }

  private async monthlyReport(t: any, today: string, month: string) {
    const claimed = await this.serviceModel.updateOne(
      { _id: t._id, 'config.tracker.lastMonthlyReport': { $ne: month } },
      { $set: { 'config.tracker.lastMonthlyReport': month } },
    );
    if (!claimed.modifiedCount) return;
    const owner: any = await this.userModel.findById(t.userId).select('name email').lean();
    if (!owner?.email) return;
    const uid = new Types.ObjectId(String(t._id));
    const [soon, overdue, review, tracked] = await Promise.all([
      this.itemModel.find({ userserviceId: uid, status: TrackedItemStatus.ACTIVE, expiryDate: { $gte: today, $lte: addDays(today, 60) } })
        .sort({ expiryDate: 1 }).limit(100).select('title holderName expiryDate').lean(),
      this.itemModel.find({ userserviceId: uid, status: TrackedItemStatus.ACTIVE, expiryDate: { $gt: '', $lt: today } })
        .sort({ expiryDate: 1 }).limit(100).select('title holderName expiryDate').lean(),
      this.itemModel.countDocuments({ userserviceId: uid, status: TrackedItemStatus.NEEDS_REVIEW }),
      this.itemModel.countDocuments({ userserviceId: uid, status: TrackedItemStatus.ACTIVE }),
    ]);
    const toLine = (kind: TrackerReminderLine['kind']) => (i: any): TrackerReminderLine =>
      ({ title: i.title, holderName: i.holderName || '', kind, date: i.expiryDate, daysLeft: daysBetween(today, i.expiryDate) });
    await this.email.sendTrackerMonthlyReport(
      { name: owner.name, email: owner.email },
      {
        trackerName: t.name, month, tracked, needsReview: review,
        overdue: overdue.map(toLine('overdue')), soon: soon.map(toLine('expiry')),
        link: `${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/modules/${String(t._id)}?tab=documents`,
      },
    );
  }
}
