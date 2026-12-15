import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as Sentry from '@sentry/nestjs';
import { CustomerAnswer, Receivable, ReceivableDocument, ReceivableStatus } from './schemas/receivable.schema';
import { PaymentCustomer, PaymentCustomerDocument } from './schemas/payment-customer.schema';
import {
  PIPELINE_FILTER, PipelineUserService, PipelineUserServiceDocument, UserServiceStatus,
} from '../userservices/schemas/userservice.schema';
import { EmailService, PaymentDigestLine } from '../email/email.service';
import { customerReminderHtml, customerReminderText, fmtMoney, CustomerReminderInvoice } from '../email/payment-emails';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationPriority, NotificationType } from '../notifications/schemas/notification.schema';
import { dueReminders, localNow } from '../document-tracker/tracker-rules';
import {
  PAYMENTS_PIPELINE_TYPE, Tone, addDays, balanceOf, businessReady, customerStageDue, dailyEmailCap, daysBetween,
  fillWording, isProPlan, isWorkingDay, money, readPaymentSettings, readWording, senderHeader, toneFor, toneForStage,
} from './payment-rules';
import { PaymentRemindersService } from './payment-reminders.service';

const TONE_RANK: Record<Tone, number> = { before: 0, due: 1, reminder: 2, firm: 3, final: 4 };
const frontend = () => (process.env.FRONTEND_URL || 'https://www.logicmate.io').replace(/\/+$/, '');
const apiBase = () => {
  const b = (process.env.PUBLIC_API_URL || process.env.BACKEND_URL || 'https://api.logicmate.io').replace(/\/+$/, '');
  return b.endsWith('/api/v1') ? b : `${b}/api/v1`;
};

// Reminder engine for the Invoice & Payment Reminders Assistant. Runs every
// 15 minutes; at each service's local send time it (1) sends the owner ONE
// list of invoices due soon / overdue, (2) on the first working day of the
// week a summary, on the 1st a monthly report (Pro), and (3) on Pro, with
// customer emails switched on, ONE email per customer covering their due
// invoices, on working days only. Every step is claimed atomically per day
// before anything is sent, so a second server never sends twice; a stage is
// recorded before its email goes, so a crash skips a reminder rather than
// repeating it. Unpaid / paused services send nothing.
@Injectable()
export class PaymentRemindersCron {
  private readonly logger = new Logger(PaymentRemindersCron.name);

  constructor(
    @InjectModel(PipelineUserService.name) private serviceModel: Model<PipelineUserServiceDocument>,
    @InjectModel(Receivable.name) private invoiceModel: Model<ReceivableDocument>,
    @InjectModel(PaymentCustomer.name) private customerModel: Model<PaymentCustomerDocument>,
    @InjectModel('User') private userModel: Model<any>,
    private email: EmailService,
    private notifications: NotificationsService,
    private payments: PaymentRemindersService,
  ) {}

  @Cron('*/15 * * * *')
  async tick() {
    try {
      await this.runDue();
    } catch (err: any) {
      this.logger.error(`Payment reminders failed: ${err?.message || err}`);
      Sentry.captureException(err, { tags: { area: 'payment_reminders' } });
    }
  }

