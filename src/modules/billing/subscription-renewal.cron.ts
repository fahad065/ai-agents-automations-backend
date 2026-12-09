import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import * as Sentry from '@sentry/nestjs';
import { UserService, UserServiceDocument, UserServiceStatus } from '../userservices/schemas/userservice.schema';
import { EmailService } from '../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationPriority, NotificationType } from '../notifications/schemas/notification.schema';

const DAY = 24 * 60 * 60 * 1000;
export const RENEWAL_REMINDER_DAYS = 5;

// Paid months (owner decision 2026-12-09), for every type — chatbots,
// agents, automations. Trials have their own crons; this covers what comes
// after the first payment:
//  1. 5 days before `nextRenewalDate`: one "renewal due" email with the
//     amount and a link to the Billing tab (claimed per renewal date in
//     `renewalReminderFor`, so it's sent once per month even with 2 replicas).
//  2. Once `nextRenewalDate` has passed unpaid: active → past_due (claimed
//     atomically), one email to the owner, a dashboard notice, an admin
//     alert. past_due stops the service (chat engine, runs, tracker adds);
//     confirming the payment makes it active again.
// Free-forever services and services without a monthly fee are skipped.
@Injectable()
export class SubscriptionRenewalCron {
  private readonly logger = new Logger(SubscriptionRenewalCron.name);

  constructor(
    @InjectModel(UserService.name) private model: Model<UserServiceDocument>,
    @InjectModel('User') private userModel: Model<any>,
    private email: EmailService,
    private notifications: NotificationsService,
  ) {}

  @Cron('30 9 * * *')
  async tick() {
    try {
      await this.run();
    } catch (err: any) {
      this.logger.error(`Renewal check failed: ${err?.message || err}`);
      Sentry.captureException(err);
    }
  }

  private paying() {
    return { isDeleted: { $ne: true }, isFreeForever: { $ne: true }, 'plan.monthlyFee': { $gt: 0 }, status: UserServiceStatus.ACTIVE };
  }

  private link(row: any) {
    const base = process.env.FRONTEND_URL || 'https://www.logicmate.io';
    return `${base}/dashboard/${row.type === 'chatbot' ? 'chatbots' : 'modules'}/${String(row._id)}?tab=billing`;
  }

  async run() {
    const now = new Date();
    let reminded = 0;
    let lapsed = 0;

    // 1. Reminders: renewal within the next 5 days, not yet reminded for this date.
    const soon = await this.model.find({
      ...this.paying(), nextRenewalDate: { $gt: now, $lte: new Date(+now + RENEWAL_REMINDER_DAYS * DAY) },
    }).select('_id nextRenewalDate renewalReminderFor').lean();
    for (const s of soon) {
      if (s.renewalReminderFor && +new Date(s.renewalReminderFor) === +new Date(s.nextRenewalDate!)) continue;
      const row: any = await this.model.findOneAndUpdate(
        { _id: s._id, ...this.paying(), nextRenewalDate: s.nextRenewalDate, renewalReminderFor: { $ne: s.nextRenewalDate } },
        { $set: { renewalReminderFor: s.nextRenewalDate } },
        { new: true },
      ).lean();
      if (!row) continue;
      try {
        const user: any = await this.userModel.findById(row.userId).select('name email').lean();
        if (!user?.email) continue;
        const daysLeft = Math.max(1, Math.ceil((+new Date(row.nextRenewalDate) - +now) / DAY));
        await this.email.sendRenewalReminderEmail({ name: user.name, email: user.email }, {
          serviceName: row.name, daysLeft, renewalDate: new Date(row.nextRenewalDate),
          amount: row.plan.monthlyFee, currency: row.plan.currency || 'USD', link: this.link(row),
        });
        await this.notifications.create({
          userId: String(row.userId), type: NotificationType.SYSTEM_ALERT, priority: NotificationPriority.MEDIUM,
          title: `"${row.name}" renews in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`,
          message: `Next month: ${row.plan.currency || 'USD'} ${row.plan.monthlyFee}. Pay by bank transfer from the Billing tab so it keeps running.`,
          actionUrl: this.link(row).replace(/^https?:\/\/[^/]+/, ''), metadata: { kind: 'renewal_reminder', userserviceId: String(row._id) },
        }).catch(() => undefined);
        reminded++;
      } catch (err: any) {
        Sentry.captureException(err, { tags: { tenantUserId: String(row.userId), userserviceId: String(row._id) } });
      }
    }

    // 2. Lapsed: renewal date passed and no payment confirmed.
    const due = await this.model.find({ ...this.paying(), nextRenewalDate: { $lte: now } }).select('_id').lean();
    for (const { _id } of due) {
      const row: any = await this.model.findOneAndUpdate(
        { _id, ...this.paying(), nextRenewalDate: { $lte: now } },
        { $set: { status: UserServiceStatus.PAST_DUE } },
        { new: true },
      ).lean();
      if (!row) continue;
      try {
        const user: any = await this.userModel.findById(row.userId).select('name email').lean();
        if (user?.email) {
          await this.email.sendRenewalLapsedEmail({ name: user.name, email: user.email }, {
            serviceName: row.name, amount: row.plan.monthlyFee, currency: row.plan.currency || 'USD',
            isChatbot: row.type === 'chatbot', link: this.link(row),
          });
        }
        await this.notifications.create({
          userId: String(row.userId), type: NotificationType.SYSTEM_ALERT, priority: NotificationPriority.HIGH,
          title: `"${row.name}" is paused — payment due`,
          message: 'Your paid month ended. Pay from the Billing tab and it starts again straight away; nothing is deleted.',
          actionUrl: this.link(row).replace(/^https?:\/\/[^/]+/, ''), metadata: { kind: 'renewal_lapsed', userserviceId: String(row._id) },
        }).catch(() => undefined);
        await this.email.sendAdminAlert(`Payment due: ${row.name}`,
          `${user?.name || 'A customer'} (${user?.email || String(row.userId)}) — "${row.name}" (${row.type}) passed its renewal date unpaid and is now Payment due (${row.plan.currency || 'USD'} ${row.plan.monthlyFee}/month).`)
          .catch(() => undefined);
        lapsed++;
      } catch (err: any) {
        Sentry.captureException(err, { tags: { tenantUserId: String(row.userId), userserviceId: String(row._id) } });
      }
    }

    if (reminded || lapsed) this.logger.log(`Renewals: ${reminded} reminded, ${lapsed} now payment due`);
    return { reminded, lapsed };
  }
}
