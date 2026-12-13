import {
  BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import axios from 'axios';
import { randomBytes } from 'crypto';
import * as Sentry from '@sentry/nestjs';
import { CustomerAnswer, Receivable, ReceivableDocument, ReceivableStatus } from './schemas/receivable.schema';
import { PaymentCustomer, PaymentCustomerDocument } from './schemas/payment-customer.schema';
import {
  PIPELINE_FILTER, PipelineUserService, PipelineUserServiceDocument, UserServiceStatus,
} from '../userservices/schemas/userservice.schema';
import { StorageService } from '../storage/storage.service';
import { ApiKeysService } from '../api-keys/api-keys.service';
import { PipelineRunsService } from '../pipeline-runs/pipeline-runs.service';
import { ActivityLogsService } from '../activity-logs/activity-logs.service';
import { ActivityAction, ActorRole } from '../activity-logs/schemas/activity-log.schema';
import type { UploadsService } from '../uploads/uploads.service';
import { EmailService } from '../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationPriority, NotificationType } from '../notifications/schemas/notification.schema';
import { SIMPLE_EMAIL, cleanOffsets, localNow, toCsv } from '../document-tracker/tracker-rules';
import {
  INVOICE_READ_JOB_TYPE, INVOICE_READ_RUN_PREFIX, PAYMENTS_PIPELINE_TYPE, PaymentSettings, addDays, agingBucket,
  balanceOf, businessReady, cleanAmount, cleanBusinessPatch, cleanCurrency, cleanInvoiceFields, cleanPaymentCustomLimits,
  cleanPaymentSettingsPatch, cleanSchedule, cleanWordingPatch, daysBetween, invoiceState, isProPlan, missingForConfirm,
  money, nameKey, paymentLimitWarnings, paymentLimitsFor, readBusiness, readPaymentSettings, readWording,
} from './payment-rules';

export interface Caller { userId: string; isAdmin: boolean }

const COUNTED = [ReceivableStatus.NEEDS_REVIEW, ReceivableStatus.OPEN];
const AI_PROVIDERS = ['openai', 'anthropic', 'gemini'];
const MAX_IMPORT_ROWS = 500;
export const INVOICE_UPLOAD_PURPOSE = 'invoice-document';
export const LOGO_UPLOAD_PURPOSE = 'business-logo';
const PAY_LINK_GRACE_DAYS = 60;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Invoice & Payment Reminders Assistant (owner-approved 2026-12-13).
// One service = one `userservices` row (automation, pipelineType
// 'payment_reminders'); its invoices are `receivables`, its customers
// `paymentcustomers`. Every method scopes by owner (another customer gets
// 404); admins may act for a customer (support) and that is logged.
@Injectable()
export class PaymentRemindersService implements OnModuleInit {
  private readonly logger = new Logger(PaymentRemindersService.name);
  private uploads!: UploadsService;

  constructor(
    @InjectModel(Receivable.name) private invoiceModel: Model<ReceivableDocument>,
    @InjectModel(PaymentCustomer.name) private customerModel: Model<PaymentCustomerDocument>,
    @InjectModel(PipelineUserService.name) private serviceModel: Model<PipelineUserServiceDocument>,
    @InjectModel('User') private userModel: Model<any>,
    private storage: StorageService,
    private apiKeys: ApiKeysService,
    private runs: PipelineRunsService,
    private activity: ActivityLogsService,
    private config: ConfigService,
    private moduleRef: ModuleRef,
    private email: EmailService,
    private notifications: NotificationsService,
  ) {}

  onModuleInit() {
    // Lazy: the uploads module also needs this service (its upload purposes).
    const { UploadsService } = require('../uploads/uploads.service');
    this.uploads = this.moduleRef.get(UploadsService, { strict: false });
  }

  // ── Access ──────────────────────────────────────────────────────────────

  async service(serviceId: string, caller: Caller): Promise<PipelineUserServiceDocument> {
    if (!Types.ObjectId.isValid(serviceId)) throw new NotFoundException('Service not found');
    const filter: any = {
      _id: new Types.ObjectId(serviceId), ...PIPELINE_FILTER, isDeleted: false, 'config.pipelineType': PAYMENTS_PIPELINE_TYPE,
    };
    if (!caller.isAdmin) filter.userId = new Types.ObjectId(caller.userId);
    const row = await this.serviceModel.findOne(filter);
    if (!row) throw new NotFoundException('Service not found');
    return row;
  }

  // Adding or changing invoices needs a live subscription; reading and
  // exporting never does (customers can always get their data out).
  isLive(row: any): boolean {
    if (row.isFreeForever) return true;
    const lapsedTrial = row.status === UserServiceStatus.TRIAL && row.trialEndDate && new Date(row.trialEndDate).getTime() < Date.now();
    return !lapsedTrial && [UserServiceStatus.TRIAL, UserServiceStatus.ACTIVE].includes(row.status);
  }

  private assertLive(row: PipelineUserServiceDocument) {
    if (!this.isLive(row)) {
      throw new ForbiddenException('Your subscription is not active — renew it in the Billing tab to add or change invoices.');
    }
  }

  private async invoice(row: PipelineUserServiceDocument, id: string): Promise<ReceivableDocument> {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Invoice not found');
    const inv = await this.invoiceModel.findOne({ _id: new Types.ObjectId(id), userserviceId: row._id });
    if (!inv) throw new NotFoundException('Invoice not found');
    return inv;
  }

  private async customer(row: PipelineUserServiceDocument, id: string): Promise<PaymentCustomerDocument> {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Customer not found');
    const c = await this.customerModel.findOne({ _id: new Types.ObjectId(id), userserviceId: row._id });
    if (!c) throw new NotFoundException('Customer not found');
    return c;
  }

  // The owner's daily list already went out today with nothing in it: a
  // change made later today lets the next 15-minute check look again.
  private async reopenToday(row: PipelineUserServiceDocument) {
    await this.serviceModel.updateOne(
      { _id: row._id, 'config.payments.lastDigestEmpty': true },
      { $unset: { 'config.payments.lastDigestDate': 1, 'config.payments.lastDigestEmpty': 1 } },
    );
  }

  private async logAdmin(caller: Caller, row: PipelineUserServiceDocument, action: ActivityAction, description: string, entityId?: string) {
    if (!caller.isAdmin || String(row.userId) === caller.userId) return;
    await this.activity.record({
      userId: String(row.userId), actorId: caller.userId, actorRole: ActorRole.ADMIN,
      action, entityType: 'receivable', entityId: entityId || String(row._id), description,
    }).catch(() => undefined);
  }

  settingsOf(row: any): PaymentSettings {
    return readPaymentSettings(row?.config?.payments);
  }

  businessOf(row: any) {
    return readBusiness(row?.config?.payments?.business);
  }

  today(row: any): string {
    return localNow(this.settingsOf(row).timezone).date;
  }

  // The sending address for customer emails (Railway PAYMENT_REMINDERS_FROM).
  senderAddress(): string {
    const v = String(this.config.get<string>('PAYMENT_REMINDERS_FROM') || '').trim();
    return SIMPLE_EMAIL.test(v) ? v : '';
  }

  // ── Limits ──────────────────────────────────────────────────────────────

  limitsOf(row: any) {
    return paymentLimitsFor(row?.plan?.tier, row?.config?.payments?.customLimits);
  }

  async usage(row: any) {
    const [openInvoices, storage] = await Promise.all([
      this.invoiceModel.countDocuments({ userserviceId: row._id, status: { $in: COUNTED } }),
      this.invoiceModel.aggregate([{ $match: { userserviceId: row._id } }, { $group: { _id: null, bytes: { $sum: '$fileSize' } } }]),
    ]);
    const month = new Date().toISOString().slice(0, 7);
    const u = row.config?.payments?.usage;
    const same = u?.month === month;
    return {
      openInvoices,
      storageBytes: storage[0]?.bytes || 0,
      readsThisMonth: same ? u.reads || 0 : 0,
      emailsThisMonth: same ? u.emails || 0 : 0,
    };
  }

  private upgradeHint(row: any) {
    return row.plan?.tier === 'custom' ? 'contact us at hello@logicmate.io to raise your limit'
      : isProPlan(row.plan?.tier) ? 'contact us about the Custom plan' : 'mark paid invoices as paid, or upgrade to Pro';
  }

  async assertRoom(row: PipelineUserServiceDocument, add: { invoices: number; reads: number; bytes: number }) {
    const limits = this.limitsOf(row);
    const u = await this.usage(row);
    const hint = this.upgradeHint(row);
    if (u.openInvoices + add.invoices > limits.openInvoices) {
      throw new BadRequestException(`Your plan keeps up to ${limits.openInvoices.toLocaleString('en-US')} open invoices (you have ${u.openInvoices}). To add more, ${hint}.`);
    }
    if (add.reads && u.readsThisMonth + add.reads > limits.readsPerMonth) {
      throw new BadRequestException(`Your plan reads up to ${limits.readsPerMonth.toLocaleString('en-US')} invoice files a month (${u.readsThisMonth} used). It resets on the 1st — or ${hint}.`);
    }
    if (u.storageBytes + add.bytes > limits.storageBytes) {
      throw new BadRequestException(`Your plan includes ${Math.round(limits.storageBytes / 1024 ** 3)} GB of storage, which is full. Delete old invoice files, or ${hint}.`);
    }
  }

  // Reserves `n` of this month's reads/emails atomically (two tabs or two
  // servers can't both use the last one). Returns false if there's no room.
  async reserve(row: any, kind: 'reads' | 'emails', n: number): Promise<boolean> {
    if (n <= 0) return true;
    const limits = this.limitsOf(row);
    const limit = kind === 'reads' ? limits.readsPerMonth : limits.emailsPerMonth;
    if (n > limit) return false;
    const month = new Date().toISOString().slice(0, 7);
    const field = `config.payments.usage.${kind}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const same = await this.serviceModel.updateOne(
        { _id: row._id, 'config.payments.usage.month': month, $or: [{ [field]: { $exists: false } }, { [field]: { $lte: limit - n } }] },
        { $inc: { [field]: n } },
      );
      if (same.modifiedCount) return true;
      const fresh = await this.serviceModel.updateOne(
        { _id: row._id, 'config.payments.usage.month': { $ne: month } },
        { $set: { 'config.payments.usage': { month, reads: kind === 'reads' ? n : 0, emails: kind === 'emails' ? n : 0 } } },
      );
      if (fresh.modifiedCount) return true;
    }
    return false;
  }

  async release(row: any, kind: 'reads' | 'emails', n: number) {
    const field = `config.payments.usage.${kind}`;
    await this.serviceModel.updateOne({ _id: row._id, [field]: { $gte: n } }, { $inc: { [field]: -n } }).catch(() => undefined);
  }

  // Upload purpose hooks.
  async assertCanUpload(serviceId: string, caller: Caller, size: number) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    await this.assertRoom(row, { invoices: 1, reads: 0, bytes: size });
  }

  async ownerFolder(serviceId: string, caller: Caller): Promise<string> {
    const row = await this.service(serviceId, caller);
    return `users/${String(row.userId)}/payments/${String(row._id)}/`;
  }

  async logoFolder(serviceId: string, caller: Caller): Promise<string> {
    const row = await this.service(serviceId, caller);
    return `users/${String(row.userId)}/payments/${String(row._id)}/logo/`;
  }

  async fileInUse(key: string): Promise<boolean> {
    return !!(await this.invoiceModel.exists({ fileKey: key }));
  }

  // ── Views ───────────────────────────────────────────────────────────────

  view(inv: any, today: string, cust?: any) {
    return {
      _id: inv._id,
      direction: inv.direction,
      partyName: inv.partyName || '',
      customerId: inv.customerId || null,
      customerEmail: cust?.email || '',
      customerPhone: cust?.phone || '',
      customerOptedOut: !!cust?.optedOut,
      customerBounced: !!cust?.bounced,
      invoiceNumber: inv.invoiceNumber || '',
      currency: inv.currency || 'USD',
      amount: inv.amount || 0,
      amountPaid: inv.amountPaid || 0,
      balance: balanceOf(inv),
      issueDate: inv.issueDate || '',
      dueDate: inv.dueDate || '',
      daysLeft: inv.dueDate ? daysBetween(today, inv.dueDate) : null,
      notes: inv.notes || '',
      status: inv.status,
      state: invoiceState(inv, today),
      paidAt: inv.paidAt || '',
      paidNote: inv.paidNote || '',
      hasFile: !!inv.fileKey,
      fileName: inv.fileName || '',
      fileSize: inv.fileSize || 0,
      contentType: inv.contentType || '',
      reminderOffsets: inv.reminderOffsets || null,
      customerSchedule: inv.customerSchedule || null,
      customerPaused: !!inv.customerPaused,
      customerFinished: !!inv.customerFinished,
      customerAnswer: inv.customerAnswer || 'none',
      promisedDate: inv.promisedDate || '',
      customerMessage: inv.customerMessage || '',
      customerAnsweredAt: inv.customerAnsweredAt || null,
      lastCustomerEmailAt: inv.customerLog?.length ? inv.customerLog[inv.customerLog.length - 1].at : null,
      customerEmailsSent: inv.customerLog?.length || 0,
      extractionStatus: inv.extractionStatus,
      extractionError: inv.extractionError || '',
      ambiguous: inv.extracted?.ambiguous || [],
      readEmail: inv.extracted?.fields?.customerEmail || '',
      confidence: inv.extracted?.confidence ?? null,
      duplicateOfId: inv.duplicateOfId || null,
      source: inv.source,
      createdAt: inv.createdAt,
      updatedAt: inv.updatedAt,
    };
  }

  private async withCustomers(rows: any[], today: string) {
    const ids = [...new Set(rows.map((r) => r.customerId && String(r.customerId)).filter(Boolean))];
    const custs = ids.length ? await this.customerModel.find({ _id: { $in: ids.map((i) => new Types.ObjectId(i)) } }).lean() : [];
    const byId = new Map((custs as any[]).map((c) => [String(c._id), c]));
    return rows.map((r) => this.view(r, today, r.customerId ? byId.get(String(r.customerId)) : undefined));
  }

  async summary(serviceId: string, caller: Caller) {
    const row = await this.service(serviceId, caller);
    const today = this.today(row);
    const month = today.slice(0, 7);
    const open = await this.invoiceModel.find({ userserviceId: row._id, status: ReceivableStatus.OPEN })
      .select('direction currency amount amountPaid dueDate customerAnswer promisedDate').lean();
    const totals: Record<string, any> = {};
    const bucket = (cur: string) => (totals[cur] = totals[cur] || {
      collect: { open: 0, overdue: 0, count: 0 }, pay: { open: 0, overdue: 0, count: 0 },
      aging: { not_due: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 }, collected: 0, paid: 0,
    });
    const counts = { overdue: 0, due_soon: 0, claimed: 0, disputed: 0, promised: 0 };
    for (const inv of open as any[]) {
      const t = bucket(inv.currency || 'USD');
      const bal = balanceOf(inv);
      const side = inv.direction === 'pay' ? t.pay : t.collect;
      side.open = money(side.open + bal); side.count++;
      const st = invoiceState(inv, today);
      if (st === 'overdue' || (inv.dueDate && inv.dueDate < today)) side.overdue = money(side.overdue + bal);
      if (inv.direction !== 'pay') { const b = agingBucket(inv.dueDate, today); t.aging[b] = money(t.aging[b] + bal); }
      if (st in counts) (counts as any)[st]++;
    }
    const closedThisMonth = await this.invoiceModel.find({
      userserviceId: row._id, status: ReceivableStatus.PAID, paidAt: { $gte: `${month}-01`, $lte: `${month}-31` },
    }).select('direction currency amountPaid').lean();
    for (const inv of closedThisMonth as any[]) {
      const t = bucket(inv.currency || 'USD');
      if (inv.direction === 'pay') t.paid = money(t.paid + (inv.amountPaid || 0));
      else t.collected = money(t.collected + (inv.amountPaid || 0));
    }
    const [usage, needsReview, customers] = await Promise.all([
      this.usage(row),
      this.invoiceModel.countDocuments({ userserviceId: row._id, status: ReceivableStatus.NEEDS_REVIEW }),
      this.customerModel.countDocuments({ userserviceId: row._id }),
    ]);
    const settings = this.settingsOf(row);
    const business = this.businessOf(row);
    const pro = isProPlan(row.plan?.tier);
    const notReady = businessReady(business);
    return {
      tier: row.plan?.tier || 'basic',
      limits: this.limitsOf(row),
      customLimits: row.plan?.tier === 'custom' ? (row.config as any)?.payments?.customLimits || null : null,
      usage,
      counts: { ...counts, needsReview, customers },
      totals,
      settings,
      business,
      businessMissing: notReady,
      senderConfigured: !!this.senderAddress(),
      customerEmailsOn: pro && settings.customerEmails && !notReady && !!this.senderAddress(),
      timezoneSet: !!(row.config as any)?.payments?.timezone,
      today,
      live: this.isLive(row),
    };
  }

  async list(serviceId: string, caller: Caller, q: any) {
    const row = await this.service(serviceId, caller);
    const today = this.today(row);
    const filter: any = { userserviceId: row._id };
    if (q.direction === 'collect' || q.direction === 'pay') filter.direction = q.direction;
    if (q.customerId && Types.ObjectId.isValid(String(q.customerId))) filter.customerId = new Types.ObjectId(String(q.customerId));
    switch (q.state) {
      case 'needs_review': filter.status = ReceivableStatus.NEEDS_REVIEW; break;
      case 'open': filter.status = ReceivableStatus.OPEN; break;
      case 'overdue': Object.assign(filter, { status: ReceivableStatus.OPEN, dueDate: { $gt: '', $lt: today } }); break;
      case 'due_soon': Object.assign(filter, { status: ReceivableStatus.OPEN, dueDate: { $gte: today, $lte: addDays(today, 7) } }); break;
      case 'claimed': Object.assign(filter, { status: ReceivableStatus.OPEN, customerAnswer: CustomerAnswer.CLAIMED_PAID }); break;
      case 'disputed': Object.assign(filter, { status: ReceivableStatus.OPEN, customerAnswer: CustomerAnswer.DISPUTED }); break;
      case 'promised': Object.assign(filter, { status: ReceivableStatus.OPEN, customerAnswer: CustomerAnswer.PROMISED }); break;
      case 'paid': filter.status = ReceivableStatus.PAID; break;
      case 'written_off': filter.status = ReceivableStatus.WRITTEN_OFF; break;
      case 'all': break;
      default: filter.status = { $in: COUNTED };
    }
    const search = typeof q.search === 'string' ? q.search.trim().slice(0, 80) : '';
    if (search) {
      const rx = new RegExp(esc(search), 'i');
      filter.$or = [{ partyName: rx }, { invoiceNumber: rx }, { notes: rx }];
    }
    const page = Math.max(1, Math.floor(Number(q.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(q.limit) || 25)));
    const [rows, total] = await Promise.all([
      this.invoiceModel.aggregate([
        { $match: filter },
        { $addFields: { _sortDate: { $cond: [{ $gt: ['$dueDate', ''] }, '$dueDate', '9999-12-31'] } } },
        { $sort: { status: 1, _sortDate: 1, createdAt: -1 } },
        { $skip: (page - 1) * limit },
        { $limit: limit },
        { $project: { remindersSent: 0, customerStagesSent: 0 } },
      ]),
      this.invoiceModel.countDocuments(filter),
    ]);
    return { data: await this.withCustomers(rows, today), total, page, limit, pages: Math.ceil(total / limit), today };
  }

  async getOne(serviceId: string, id: string, caller: Caller) {
    const row = await this.service(serviceId, caller);
    const inv: any = (await this.invoice(row, id)).toObject();
    const [v] = await this.withCustomers([inv], this.today(row));
    return { ...v, customerLog: (inv.customerLog || []).slice(-20).reverse() };
  }

  // What one AI read captured (File reading tab).
  async readResult(serviceId: string, runId: string, caller: Caller) {
    const row = await this.service(serviceId, caller);
    const id = String(runId || '').slice(0, 100);
    const inv: any = id ? await this.invoiceModel.findOne({ userserviceId: row._id, extractionRunId: id }).lean() : null;
    if (!inv) return { found: false };
    const x: any = inv.extracted || {};
    return {
      found: true, itemId: String(inv._id), title: inv.invoiceNumber || inv.partyName || inv.fileName || 'Invoice',
      fileName: inv.fileName || '', status: inv.status, extractionStatus: inv.extractionStatus || null,
      extractionError: inv.extractionError || null, fields: x.fields || {},
      ambiguous: Array.isArray(x.ambiguous) ? x.ambiguous : [], confidence: typeof x.confidence === 'number' ? x.confidence : null,
      provider: x.provider || null, model: x.model || null, readAt: x.at || null,
    };
  }

  // ── Customers (the people who owe the business) ─────────────────────────

  private cleanCustomerFields(dto: any, tier?: string): Record<string, any> {
    const out: Record<string, any> = {};
    if (dto?.name !== undefined) {
      const n = String(dto.name ?? '').replace(/[\r\n\u0000-\u001f]/g, ' ').trim().slice(0, 200);
      if (!n) throw new BadRequestException('Give the customer a name');
      out.name = n; out.nameKey = nameKey(n);
    }
    for (const k of ['email', 'ccEmail'] as const) {
      if (dto?.[k] === undefined) continue;
      const e = String(dto[k] ?? '').trim().toLowerCase().slice(0, 254);
      if (e && !SIMPLE_EMAIL.test(e)) throw new BadRequestException(k === 'email' ? 'The customer email is not valid' : 'The CC email is not valid');
      out[k] = e;
    }
    if (dto?.phone !== undefined) {
      const p = String(dto.phone ?? '').replace(/[^\d+]/g, '').slice(0, 20);
      if (p && !/^\+?\d{6,18}$/.test(p)) throw new BadRequestException('The phone number is not valid (include the country code, e.g. +971…)');
      out.phone = p;
    }
    if (dto?.language !== undefined) out.language = dto.language === 'ar' ? 'ar' : 'en';
    if (dto?.notes !== undefined) out.notes = String(dto.notes ?? '').slice(0, 1000);
    if (dto?.schedule !== undefined) {
      if (dto.schedule === null) out.schedule = undefined;
      else {
        if (!isProPlan(tier)) throw new BadRequestException('A reminder schedule per customer is part of the Pro plan');
        out.schedule = cleanSchedule(dto.schedule);
      }
    }
    return out;
  }

  // Finds the customer by name (case and punctuation ignored) or creates
  // them; a new email fills an empty one, never overwrites.
  async ensureCustomer(row: any, name: string, extra: { email?: string; language?: string } = {}) {
    const key = nameKey(name);
    if (!key) return null;
    const lang = extra.language || this.settingsOf(row).defaultLanguage;
    const doc = await this.customerModel.findOneAndUpdate(
      { userserviceId: row._id, nameKey: key },
      { $setOnInsert: { userId: row.userId, userserviceId: row._id, name: name.slice(0, 200), nameKey: key, language: lang } },
      { upsert: true, new: true },
    );
    const email = (extra.email || '').toLowerCase();
    if (email && SIMPLE_EMAIL.test(email) && !doc.email) {
      await this.customerModel.updateOne({ _id: doc._id, email: '' }, { $set: { email } });
      doc.email = email;
    }
    return doc;
  }

  async listCustomers(serviceId: string, caller: Caller, q: any) {
    const row = await this.service(serviceId, caller);
    const filter: any = { userserviceId: row._id };
    const search = typeof q?.search === 'string' ? q.search.trim().slice(0, 80) : '';
    if (search) { const rx = new RegExp(esc(search), 'i'); filter.$or = [{ name: rx }, { email: rx }]; }
    const page = Math.max(1, Math.floor(Number(q?.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(q?.limit) || 25)));
    const [rows, total] = await Promise.all([
      this.customerModel.find(filter).sort({ name: 1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.customerModel.countDocuments(filter),
    ]);
    const ids = rows.map((r: any) => r._id);
    const today = this.today(row);
    const agg = ids.length ? await this.invoiceModel.aggregate([
      { $match: { customerId: { $in: ids }, status: ReceivableStatus.OPEN } },
      { $group: { _id: { c: '$customerId', cur: '$currency' }, open: { $sum: { $subtract: ['$amount', '$amountPaid'] } }, n: { $sum: 1 },
        overdue: { $sum: { $cond: [{ $and: [{ $gt: ['$dueDate', ''] }, { $lt: ['$dueDate', today] }] }, 1, 0] } } } },
    ]) : [];
    const per = new Map<string, any>();
    for (const a of agg) {
      const k = String(a._id.c);
      const v = per.get(k) || { openInvoices: 0, overdueInvoices: 0, owed: {} as Record<string, number> };
      v.openInvoices += a.n; v.overdueInvoices += a.overdue; v.owed[a._id.cur || 'USD'] = money(a.open);
      per.set(k, v);
    }
    return {
      data: rows.map((c: any) => ({
        _id: c._id, name: c.name, email: c.email || '', ccEmail: c.ccEmail || '', phone: c.phone || '', language: c.language,
        notes: c.notes || '', schedule: c.schedule || null, optedOut: !!c.optedOut, bounced: !!c.bounced, bounceReason: c.bounceReason || '',
        lastEmailAt: c.lastEmailAt || null, ...(per.get(String(c._id)) || { openInvoices: 0, overdueInvoices: 0, owed: {} }),
      })),
      total, page, limit, pages: Math.ceil(total / limit),
    };
  }

  async createCustomer(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    const f = this.cleanCustomerFields(body, row.plan?.tier);
    if (!f.name) throw new BadRequestException('Give the customer a name');
    if (await this.customerModel.exists({ userserviceId: row._id, nameKey: f.nameKey })) {
      throw new BadRequestException('A customer with this name already exists');
    }
    if (await this.customerModel.countDocuments({ userserviceId: row._id }) >= this.limitsOf(row).openInvoices * 2) {
      throw new BadRequestException('Your plan\'s customer list is full');
    }
    const c = await this.customerModel.create({ ...f, language: f.language || this.settingsOf(row).defaultLanguage, userId: row.userId, userserviceId: row._id });
    await this.invoiceModel.updateMany(
      { userserviceId: row._id, direction: 'collect', customerId: { $exists: false }, partyName: new RegExp(`^${esc(c.name)}$`, 'i') },
      { $set: { customerId: c._id } },
    );
    await this.logAdmin(caller, row, ActivityAction.CREATE, `Admin added customer "${c.name}"`, String(c._id));
    return c;
  }

  async updateCustomer(serviceId: string, id: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    const c = await this.customer(row, id);
    const f = this.cleanCustomerFields(body, row.plan?.tier);
    if (f.nameKey && f.nameKey !== c.nameKey && await this.customerModel.exists({ userserviceId: row._id, nameKey: f.nameKey })) {
      throw new BadRequestException('A customer with this name already exists');
    }
    const emailChanged = f.email !== undefined && f.email !== c.email;
    c.set(f);
    if ('schedule' in f && f.schedule === undefined) c.set('schedule', undefined);
    // A corrected address can be emailed again; an unsubscribe stays unless
    // the owner explicitly re-enables it (they confirm the customer agreed).
    if (emailChanged) { c.bounced = false; c.bounceReason = undefined; }
    if (body?.resubscribe === true) { c.optedOut = false; c.optedOutAt = undefined; }
    await c.save();
    if (f.name) await this.invoiceModel.updateMany({ customerId: c._id }, { $set: { partyName: c.name } });
    await this.logAdmin(caller, row, ActivityAction.UPDATE, `Admin edited customer "${c.name}"`, id);
    return c;
  }

  async deleteCustomer(serviceId: string, id: string, caller: Caller) {
    const row = await this.service(serviceId, caller);
    const c = await this.customer(row, id);
    await this.invoiceModel.updateMany({ customerId: c._id }, { $unset: { customerId: 1 } });
    await this.customerModel.deleteOne({ _id: c._id });
    await this.logAdmin(caller, row, ActivityAction.DELETE, `Admin deleted customer "${c.name}"`, id);
    return { ok: true };
  }

  // ── Adding invoices ─────────────────────────────────────────────────────

  private defaultDirection(body: any) {
    return body?.direction === 'pay' ? 'pay' : 'collect';
  }

  // A file the browser already uploaded (purpose invoice-document).
  async addFromUpload(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    const file = await this.uploads.verifyUploaded(caller, INVOICE_UPLOAD_PURPOSE, { serviceId }, String(body?.key || ''));
    if (await this.fileInUse(file.key)) throw new BadRequestException('This file is already added');
    await this.assertRoom(row, { invoices: 1, reads: 0, bytes: file.size });
    const fileName = String(body?.name || 'invoice').replace(/[\u0000-\u001f<>"]/g, '').slice(0, 160);
    const inv = await this.invoiceModel.create({
      userId: row.userId, userserviceId: row._id, direction: this.defaultDirection(body),
      currency: this.settingsOf(row).defaultCurrency,
      fileKey: file.key, fileName, fileSize: file.size, contentType: file.contentType,
      status: ReceivableStatus.NEEDS_REVIEW, source: body?.source === 'drive' ? 'drive' : 'upload',
    });
    await this.logAdmin(caller, row, ActivityAction.CREATE, `Admin added invoice file "${fileName}"`, String(inv._id));
    await this.warnIfNearLimit(row);
    await this.startRead(row, inv);
    return this.view(await this.invoiceModel.findById(inv._id).lean(), this.today(row));
  }

  // Typed in by hand: the owner's own entry counts as confirmed.
  async addManual(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    const f = cleanInvoiceFields({ direction: this.defaultDirection(body), currency: this.settingsOf(row).defaultCurrency, ...body });
    const missing = missingForConfirm(f);
    if (missing) throw new BadRequestException(missing);
    this.applyProFields(row, f, body);
    await this.assertRoom(row, { invoices: 1, reads: 0, bytes: 0 });
    if (f.direction === 'collect') {
      const c = await this.ensureCustomer(row, f.partyName, { email: body?.customerEmail });
      if (c) f.customerId = c._id;
    }
    const inv = await this.invoiceModel.create({ ...f, userId: row.userId, userserviceId: row._id, status: ReceivableStatus.OPEN, source: 'manual' });
    await this.flagDuplicate(row, inv);
    await this.reopenToday(row);
    await this.logAdmin(caller, row, ActivityAction.CREATE, `Admin added invoice ${inv.invoiceNumber || ''} for "${inv.partyName}"`, String(inv._id));
    await this.warnIfNearLimit(row);
    return this.getOne(serviceId, String(inv._id), caller);
  }

  // Spreadsheet rows (the browser reads the sheet and its date format).
  // All-or-nothing: if any row is wrong nothing is imported, every problem listed.
  async importRows(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    const input = Array.isArray(body?.rows) ? body.rows : null;
    if (!input || !input.length) throw new BadRequestException('No rows to import');
    if (input.length > MAX_IMPORT_ROWS) throw new BadRequestException(`Import up to ${MAX_IMPORT_ROWS} rows at a time`);
    const errors: { row: number; message: string }[] = [];
    const docs: any[] = [];
    const currency = this.settingsOf(row).defaultCurrency;
    input.forEach((r: any, i: number) => {
      try {
        const f = cleanInvoiceFields({ direction: 'collect', currency, ...r });
        const missing = missingForConfirm(f);
        if (missing) throw new BadRequestException(missing.replace(/^Add/, 'Missing:'));
        if (r?.customerEmail) {
          const e = String(r.customerEmail).trim().toLowerCase();
          if (!SIMPLE_EMAIL.test(e)) throw new BadRequestException('The customer email is not valid');
          f._email = e;
        }
        docs.push(f);
      } catch (e: any) {
        errors.push({ row: i + 1, message: e?.response?.message || e?.message || 'Invalid row' });
      }
    });
    if (errors.length) throw new BadRequestException({ message: `${errors.length} row(s) need fixing — nothing was imported.`, errors: errors.slice(0, 50) });
    await this.assertRoom(row, { invoices: docs.length, reads: 0, bytes: 0 });
    const out: any[] = [];
    for (const f of docs) {
      const email = f._email; delete f._email;
      if (f.direction === 'collect') {
        const c = await this.ensureCustomer(row, f.partyName, { email });
        if (c) f.customerId = c._id;
      }
      out.push({ ...f, userId: row.userId, userserviceId: row._id, status: ReceivableStatus.OPEN, source: 'spreadsheet' });
    }
    await this.invoiceModel.insertMany(out, { ordered: true });
    await this.reopenToday(row);
    await this.logAdmin(caller, row, ActivityAction.CREATE, `Admin imported ${out.length} invoices`);
    await this.warnIfNearLimit(row);
    return { imported: out.length };
  }

  // Pro-only per-invoice settings are refused on Basic, never silently dropped.
  private applyProFields(row: any, f: Record<string, any>, body: any) {
    const pro = isProPlan(row.plan?.tier);
    if (body?.reminderOffsets !== undefined) {
      if (body.reminderOffsets === null) f.reminderOffsets = undefined;
      else {
        if (!pro) throw new BadRequestException('Reminder days per invoice are part of the Pro plan');
        f.reminderOffsets = cleanOffsets(body.reminderOffsets);
      }
    }
    if (body?.customerSchedule !== undefined) {
      if (body.customerSchedule === null) f.customerSchedule = undefined;
      else {
        if (!pro) throw new BadRequestException('Reminders to your customers are part of the Pro plan');
        f.customerSchedule = cleanSchedule(body.customerSchedule);
      }
    }
  }

  private async flagDuplicate(row: any, inv: ReceivableDocument) {
    if (!inv.invoiceNumber) return;
    const other = await this.invoiceModel.findOne({
      userserviceId: row._id, _id: { $ne: inv._id }, direction: inv.direction,
      invoiceNumber: new RegExp(`^${esc(inv.invoiceNumber)}$`, 'i'),
      ...(inv.partyName ? { partyName: new RegExp(`^${esc(inv.partyName)}$`, 'i') } : {}),
    }).select('_id').lean();
    await this.invoiceModel.updateOne({ _id: inv._id }, other ? { $set: { duplicateOfId: other._id } } : { $unset: { duplicateOfId: 1 } });
  }

  // ── Editing ─────────────────────────────────────────────────────────────

  async update(serviceId: string, id: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    const inv = await this.invoice(row, id);
    if (![ReceivableStatus.NEEDS_REVIEW, ReceivableStatus.OPEN].includes(inv.status)) {
      throw new BadRequestException('Reopen this invoice before changing it');
    }
    const f = cleanInvoiceFields(body);
    this.applyProFields(row, f, body);
    if (f.amount !== undefined && f.amount < (inv.amountPaid || 0)) throw new BadRequestException('The amount can\'t be less than what was already paid');
    const dueChanged = 'dueDate' in f && f.dueDate !== inv.dueDate;
    inv.set(f);
    for (const k of ['reminderOffsets', 'customerSchedule'] as const) if (k in f && f[k] === undefined) inv.set(k, undefined);
    if (dueChanged) { inv.remindersSent = []; inv.lastOverdueReminderAt = undefined; inv.customerStagesSent = []; inv.customerFinished = false; }
    if (body?.confirm === true && inv.status === ReceivableStatus.NEEDS_REVIEW) {
      const missing = missingForConfirm(inv);
      if (missing) throw new BadRequestException(missing);
      await this.assertRoom(row, { invoices: 0, reads: 0, bytes: 0 });
      inv.status = ReceivableStatus.OPEN;
    }
    // Collect: keep the customer link in step with the name; a new email
    // typed on the invoice is saved on the customer.
    if (inv.direction === 'collect' && inv.partyName && (f.partyName !== undefined || body?.customerEmail !== undefined || !inv.customerId)) {
      const email = typeof body?.customerEmail === 'string' ? body.customerEmail.trim().toLowerCase() : '';
      if (email && !SIMPLE_EMAIL.test(email)) throw new BadRequestException('The customer email is not valid');
      const c = await this.ensureCustomer(row, inv.partyName, { email });
      if (c) {
        inv.customerId = c._id as Types.ObjectId;
        if (email && c.email !== email) {
          await this.customerModel.updateOne({ _id: c._id }, { $set: { email, bounced: false }, $unset: { bounceReason: 1 } });
        }
      }
    } else if (inv.direction === 'pay' && inv.customerId) {
      inv.set('customerId', undefined);
    }
    await inv.save();
    if ('invoiceNumber' in f || 'partyName' in f) await this.flagDuplicate(row, inv);
    await this.reopenToday(row);
    await this.logAdmin(caller, row, ActivityAction.UPDATE, `Admin edited invoice ${inv.invoiceNumber || inv.partyName}`, id);
    return this.getOne(serviceId, id, caller);
  }

  async confirm(serviceId: string, id: string, caller: Caller) {
    return this.update(serviceId, id, caller, { confirm: true });
  }

  // Paid in full (default) or a part payment; a claim from the customer is
  // settled by this too.
  async markPaid(serviceId: string, id: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    const inv = await this.invoice(row, id);
    if (inv.status !== ReceivableStatus.OPEN) throw new BadRequestException('Only open invoices can be marked paid');
    const balance = balanceOf(inv);
    const amount = body?.amount === undefined || body?.amount === '' ? balance : cleanAmount(body.amount, 'Amount paid');
    if (amount <= 0) throw new BadRequestException('Enter the amount paid');
    if (amount > balance + 0.009) throw new BadRequestException(`That's more than the balance (${balance.toFixed(2)} ${inv.currency})`);
    const date = body?.date ? cleanInvoiceFields({ dueDate: body.date }).dueDate : this.today(row);
    if (!date) throw new BadRequestException('Enter the payment date');
    inv.amountPaid = money((inv.amountPaid || 0) + amount);
    inv.paidAt = date;
    if (body?.note !== undefined) inv.paidNote = String(body.note || '').slice(0, 300);
    if (balanceOf(inv) <= 0.009) {
      inv.status = ReceivableStatus.PAID;
      inv.closedAt = new Date();
      inv.customerAnswer = CustomerAnswer.NONE;
    }
    await inv.save();
    await this.logAdmin(caller, row, ActivityAction.UPDATE, `Admin recorded a payment of ${amount} ${inv.currency} on ${inv.invoiceNumber || inv.partyName}`, id);
    return this.getOne(serviceId, id, caller);
  }

  // Several invoices paid in full at once (list selection, bank matching).
  async markPaidMany(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    const ids = Array.isArray(body?.ids) ? body.ids.filter((x: any) => Types.ObjectId.isValid(String(x))).slice(0, 500) : [];
    if (!ids.length) throw new BadRequestException('Choose the invoices that were paid');
    const date = body?.date ? cleanInvoiceFields({ dueDate: body.date }).dueDate : this.today(row);
    const invs = await this.invoiceModel.find({ _id: { $in: ids.map((i: string) => new Types.ObjectId(i)) }, userserviceId: row._id, status: ReceivableStatus.OPEN });
    for (const inv of invs) {
      inv.amountPaid = inv.amount; inv.paidAt = date; inv.status = ReceivableStatus.PAID; inv.closedAt = new Date();
      inv.customerAnswer = CustomerAnswer.NONE;
      if (body?.note) inv.paidNote = String(body.note).slice(0, 300);
      await inv.save();
    }
    await this.logAdmin(caller, row, ActivityAction.UPDATE, `Admin marked ${invs.length} invoices paid`);
    return { updated: invs.length };
  }

  async writeOff(serviceId: string, id: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    const inv = await this.invoice(row, id);
    if (inv.status !== ReceivableStatus.OPEN) throw new BadRequestException('Only open invoices can be written off');
    inv.status = ReceivableStatus.WRITTEN_OFF; inv.closedAt = new Date();
    if (body?.note) inv.paidNote = String(body.note).slice(0, 300);
    await inv.save();
    await this.logAdmin(caller, row, ActivityAction.UPDATE, `Admin wrote off ${inv.invoiceNumber || inv.partyName}`, id);
    return this.getOne(serviceId, id, caller);
  }

  // Paid or written off by mistake: back to open (payments recorded so far are cleared).
  async reopen(serviceId: string, id: string, caller: Caller) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    const inv = await this.invoice(row, id);
    if (![ReceivableStatus.PAID, ReceivableStatus.WRITTEN_OFF].includes(inv.status)) throw new BadRequestException('This invoice is already open');
    await this.assertRoom(row, { invoices: 1, reads: 0, bytes: 0 });
    inv.status = ReceivableStatus.OPEN; inv.amountPaid = 0;
    inv.set('paidAt', undefined); inv.set('closedAt', undefined);
    await inv.save();
    await this.reopenToday(row);
    await this.logAdmin(caller, row, ActivityAction.UPDATE, `Admin reopened ${inv.invoiceNumber || inv.partyName}`, id);
    return this.getOne(serviceId, id, caller);
  }

  // The customer's answer: accept their "I've paid" (= paid in full) or
  // clear any answer so reminders carry on.
  async resolveAnswer(serviceId: string, id: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    const inv = await this.invoice(row, id);
    if (body?.accept === true && inv.customerAnswer === CustomerAnswer.CLAIMED_PAID) {
      return this.markPaid(serviceId, id, caller, { note: inv.customerMessage ? `Customer: ${inv.customerMessage}` : 'Confirmed customer payment' });
    }
    this.assertLive(row);
    inv.customerAnswer = CustomerAnswer.NONE;
    inv.set('promisedDate', undefined);
    await inv.save();
    await this.logAdmin(caller, row, ActivityAction.UPDATE, `Admin cleared the customer's answer on ${inv.invoiceNumber || inv.partyName}`, id);
    return this.getOne(serviceId, id, caller);
  }

  async setCustomerPaused(serviceId: string, id: string, caller: Caller, paused: boolean) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    const inv = await this.invoice(row, id);
    inv.customerPaused = paused;
    await inv.save();
    return this.getOne(serviceId, id, caller);
  }

  async remove(serviceId: string, id: string, caller: Caller) {
    const row = await this.service(serviceId, caller);
    const inv = await this.invoice(row, id);
    if (inv.fileKey) await this.storage.deleteKeys('private', [inv.fileKey]);
    await this.invoiceModel.deleteOne({ _id: inv._id });
    await this.invoiceModel.updateMany({ duplicateOfId: inv._id }, { $unset: { duplicateOfId: 1 } });
    await this.logAdmin(caller, row, ActivityAction.DELETE, `Admin deleted invoice ${inv.invoiceNumber || inv.partyName}`, id);
    return { ok: true };
  }

  async fileUrl(serviceId: string, id: string, caller: Caller) {
    const row = await this.service(serviceId, caller);
    const inv = await this.invoice(row, id);
    if (!inv.fileKey) throw new NotFoundException('This invoice has no file');
    await this.logAdmin(caller, row, ActivityAction.UPDATE, `Admin opened the file of ${inv.invoiceNumber || inv.partyName}`, id);
    return { url: await this.storage.presignDownload(inv.fileKey, inv.fileName) };
  }

  async exportCsv(serviceId: string, caller: Caller): Promise<{ filename: string; csv: string }> {
    const row = await this.service(serviceId, caller);
    const today = this.today(row);
    const invs = await this.invoiceModel.find({ userserviceId: row._id }).sort({ dueDate: 1 }).limit(100000).lean();
    const views = await this.withCustomers(invs, today);
    const rows: unknown[][] = [[
      'Type', 'Customer / supplier', 'Customer email', 'Invoice number', 'Currency', 'Amount', 'Paid', 'Balance',
      'Issue date', 'Due date', 'Status', 'Days late', 'Paid on', 'Payment note', 'Customer answer', 'Promised date', 'File', 'Notes', 'Added',
    ]];
    views.forEach((v: any, i: number) => rows.push([
      v.direction === 'pay' ? 'To pay' : 'To collect', v.partyName, v.customerEmail, v.invoiceNumber, v.currency,
      v.amount.toFixed(2), v.amountPaid.toFixed(2), v.balance.toFixed(2), v.issueDate, v.dueDate, v.state,
      v.daysLeft !== null && v.daysLeft < 0 && v.status === 'open' ? -v.daysLeft : '', v.paidAt, v.paidNote,
      v.customerAnswer === 'none' ? '' : v.customerAnswer, v.promisedDate, v.fileName, v.notes,
      new Date((invs[i] as any).createdAt).toISOString().slice(0, 10),
    ]));
    return { filename: `invoices-${today}.csv`, csv: toCsv(rows) };
  }

  // ── Settings, business details, wording ─────────────────────────────────

  async updateSettings(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    const patch = cleanPaymentSettingsPatch(body, row.plan?.tier);
    if (patch.customerEmails) {
      const missing = businessReady(this.businessOf(row));
      if (missing) throw new BadRequestException(`${missing} on the Business details card first`);
      if (!this.senderAddress()) throw new BadRequestException('Customer emails are not switched on yet on this server');
    }
    const $set: Record<string, any> = {};
    for (const [k, v] of Object.entries(patch)) $set[`config.payments.${k}`] = v;
    if (Object.keys($set).length) {
      await this.serviceModel.updateOne({ _id: row._id }, { $set });
      await this.reopenToday(row);
    }
    await this.logAdmin(caller, row, ActivityAction.UPDATE, 'Admin changed the payment reminder settings');
    return this.settingsOf(await this.serviceModel.findById(row._id).lean());
  }

  async updateBusiness(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    const patch = cleanBusinessPatch(body);
    const $set: Record<string, any> = {};
    for (const [k, v] of Object.entries(patch)) $set[`config.payments.business.${k}`] = v;
    if (Object.keys($set).length) await this.serviceModel.updateOne({ _id: row._id }, { $set });
    // Emails to customers turn off if the details they need were removed.
    const fresh = await this.serviceModel.findById(row._id).lean();
    if (businessReady(this.businessOf(fresh)) && (fresh as any)?.config?.payments?.customerEmails) {
      await this.serviceModel.updateOne({ _id: row._id }, { $set: { 'config.payments.customerEmails': false } });
    }
    await this.logAdmin(caller, row, ActivityAction.UPDATE, 'Admin changed the business details');
    return this.businessOf(await this.serviceModel.findById(row._id).lean());
  }

  // Logo shown in customer emails and on the payment page (public bucket).
  async setLogo(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    const old = (row.config as any)?.payments?.business?.logoKey;
    if (body?.remove === true) {
      await this.serviceModel.updateOne({ _id: row._id }, { $unset: { 'config.payments.business.logoKey': 1, 'config.payments.business.logoUrl': 1 } });
    } else {
      const file = await this.uploads.verifyUploaded(caller, LOGO_UPLOAD_PURPOSE, { serviceId }, String(body?.key || ''));
      await this.serviceModel.updateOne({ _id: row._id }, { $set: { 'config.payments.business.logoKey': file.key, 'config.payments.business.logoUrl': file.url } });
    }
    if (old && old !== body?.key) await this.storage.deleteKeys('public', [old]).catch(() => undefined);
    return this.businessOf(await this.serviceModel.findById(row._id).lean());
  }

  async wording(serviceId: string, caller: Caller) {
    const row = await this.service(serviceId, caller);
    return readWording((row.config as any)?.payments?.wording);
  }

  async updateWording(serviceId: string, caller: Caller, body: any) {
    const row = await this.service(serviceId, caller);
    if (!isProPlan(row.plan?.tier)) throw new BadRequestException('Editing the email wording is part of the Pro plan');
    if (body?.reset === true) {
      await this.serviceModel.updateOne({ _id: row._id }, { $unset: { 'config.payments.wording': 1 } });
    } else {
      const patch = cleanWordingPatch(body);
      const $set: Record<string, any> = {};
      for (const [lang, tones] of Object.entries(patch)) for (const [tone, w] of Object.entries(tones)) $set[`config.payments.wording.${lang}.${tone}`] = w;
      if (Object.keys($set).length) await this.serviceModel.updateOne({ _id: row._id }, { $set });
    }
    await this.logAdmin(caller, row, ActivityAction.UPDATE, 'Admin changed the reminder email wording');
    return this.wording(serviceId, caller);
  }

  // ── Limits warnings / admin limits ──────────────────────────────────────

  async warnIfNearLimit(row: any) {
    try {
      const month = new Date().toISOString().slice(0, 7);
      const fresh: any = await this.serviceModel.findById(row._id).lean();
      if (!fresh) return;
      const limits = this.limitsOf(fresh);
      for (const w of paymentLimitWarnings(limits, await this.usage(fresh), month)) {
        const claimed = await this.serviceModel.updateOne(
          { _id: row._id, 'config.payments.limitWarnings': { $ne: w.key } },
          { $push: { 'config.payments.limitWarnings': { $each: [w.key], $slice: -20 } } },
        );
        if (!claimed.modifiedCount) continue;
        const owner: any = await this.userModel.findById(fresh.userId).select('name email').lean();
        const tier = fresh.plan?.tier || 'basic';
        const label = { invoices: 'open invoices', reads: 'invoice files read this month', emails: 'customer reminder emails this month', storage: 'file storage' }[w.kind];
        const fmt = (n: number) => (w.kind === 'storage' ? `${(n / 1024 ** 3).toFixed(1)} GB` : n.toLocaleString('en-US'));
        const next = tier === 'custom' ? 'Reply to this email and we\'ll agree a higher limit with you.'
          : tier === 'pro' ? 'To go higher, ask us about the Custom plan.' : 'To go higher, move to the Pro plan on the Billing tab.';
        const data = {
          trackerName: fresh.name || 'Invoice & Payment Reminders', label, used: fmt(w.used), max: fmt(w.max),
          percent: Math.min(100, Math.floor((w.used / w.max) * 100)), next, monthly: w.kind === 'reads' || w.kind === 'emails',
          link: `${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/modules/${String(row._id)}`,
        };
        if (owner?.email) await this.email.sendTrackerLimitWarning({ name: owner.name || '', email: owner.email }, data);
        await this.notifications.create({
          userId: String(fresh.userId), type: NotificationType.SYSTEM_ALERT, priority: NotificationPriority.HIGH,
          title: `${data.percent}% of your ${label} limit used`, message: `"${data.trackerName}": ${data.used} of ${data.max}. ${next}`,
          actionUrl: `/dashboard/modules/${String(row._id)}`, metadata: { kind: 'payments_limit', limit: w.kind },
        }).catch(() => undefined);
        if (tier === 'custom') {
          await this.email.sendAdminAlert(`Custom payment reminders at ${data.percent}% of a limit`,
            `${owner?.name || 'A customer'} (${owner?.email || String(fresh.userId)}) — "${data.trackerName}": ${data.used} of ${data.max} ${label}.`).catch(() => undefined);
        }
      }
    } catch (err: any) {
      this.logger.warn(`Limit warning failed: ${err?.message || err}`);
      Sentry.captureException(err, { tags: { tenantUserId: String(row.userId), userserviceId: String(row._id) } });
    }
  }

  async setCustomLimits(serviceId: string, caller: Caller, body: any) {
    if (!caller.isAdmin) throw new ForbiddenException('Only an admin can change plan limits');
    const row = await this.service(serviceId, caller);
    if (row.plan?.tier !== 'custom') throw new BadRequestException('Set this service\'s plan to Custom first (pricing editor above)');
    let description: string;
    if (body?.reset === true) {
      await this.serviceModel.updateOne({ _id: row._id }, { $unset: { 'config.payments.customLimits': 1 } });
      description = 'Admin reset payment reminders to the standard Custom limits';
    } else {
      const l = cleanPaymentCustomLimits(body);
      await this.serviceModel.updateOne({ _id: row._id }, { $set: { 'config.payments.customLimits': l } });
      description = `Admin set Custom limits: ${l.openInvoices} open invoices, ${l.readsPerMonth} reads and ${l.emailsPerMonth} customer emails a month, ${l.storageGB} GB`;
    }
    await this.activity.record({
      userId: String(row.userId), actorId: caller.userId, actorRole: ActorRole.ADMIN,
      action: ActivityAction.UPDATE, entityType: 'userservice', entityId: String(row._id), description,
    }).catch(() => undefined);
    return this.summary(serviceId, caller);
  }

  // ── AI reading (Python job 'invoice_read', the owner's own keys) ────────

  // Same as the tracker: the key picked on the Overview tab first, then the
  // owner's other keys as fallbacks. Never fails the upload — without a key
  // (or when the month's reads are used up) the invoice waits for the
  // details by hand.
  async startRead(row: any, inv: ReceivableDocument) {
    const ownerId = String(row.userId);
    const chosen = AI_PROVIDERS.includes(row.config?.aiProvider) ? row.config.aiProvider : null;
    const order = chosen ? [chosen, ...AI_PROVIDERS.filter((p) => p !== chosen)] : [...AI_PROVIDERS];
    const keys: Record<string, string> = {};
    for (const p of order) {
      try { keys[p] = await this.apiKeys.getDecryptedKey(ownerId, p); } catch { /* not on file */ }
    }
    const providers = order.filter((p) => keys[p]);
    const set = (s: Record<string, any>) => this.invoiceModel.updateOne({ _id: inv._id }, { $set: s });
    if (!providers.length) {
      await set({ extractionStatus: 'no_key', extractionError: 'Add an OpenAI, Claude or Gemini key under API Keys to read invoices automatically — or enter the details by hand.' });
      return;
    }
    const secret = this.config.get<string>('PIPELINE_SECRET');
    const pythonUrl = this.config.get<string>('PYTHON_SERVICE_URL');
    if (!secret || !pythonUrl) {
      await set({ extractionStatus: 'failed', extractionError: 'Reading invoices is not switched on yet — enter the details by hand.' });
      return;
    }
    if (!(await this.reserve(row, 'reads', 1))) {
      await set({ extractionStatus: 'failed', extractionError: `This month's ${this.limitsOf(row).readsPerMonth.toLocaleString('en-US')} invoice reads are used up — enter the details by hand, or ${this.upgradeHint(row)}.` });
      return;
    }
    const runId = `${INVOICE_READ_RUN_PREFIX}${ownerId.slice(-8)}_${Date.now()}_${randomBytes(3).toString('hex')}`;
    await this.runs.create({ userId: ownerId, agentId: String(row._id), moduleType: INVOICE_READ_JOB_TYPE, runId });
    await this.runs.setTitle(runId, `Read "${(inv.fileName || 'invoice').slice(0, 80)}"`);
    await this.invoiceModel.updateOne({ _id: inv._id }, { $set: { extractionStatus: 'pending', extractionRunId: runId }, $unset: { extractionError: 1 } });
    try {
      await axios.post(`${pythonUrl.replace(/\/+$/, '')}/jobs/run`, {
        job_type: INVOICE_READ_JOB_TYPE, run_id: runId, user_id: ownerId, userservice_id: String(row._id),
        settings: { file_name: inv.fileName, content_type: inv.contentType, provider: providers[0], providers, today: this.today(row), business_name: this.businessOf(row).businessName },
        keys,
      }, { headers: { 'Content-Type': 'application/json', 'x-pipeline-secret': secret }, timeout: 15000 });
    } catch (err: any) {
      const reason = err?.response?.data?.detail || err?.message || 'unreachable';
      this.logger.warn(`invoice read ${runId} not started: ${reason}`);
      Sentry.captureException(err, { tags: { area: 'payment_reminders', tenantUserId: ownerId } });
      await this.runs.fail(runId, `Couldn't start reading: ${String(reason).slice(0, 200)}`);
      await this.release(row, 'reads', 1);
      await set({ extractionStatus: 'failed', extractionError: 'Reading could not start — try again or enter the details by hand.' });
    }
  }

  async reread(serviceId: string, id: string, caller: Caller) {
    const row = await this.service(serviceId, caller);
    this.assertLive(row);
    const inv = await this.invoice(row, id);
    if (!inv.fileKey) throw new BadRequestException('This invoice has no file to read');
    if (inv.extractionStatus === 'pending') throw new BadRequestException('It is already being read');
    await this.startRead(row, inv);
    return this.getOne(serviceId, id, caller);
  }

  async fileForRun(runId: string) {
    const inv = await this.invoiceModel.findOne({ extractionRunId: String(runId), extractionStatus: 'pending' }).lean();
    if (!inv?.fileKey) throw new NotFoundException('No file for this run');
    return { url: await this.storage.presignDownload(inv.fileKey), file_name: inv.fileName, content_type: inv.contentType };
  }

  // The Python job finished: fill in what it read (only empty fields). The
  // owner still checks and confirms — nothing is reminded on AI output alone.
  async applyExtraction(runId: string, result: any) {
    const inv = await this.invoiceModel.findOne({ extractionRunId: String(runId) });
    if (!inv) return;
    const r = result && typeof result === 'object' ? result : {};
    const raw: Record<string, any> = r.fields && typeof r.fields === 'object' ? r.fields : {};
    const ambiguous: string[] = Array.isArray(r.ambiguous) ? r.ambiguous.filter((x: unknown) => typeof x === 'string').slice(0, 10) : [];
    const read: Record<string, any> = {};
    for (const k of ['direction', 'partyName', 'invoiceNumber', 'currency', 'amount', 'issueDate', 'dueDate']) {
      if (raw[k] === undefined || raw[k] === null || raw[k] === '') continue;
      try { Object.assign(read, cleanInvoiceFields({ [k]: raw[k] })); } catch { if (!ambiguous.includes(k)) ambiguous.push(k); }
    }
    let readEmail = '';
    if (typeof raw.customerEmail === 'string' && SIMPLE_EMAIL.test(raw.customerEmail.trim())) readEmail = raw.customerEmail.trim().toLowerCase().slice(0, 254);
    const $set: Record<string, any> = {};
    const defaultCurrency = this.settingsOf(await this.serviceModel.findById(inv.userserviceId).select('config.payments').lean()).defaultCurrency;
    for (const [k, v] of Object.entries(read)) {
      const cur = (inv as any)[k];
      // To collect / To pay is the owner's choice at upload (kept as a hint
      // only). The currency was a default; the file's own one wins until
      // the owner has typed anything.
      if (k === 'direction') continue;
      const untouched = !inv.partyName && !inv.invoiceNumber;
      const empty = cur === undefined || cur === null || cur === '' || (k === 'amount' && !cur)
        || (k === 'currency' && cur === defaultCurrency && untouched);
      if (empty && v !== '') $set[k] = v;
    }
    const confidence = typeof r.confidence === 'number' && r.confidence >= 0 && r.confidence <= 1 ? r.confidence : null;
    $set.extracted = {
      fields: { ...read, ...(readEmail ? { customerEmail: readEmail } : {}) }, ambiguous, confidence,
      provider: String(r.provider || '').slice(0, 20), model: String(r.model || '').slice(0, 60), at: new Date(),
    };
    $set.extractionStatus = 'done';
    await this.invoiceModel.updateOne({ _id: inv._id }, { $set, $unset: { extractionError: 1 } });
    const fresh = await this.invoiceModel.findById(inv._id);
    const row = await this.serviceModel.findById(inv.userserviceId);
    if (!fresh || !row) return;
    // A known customer is linked straight away (their saved email shows in
    // the review dialog); a new one is created when the invoice is confirmed.
    if (fresh.direction === 'collect' && fresh.partyName && !fresh.customerId) {
      const known = await this.customerModel.findOne({ userserviceId: row._id, nameKey: nameKey(fresh.partyName) }).select('_id').lean();
      if (known) await this.invoiceModel.updateOne({ _id: fresh._id }, { $set: { customerId: known._id } });
    }
    await this.flagDuplicate(row, fresh);
  }

  async failExtraction(runId: string, message?: string) {
    await this.invoiceModel.updateOne(
      { extractionRunId: String(runId) },
      { $set: { extractionStatus: 'failed', extractionError: String(message || "Couldn't read this file").slice(0, 300) } },
    );
  }

  // ── Customer payment page (public, private link) ────────────────────────

  async payToken(customerId: Types.ObjectId | string): Promise<string> {
    const c = await this.customerModel.findById(customerId).select('payToken').lean();
    if (c?.payToken) return c.payToken;
    const token = randomBytes(24).toString('base64url');
    const res = await this.customerModel.findOneAndUpdate(
      { _id: customerId, payToken: { $exists: false } }, { $set: { payToken: token } }, { new: true },
    ).lean();
    return res?.payToken || (await this.customerModel.findById(customerId).select('payToken').lean())?.payToken || token;
  }

  private async byToken(token: string) {
    const t = String(token || '');
    if (!/^[A-Za-z0-9_-]{30,64}$/.test(t)) throw new NotFoundException('This link is not valid');
    const c = await this.customerModel.findOne({ payToken: t });
    if (!c) throw new NotFoundException('This link is not valid');
    const row: any = await this.serviceModel.findOne({ _id: c.userserviceId, isDeleted: false }).lean();
    if (!row) throw new NotFoundException('This link is not valid');
    return { c, row };
  }

  // What the customer sees: only their own open invoices (collect) and how
  // to pay. The link stops working 60 days after their last invoice closed.
  async publicPage(token: string) {
    const { c, row } = await this.byToken(token);
    const today = this.today(row);
    const open = await this.invoiceModel.find({ customerId: c._id, userserviceId: row._id, status: ReceivableStatus.OPEN, direction: 'collect' })
      .sort({ dueDate: 1 }).limit(100).lean();
    if (!open.length) {
      const last: any = await this.invoiceModel.findOne({ customerId: c._id }).sort({ closedAt: -1 }).select('closedAt').lean();
      if (!last?.closedAt || Date.now() - new Date(last.closedAt).getTime() > PAY_LINK_GRACE_DAYS * 86400000) {
        throw new NotFoundException('This link has expired');
      }
    }
    const b = this.businessOf(row);
    return {
      business: { name: b.businessName, logoUrl: b.logoUrl, replyToEmail: b.replyToEmail, address: b.address },
      payment: { bankDetails: b.bankDetails, paymentLink: b.paymentLink, mpesa: b.mpesa },
      customer: { name: c.name, language: c.language, optedOut: !!c.optedOut },
      invoices: open.map((i: any) => ({
        _id: i._id, invoiceNumber: i.invoiceNumber, currency: i.currency, amount: i.amount, balance: balanceOf(i),
        issueDate: i.issueDate || '', dueDate: i.dueDate || '', daysLate: i.dueDate ? Math.max(0, daysBetween(i.dueDate, today)) : 0,
        answer: i.customerAnswer, promisedDate: i.promisedDate || '',
      })),
      today,
    };
  }

  // "I've paid" / "I'll pay on …" / "There's a problem": reminders for those
  // invoices pause (a promise until its date) and the owner is told at once.
  async publicAnswer(token: string, body: any) {
    const { c, row } = await this.byToken(token);
    const action = String(body?.action || '');
    if (!['paid', 'promise', 'problem'].includes(action)) throw new BadRequestException('Choose an answer');
    const filter: any = { customerId: c._id, userserviceId: row._id, status: ReceivableStatus.OPEN, direction: 'collect' };
    const ids = Array.isArray(body?.invoiceIds) ? body.invoiceIds.filter((x: any) => Types.ObjectId.isValid(String(x))).slice(0, 100) : [];
    if (ids.length) filter._id = { $in: ids.map((i: string) => new Types.ObjectId(i)) };
    const message = String(body?.message || '').replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').trim().slice(0, 1000);
    const reference = String(body?.reference || '').replace(/[\r\n\u0000-\u001f]/g, ' ').trim().slice(0, 120);
    const today = this.today(row);
    const $set: Record<string, any> = { customerAnsweredAt: new Date() };
    if (action === 'paid') {
      $set.customerAnswer = CustomerAnswer.CLAIMED_PAID;
      $set.customerMessage = [reference && `Reference: ${reference}`, message].filter(Boolean).join(' — ').slice(0, 1000);
    } else if (action === 'promise') {
      const d = cleanInvoiceFields({ dueDate: body?.date }).dueDate;
      if (!d || d < today || daysBetween(today, d) > 180) throw new BadRequestException('Choose a date within the next 6 months');
      $set.customerAnswer = CustomerAnswer.PROMISED; $set.promisedDate = d; $set.customerMessage = message;
    } else {
      if (!message) throw new BadRequestException('Tell us what the problem is');
      $set.customerAnswer = CustomerAnswer.DISPUTED; $set.customerMessage = message;
    }
    const invs = await this.invoiceModel.find(filter).select('_id invoiceNumber currency amount amountPaid').lean();
    if (!invs.length) throw new BadRequestException('There are no open invoices on this link');
    await this.invoiceModel.updateMany({ _id: { $in: invs.map((i: any) => i._id) } }, { $set });
    await this.notifyOwnerOfAnswer(row, c, action, invs, $set);
    return { ok: true, updated: invs.length };
  }

  private async notifyOwnerOfAnswer(row: any, c: any, action: string, invs: any[], $set: any) {
    try {
      const owner: any = await this.userModel.findById(row.userId).select('name email').lean();
      const list = invs.map((i: any) => `${i.invoiceNumber || 'Invoice'} (${balanceOf(i).toFixed(2)} ${i.currency})`).join(', ');
      const what = action === 'paid' ? 'says they have paid' : action === 'promise' ? `will pay on ${$set.promisedDate}` : 'reported a problem';
      const link = `${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/modules/${String(row._id)}?tab=invoices`;
      await this.notifications.create({
        userId: String(row.userId), type: NotificationType.SYSTEM_ALERT,
        priority: action === 'problem' ? NotificationPriority.HIGH : NotificationPriority.MEDIUM,
        title: `${c.name} ${what}`, message: `${list}${$set.customerMessage ? ` — "${String($set.customerMessage).slice(0, 200)}"` : ''}`,
        actionUrl: `/dashboard/modules/${String(row._id)}?tab=invoices`, metadata: { kind: 'payment_answer', action },
      }).catch(() => undefined);
      if (owner?.email) {
        await this.email.sendPaymentAnswerAlert({ name: owner.name || '', email: owner.email }, {
          serviceName: row.name || 'Invoice & Payment Reminders', customerName: c.name, action,
          promisedDate: $set.promisedDate || '', message: $set.customerMessage || '', invoices: list, link,
        });
      }
    } catch (err: any) {
      Sentry.captureException(err, { tags: { area: 'payment_reminders', tenantUserId: String(row.userId) } });
    }
  }

  // Unsubscribe (link in every email, and one-click List-Unsubscribe).
  async publicUnsubscribe(token: string) {
    const { c, row } = await this.byToken(token);
    if (!c.optedOut) {
      c.optedOut = true; c.optedOutAt = new Date();
      await c.save();
      await this.notifications.create({
        userId: String(row.userId), type: NotificationType.SYSTEM_ALERT, priority: NotificationPriority.MEDIUM,
        title: `${c.name} unsubscribed from reminder emails`,
        message: 'They won\'t get automatic reminders any more. Contact them yourself, or turn reminders back on in Customers if they ask.',
        actionUrl: `/dashboard/modules/${String(row._id)}?tab=customers`, metadata: { kind: 'payment_optout' },
      }).catch(() => undefined);
    }
    return { ok: true };
  }

  // Resend bounce / spam-complaint webhook (signature checked by the controller).
  async onEmailEvent(type: string, emailId: string, reason?: string) {
    if (!emailId) return;
    const c = await this.customerModel.findOne({ recentEmailIds: emailId });
    if (!c) return;
    const row: any = await this.serviceModel.findById(c.userserviceId).lean();
    if (type === 'email.bounced' && !c.bounced) {
      c.bounced = true; c.bounceReason = String(reason || 'The address bounced').slice(0, 300);
      await c.save();
      if (row) await this.notifications.create({
        userId: String(row.userId), type: NotificationType.SYSTEM_ALERT, priority: NotificationPriority.HIGH,
        title: `Reminder to ${c.name} bounced`, message: `${c.email} can't receive email. Fix the address in Customers to start reminders again.`,
        actionUrl: `/dashboard/modules/${String(row._id)}?tab=customers`, metadata: { kind: 'payment_bounce' },
      }).catch(() => undefined);
    }
    if (type === 'email.complained' && !c.optedOut) {
      c.optedOut = true; c.optedOutAt = new Date();
      await c.save();
      if (row) await this.notifications.create({
        userId: String(row.userId), type: NotificationType.SYSTEM_ALERT, priority: NotificationPriority.HIGH,
        title: `${c.name} marked a reminder as spam`, message: 'Automatic reminders to them have stopped. Contact them yourself.',
        actionUrl: `/dashboard/modules/${String(row._id)}?tab=customers`, metadata: { kind: 'payment_complaint' },
      }).catch(() => undefined);
    }
  }

  // ── Account deletion / export ───────────────────────────────────────────

  async purgeForUser(userId: string) {
    const uid = new Types.ObjectId(userId);
    await this.storage.deletePrefix('private', `users/${userId}/payments/`);
    await this.storage.deletePrefix('public', `users/${userId}/payments/`).catch(() => undefined);
    await this.invoiceModel.deleteMany({ userId: uid });
    await this.customerModel.deleteMany({ userId: uid });
  }

  async exportForUser(userId: string) {
    const uid = new Types.ObjectId(userId);
    const [invoices, customers] = await Promise.all([
      this.invoiceModel.find({ userId: uid }, { extracted: 0, remindersSent: 0, customerStagesSent: 0, fileKey: 0, customerLog: 0 }).lean(),
      this.customerModel.find({ userId: uid }, { payToken: 0, recentEmailIds: 0, nameKey: 0 }).lean(),
    ]);
    return { invoices, customers };
  }
}