  // Exposed for tests and the admin manual trigger: `now` decides the day and hour.
  async runDue(now = new Date()) {
    const services = await this.serviceModel.find({
      ...PIPELINE_FILTER, 'config.pipelineType': PAYMENTS_PIPELINE_TYPE, isDeleted: false, 'config.paused': { $ne: true },
      $or: [{ isFreeForever: true }, { status: { $in: [UserServiceStatus.TRIAL, UserServiceStatus.ACTIVE] } }],
    }).select('_id userId name status trialEndDate isFreeForever plan createdAt config.payments').lean();

    const out = { services: services.length, ownerEmails: 0, customerEmails: 0 };
    for (const s of services as any[]) {
      if (!s.isFreeForever && s.status === UserServiceStatus.TRIAL && s.trialEndDate && new Date(s.trialEndDate) < now) continue;
      const settings = readPaymentSettings(s.config?.payments);
      const local = localNow(settings.timezone, now);
      if (local.hour * 60 + local.minute < settings.reminderHour * 60 + settings.reminderMinute) continue;
      const p = s.config?.payments || {};
      try {
        if (p.lastDigestDate !== local.date) out.ownerEmails += await this.ownerDigest(s, settings, local.date, now);
        const firstDay = settings.workingDays === 'sun_thu' ? 0 : 1;
        const dow = new Date(`${local.date}T00:00:00Z`).getUTCDay();
        if (settings.weeklySummary && dow === firstDay && p.lastWeeklySummary !== local.date) await this.summary(s, 'weekly', local.date);
        if (isProPlan(s.plan?.tier) && settings.monthlyReport && local.day === 1 && p.lastMonthlyReport !== local.month) await this.summary(s, 'monthly', local.date);
        if (isProPlan(s.plan?.tier) && settings.customerEmails && p.lastCustomerRun !== local.date && isWorkingDay(local.date, settings.workingDays)) {
          out.customerEmails += await this.customerRun(s, settings, local.date, now);
        }
      } catch (err: any) {
        Sentry.captureException(err, { tags: { area: 'payment_reminders', tenantUserId: String(s.userId) } });
      }
    }
    return out;
  }

  private line(i: any, today: string): PaymentDigestLine {
    return {
      direction: i.direction === 'pay' ? 'pay' : 'collect', partyName: i.partyName || '', invoiceNumber: i.invoiceNumber || '',
      balance: balanceOf(i), currency: i.currency || 'USD', dueDate: i.dueDate, daysLeft: daysBetween(today, i.dueDate),
    };
  }

  // ── 1. The owner's list ────────────────────────────────────────────────
  private async ownerDigest(s: any, settings: ReturnType<typeof readPaymentSettings>, today: string, now: Date): Promise<number> {
    const claimed = await this.serviceModel.updateOne(
      { _id: s._id, 'config.payments.lastDigestDate': { $ne: today } },
      { $set: { 'config.payments.lastDigestDate': today } },
    );
    if (!claimed.modifiedCount) return 0;
    const horizon = addDays(today, Math.max(...settings.reminderOffsets, 0));
    const invs = await this.invoiceModel.find({ userserviceId: s._id, status: ReceivableStatus.OPEN, dueDate: { $gt: '', $lte: horizon } })
      .select('direction partyName invoiceNumber currency amount amountPaid dueDate remindersSent lastOverdueReminderAt').lean();
    const lines: PaymentDigestLine[] = [];
    const updates: any[] = [];
    for (const i of invs as any[]) {
      // One schedule for every invoice (simplified 2026-12-15): the Reminders tab's days.
      const due = dueReminders({ expiryDate: i.dueDate, remindersSent: i.remindersSent, lastOverdueReminderAt: i.lastOverdueReminderAt },
        settings.reminderOffsets, today, { overdueWeekly: settings.overdueWeekly, now });
      if (!due.length) continue;
      lines.push(this.line(i, today));
      const keys = due.flatMap((d) => d.stageKeys);
      const overdue = due.some((d) => d.kind === 'overdue');
      updates.push({ updateOne: { filter: { _id: i._id }, update: {
        ...(keys.length ? { $addToSet: { remindersSent: { $each: keys } } } : {}),
        ...(overdue ? { $set: { lastOverdueReminderAt: now } } : { $set: { updatedAt: new Date() } }),
      } } });
    }
    if (!lines.length) {
      await this.serviceModel.updateOne({ _id: s._id }, { $set: { 'config.payments.lastDigestEmpty': true } });
      return 0;
    }
    await this.serviceModel.updateOne({ _id: s._id }, { $unset: { 'config.payments.lastDigestEmpty': 1 } });
    const owner: any = await this.userModel.findById(s.userId).select('name email').lean();
    if (!owner?.email) return 0;
    if (updates.length) await this.invoiceModel.bulkWrite(updates, { ordered: false });
    const [needsReview, answers] = await Promise.all([
      this.invoiceModel.countDocuments({ userserviceId: s._id, status: ReceivableStatus.NEEDS_REVIEW }),
      this.invoiceModel.countDocuments({ userserviceId: s._id, status: ReceivableStatus.OPEN, customerAnswer: { $in: [CustomerAnswer.CLAIMED_PAID, CustomerAnswer.DISPUTED] } }),
    ]);
    lines.sort((a, b) => a.daysLeft - b.daysLeft);
    await this.email.sendPaymentOwnerDigest({ name: owner.name, email: owner.email }, {
      serviceName: s.name || 'Invoice & Payment Reminders', lines: lines.slice(0, 100), more: Math.max(0, lines.length - 100),
      needsReview, answers, link: `${frontend()}/dashboard/modules/${String(s._id)}?tab=invoices`,
    });
    return 1;
  }

  // ── 2. Weekly summary / monthly report ─────────────────────────────────
  private async summary(s: any, kind: 'weekly' | 'monthly', today: string) {
    const field = kind === 'weekly' ? 'config.payments.lastWeeklySummary' : 'config.payments.lastMonthlyReport';
    const mark = kind === 'weekly' ? today : today.slice(0, 7);
    const claimed = await this.serviceModel.updateOne({ _id: s._id, [field]: { $ne: mark } }, { $set: { [field]: mark } });
    if (!claimed.modifiedCount) return;
    const owner: any = await this.userModel.findById(s.userId).select('name email').lean();
    if (!owner?.email) return;
    const since = kind === 'weekly' ? addDays(today, -7) : (() => {
      const d = new Date(`${today}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 10);
    })();
    const uid = new Types.ObjectId(String(s._id));
    const [open, paid, needsReview] = await Promise.all([
      this.invoiceModel.find({ userserviceId: uid, status: ReceivableStatus.OPEN }).select('direction partyName invoiceNumber currency amount amountPaid dueDate').lean(),
      this.invoiceModel.find({ userserviceId: uid, status: ReceivableStatus.PAID, direction: 'collect', paidAt: { $gte: since, $lt: today } }).select('currency amountPaid').lean(),
      this.invoiceModel.countDocuments({ userserviceId: uid, status: ReceivableStatus.NEEDS_REVIEW }),
    ]);
    const per = new Map<string, { currency: string; toCollect: number; overdue: number; collected: number; toPay: number }>();
    const get = (c: string) => { if (!per.has(c)) per.set(c, { currency: c, toCollect: 0, overdue: 0, collected: 0, toPay: 0 }); return per.get(c)!; };
    for (const i of open as any[]) {
      const r = get(i.currency || 'USD'); const b = balanceOf(i);
      if (i.direction === 'pay') r.toPay = money(r.toPay + b);
      else { r.toCollect = money(r.toCollect + b); if (i.dueDate && i.dueDate < today) r.overdue = money(r.overdue + b); }
    }
    for (const i of paid as any[]) { const r = get(i.currency || 'USD'); r.collected = money(r.collected + (i.amountPaid || 0)); }
    if (!open.length && !paid.length && !needsReview) return; // nothing to say
    const overdueLines = (open as any[]).filter((i) => i.direction !== 'pay' && i.dueDate && i.dueDate < today)
      .sort((a, b) => (a.dueDate < b.dueDate ? -1 : 1)).slice(0, 10).map((i) => this.line(i, today));
    await this.email.sendPaymentSummary({ name: owner.name, email: owner.email }, {
      kind, serviceName: s.name || 'Invoice & Payment Reminders', period: kind === 'weekly' ? `week of ${today}` : since.slice(0, 7),
      rows: [...per.values()], overdueLines, needsReview, link: `${frontend()}/dashboard/modules/${String(s._id)}?tab=invoices`,
    });
  }

  // ── 3. Reminders to customers (Pro) ────────────────────────────────────
  private async customerRun(s: any, settings: ReturnType<typeof readPaymentSettings>, today: string, now: Date): Promise<number> {
    const business = this.payments.businessOf(s);
    const sender = this.payments.senderAddress();
    if (businessReady(business) || !sender) return 0;
    const claimed = await this.serviceModel.updateOne(
      { _id: s._id, 'config.payments.lastCustomerRun': { $ne: today } },
      { $set: { 'config.payments.lastCustomerRun': today } },
    );
    if (!claimed.modifiedCount) return 0;

    const invs = await this.invoiceModel.find({
      userserviceId: s._id, status: ReceivableStatus.OPEN, direction: 'collect', customerId: { $exists: true },
      customerPaused: { $ne: true }, customerFinished: { $ne: true }, dueDate: { $gt: '' },
      customerAnswer: { $nin: [CustomerAnswer.CLAIMED_PAID, CustomerAnswer.DISPUTED] },
      $or: [{ customerAnswer: { $ne: CustomerAnswer.PROMISED } }, { promisedDate: { $lt: today } }],
    }).lean();
    if (!invs.length) return 0;
    const byCustomer = new Map<string, any[]>();
    for (const i of invs as any[]) {
      const k = String(i.customerId);
      if (!byCustomer.has(k)) byCustomer.set(k, []);
      byCustomer.get(k)!.push(i);
    }
    const customers = await this.customerModel.find({ _id: { $in: [...byCustomer.keys()].map((k) => new Types.ObjectId(k)) } });
    const wording = readWording(s.config?.payments?.wording);
    let sent = 0;
    for (const c of customers) {
      // autoReminders false = the owner switched automatic emails off for this customer (Send now still works).
      if (!c.email || c.optedOut || c.bounced || c.autoReminders === false) continue;
      const due: { inv: any; stage: NonNullable<ReturnType<typeof customerStageDue>>; schedule: number[] }[] = [];
      for (const inv of byCustomer.get(String(c._id)) || []) {
        const schedule = settings.customerSchedule; // one schedule for every customer
        const stage = customerStageDue(inv, schedule, today);
        if (stage) due.push({ inv, stage, schedule });
      }
      if (!due.length) continue;
      const ok = await this.claimEmail(s, now);
      if (!ok) {
        await this.limitReached(s);
        break;
      }
      sent += (await this.sendToCustomer(s, c, due, wording, today, now, business, sender)) ? 1 : 0;
    }
    return sent;
  }

  // One email from this month's allowance and today's cap, reserved atomically.
  private async claimEmail(s: any, now: Date): Promise<boolean> {
    const cap = dailyEmailCap(s.plan?.tier, s.createdAt, now);
    const day = now.toISOString().slice(0, 10);
    const inc = await this.serviceModel.updateOne(
      { _id: s._id, 'config.payments.dailyEmails.day': day, 'config.payments.dailyEmails.count': { $lt: cap } },
      { $inc: { 'config.payments.dailyEmails.count': 1 } },
    );
    if (!inc.modifiedCount) {
      const fresh = await this.serviceModel.updateOne(
        { _id: s._id, 'config.payments.dailyEmails.day': { $ne: day } },
        { $set: { 'config.payments.dailyEmails': { day, count: 1 } } },
      );
      if (!fresh.modifiedCount || cap < 1) return false;
    }
    if (await this.payments.reserve(s, 'emails', 1)) return true;
    await this.serviceModel.updateOne({ _id: s._id, 'config.payments.dailyEmails.count': { $gt: 0 } }, { $inc: { 'config.payments.dailyEmails.count': -1 } });
    return false;
  }

  private async limitReached(s: any) {
    await this.payments.warnIfNearLimit(s);
    const key = `emails-stopped:${new Date().toISOString().slice(0, 10)}`;
    const claimed = await this.serviceModel.updateOne(
      { _id: s._id, 'config.payments.limitWarnings': { $ne: key } },
      { $push: { 'config.payments.limitWarnings': { $each: [key], $slice: -20 } } },
    );
    if (!claimed.modifiedCount) return;
    await this.notifications.create({
      userId: String(s.userId), type: NotificationType.SYSTEM_ALERT, priority: NotificationPriority.HIGH,
      title: 'Customer reminders paused for today',
      message: 'Your plan\'s email allowance (this month, or today\'s safe sending limit) is used up. Reminders carry on tomorrow or next month.',
      actionUrl: `/dashboard/modules/${String(s._id)}`, metadata: { kind: 'payments_email_limit' },
    }).catch(() => undefined);
  }

  // Builds and sends one customer's email for the given invoices; records
  // the stages first. Also used by "Send now" (manual, Pro).
  async sendToCustomer(
    s: any, c: PaymentCustomerDocument, due: { inv: any; stage: { offset: number; keys: string[]; isLast: boolean; first: boolean; daysLate: number }; schedule: number[] }[],
    wording: ReturnType<typeof readWording>, today: string, now: Date, business: ReturnType<PaymentRemindersService['businessOf']>, sender: string,
    forcedTone?: Tone,
  ): Promise<boolean> {
    const tone = forcedTone || due.map((d) => toneForStage(d.stage, d.schedule)).sort((a, b) => TONE_RANK[b] - TONE_RANK[a])[0];
    const lang = c.language === 'ar' ? 'ar' : 'en';
    const totalsMap = new Map<string, number>();
    for (const d of due) totalsMap.set(d.inv.currency || 'USD', money((totalsMap.get(d.inv.currency || 'USD') || 0) + balanceOf(d.inv)));
    const totals = [...totalsMap.entries()].map(([cur, n]) => fmtMoney(n, cur)).join(' + ');
    const vars = { customer: c.name, business: business.businessName, count: String(due.length), total: totals };
    const w = wording[lang][tone];
    const token = await this.payments.payToken(c._id as Types.ObjectId);
    const page = `${frontend()}/pay/${token}`;
    const data = {
      lang: lang as 'en' | 'ar', businessName: business.businessName, logoUrl: business.logoUrl, address: business.address,
      replyToEmail: business.replyToEmail, customerName: c.name, intro: fillWording(w.body, vars),
      invoices: due.map((d): CustomerReminderInvoice => ({
        invoiceNumber: d.inv.invoiceNumber || '', issueDate: d.inv.issueDate || '', dueDate: d.inv.dueDate,
        currency: d.inv.currency || 'USD', balance: balanceOf(d.inv), daysLate: daysBetween(d.inv.dueDate, today),
      })),
      totals, bankDetails: business.bankDetails, paymentLink: business.paymentLink, mpesa: business.mpesa,
      pageUrl: page, paidUrl: `${page}?a=paid`, unsubscribeUrl: `${page}?unsubscribe=1`,
    };
    // Record first, then send (a crash skips one reminder rather than repeating it).
    const stageLabel = forcedTone ? `manual:${tone}` : tone;
    await this.invoiceModel.bulkWrite(due.map((d) => ({ updateOne: { filter: { _id: d.inv._id }, update: {
      ...(d.stage.keys.length ? { $addToSet: { customerStagesSent: { $each: d.stage.keys } } } : {}),
      $set: {
        ...(d.stage.isLast && !forcedTone ? { customerFinished: true } : {}),
        ...(d.inv.customerAnswer === CustomerAnswer.PROMISED ? { customerAnswer: CustomerAnswer.NONE } : {}),
      },
      $push: { customerLog: { $each: [{ at: now, to: c.email, stage: stageLabel }], $slice: -50 } },
    } } })), { ordered: false });
    const id = await this.email.sendExternal({
      from: senderHeader(business.businessName, sender), to: c.email, cc: c.ccEmail || undefined, replyTo: business.replyToEmail,
      subject: fillWording(w.subject, vars), html: customerReminderHtml(data), text: customerReminderText(data),
      headers: {
        'List-Unsubscribe': `<${apiBase()}/pay/${token}/unsubscribe>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    });
    if (!id) {
      await this.payments.release(s, 'emails', 1);
      return false;
    }
    await this.customerModel.updateOne({ _id: c._id }, {
      $set: { lastEmailAt: now }, $push: { recentEmailIds: { $each: [id], $slice: -50 } },
    });
    await this.invoiceModel.updateMany(
      { _id: { $in: due.map((d) => d.inv._id) }, 'customerLog.at': now },
      { $set: { 'customerLog.$.emailId': id } },
    );
    const finished = due.filter((d) => d.stage.isLast && !forcedTone);
    if (finished.length) {
      await this.notifications.create({
        userId: String(s.userId), type: NotificationType.SYSTEM_ALERT, priority: NotificationPriority.MEDIUM,
        title: `Last automatic reminder sent to ${c.name}`,
        message: `${finished.map((d) => d.inv.invoiceNumber || 'Invoice').join(', ')} — no more automatic emails will go for ${finished.length === 1 ? 'it' : 'them'}. Follow up yourself, or press "Send now" to remind again.`,
        actionUrl: `/dashboard/modules/${String(s._id)}?tab=invoices`, metadata: { kind: 'payment_final' },
      }).catch(() => undefined);
    }
    await this.payments.warnIfNearLimit(s);
    return true;
  }

  // "Send now" (Pro): remind one customer about all their open invoices that
  // are due or overdue, today, whatever the schedule. Once a day per customer.
  async sendNow(serviceId: string, customerId: string, caller: { userId: string; isAdmin: boolean }) {
    const row: any = await this.payments.service(serviceId, caller);
    if (!this.payments.isLive(row)) throw new BadRequestException('Your subscription is not active — renew it in the Billing tab.');
    if (!isProPlan(row.plan?.tier)) throw new BadRequestException('Emails to your customers are part of the Pro plan');
    const business = this.payments.businessOf(row);
    const missing = businessReady(business);
    if (missing) throw new BadRequestException(`${missing} on the Business details card first`);
    const sender = this.payments.senderAddress();
    if (!sender) throw new BadRequestException('Customer emails are not switched on yet on this server');
    if (!Types.ObjectId.isValid(customerId)) throw new BadRequestException('Customer not found');
    const c = await this.customerModel.findOne({ _id: new Types.ObjectId(customerId), userserviceId: row._id });
    if (!c) throw new BadRequestException('Customer not found');
    if (!c.email) throw new BadRequestException(`Add ${c.name}'s email first`);
    if (c.optedOut) throw new BadRequestException(`${c.name} unsubscribed from reminder emails`);
    if (c.bounced) throw new BadRequestException(`${c.email} bounced — fix the address first`);
    if (c.lastEmailAt && Date.now() - new Date(c.lastEmailAt).getTime() < 20 * 3600000) {
      throw new BadRequestException(`${c.name} already got a reminder in the last 20 hours`);
    }
    const settings = readPaymentSettings(row.config?.payments);
    const today = localNow(settings.timezone).date;
    const invs = await this.invoiceModel.find({
      customerId: c._id, userserviceId: row._id, status: ReceivableStatus.OPEN, direction: 'collect', dueDate: { $gt: '', $lte: addDays(today, 7) },
    }).lean();
    if (!invs.length) throw new BadRequestException(`${c.name} has no open invoices due in the next 7 days or overdue`);
    if (!(await this.claimEmail(row, new Date()))) throw new BadRequestException('Your plan\'s email allowance is used up for now');
    const maxLate = Math.max(...invs.map((i: any) => daysBetween(i.dueDate, today)));
    const tone: Tone = maxLate < 0 ? 'before' : maxLate === 0 ? 'due' : toneFor(maxLate, [maxLate + 1]);
    const ok = await this.sendToCustomer(row, c,
      invs.map((inv: any) => ({ inv, stage: { offset: 0, keys: [], isLast: false, first: false, daysLate: daysBetween(inv.dueDate, today) }, schedule: settings.customerSchedule })),
      readWording(row.config?.payments?.wording), today, new Date(), business, sender, tone);
    if (!ok) throw new BadRequestException('The email could not be sent — please try again later');
    return { ok: true, invoices: invs.length };
  }
}
