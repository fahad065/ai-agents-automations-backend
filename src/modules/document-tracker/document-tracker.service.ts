import {
  BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import axios from 'axios';
import * as Sentry from '@sentry/nestjs';
import { TrackedItem, TrackedItemDocument, TrackedItemStatus } from './schemas/tracked-item.schema';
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
import {
  READ_JOB_TYPE, TRACKER_PIPELINE_TYPE, TrackerSettings, addDays, cancelByDate, cleanDate, cleanItemFields,
  cleanCustomLimits, cleanOffsets, cleanSettingsPatch, daysBetween, displayState, isProOrAbove, limitWarnings, limitsFor, localNow, readSettings, toCsv,
} from './tracker-rules';

export interface Caller { userId: string; isAdmin: boolean }

const COUNTED = [TrackedItemStatus.NEEDS_REVIEW, TrackedItemStatus.ACTIVE];
const AI_PROVIDERS = ['openai', 'anthropic', 'gemini'];
const MAX_IMPORT_ROWS = 500;
export const UPLOAD_PURPOSE = 'tracker-document';

// The Document Expiry & Renewal Tracker (owner-approved 2026-12-05/06).
// One tracker = one `userservices` row (automation, pipelineType
// 'document_tracker'); its documents are `trackeditems`. Every method takes
// the caller and scopes by owner (another customer gets 404); admins may act
// for a customer (support) and those actions are logged.
@Injectable()
export class DocumentTrackerService implements OnModuleInit {
  private readonly logger = new Logger(DocumentTrackerService.name);
  private uploads!: UploadsService;

  constructor(
    @InjectModel(TrackedItem.name) private itemModel: Model<TrackedItemDocument>,
    @InjectModel(PipelineUserService.name) private serviceModel: Model<PipelineUserServiceDocument>,
    private storage: StorageService,
    private apiKeys: ApiKeysService,
    private runs: PipelineRunsService,
    private activity: ActivityLogsService,
    private config: ConfigService,
    private moduleRef: ModuleRef,
    private email: EmailService,
    private notifications: NotificationsService,
    @InjectModel('User') private userModel: Model<any>,
  ) {}

  onModuleInit() {
    // Lazy: the uploads module also needs this service (its upload purpose).
    const { UploadsService } = require('../uploads/uploads.service');
    this.uploads = this.moduleRef.get(UploadsService, { strict: false });
  }

  // ── Access ──────────────────────────────────────────────────────────────

  // The tracker subscription, owner-scoped (admins: any).
  async tracker(serviceId: string, caller: Caller): Promise<PipelineUserServiceDocument> {
    if (!Types.ObjectId.isValid(serviceId)) throw new NotFoundException('Tracker not found');
    const filter: any = {
      _id: new Types.ObjectId(serviceId), ...PIPELINE_FILTER, isDeleted: false, 'config.pipelineType': TRACKER_PIPELINE_TYPE,
    };
    if (!caller.isAdmin) filter.userId = new Types.ObjectId(caller.userId);
    const row = await this.serviceModel.findOne(filter);
    if (!row) throw new NotFoundException('Tracker not found');
    return row;
  }

  // Adding or changing documents needs a live subscription; reading and
  // exporting never does (customers can always get their data out).
  private assertLive(row: PipelineUserServiceDocument) {
    if (row.isFreeForever) return;
    const lapsedTrial = row.status === UserServiceStatus.TRIAL && row.trialEndDate && row.trialEndDate.getTime() < Date.now();
    if (lapsedTrial || ![UserServiceStatus.TRIAL, UserServiceStatus.ACTIVE].includes(row.status as UserServiceStatus)) {
      throw new ForbiddenException('Your subscription is not active — renew it in the Billing tab to add or change documents.');
    }
  }

  private async item(row: PipelineUserServiceDocument, itemId: string): Promise<TrackedItemDocument> {
    if (!Types.ObjectId.isValid(itemId)) throw new NotFoundException('Document not found');
    const item = await this.itemModel.findOne({ _id: new Types.ObjectId(itemId), userserviceId: row._id });
    if (!item) throw new NotFoundException('Document not found');
    return item;
  }

  // Today's reminder check ran but had nothing to send: let the next
  // 15-minute check look again after this change. Never repeats a reminder
  // (each document keeps the stages it was sent), so this is safe to call.
  private async reopenToday(row: PipelineUserServiceDocument) {
    await this.serviceModel.updateOne(
      { _id: row._id, 'config.tracker.lastDigestEmpty': true },
      { $unset: { 'config.tracker.lastDigestDate': 1, 'config.tracker.lastDigestEmpty': 1 } },
    );
  }

  private async logAdmin(caller: Caller, row: PipelineUserServiceDocument, action: ActivityAction, description: string, entityId?: string) {
    if (!caller.isAdmin || String(row.userId) === caller.userId) return;
    await this.activity.record({
      userId: String(row.userId), actorId: caller.userId, actorRole: ActorRole.ADMIN,
      action, entityType: 'trackeditem', entityId: entityId || String(row._id), description,
    }).catch(() => undefined);
  }

  settingsOf(row: any): TrackerSettings {
    return readSettings(row?.config?.tracker);
  }

  today(row: any): string {
    return localNow(this.settingsOf(row).timezone).date;
  }

  // ── Limits ──────────────────────────────────────────────────────────────

  // The plan's limits, or this Custom customer's own (set by an admin).
  limitsOf(row: any) {
    return limitsFor(row?.plan?.tier, row?.config?.tracker?.customLimits);
  }

  async usage(row: PipelineUserServiceDocument) {
    const [documents, storage] = await Promise.all([
      this.itemModel.countDocuments({ userserviceId: row._id, status: { $in: COUNTED } }),
      this.itemModel.aggregate([{ $match: { userserviceId: row._id } }, { $group: { _id: null, bytes: { $sum: '$fileSize' } } }]),
    ]);
    const month = new Date().toISOString().slice(0, 7);
    const u = (row.config as any)?.tracker?.usage;
    return { documents, storageBytes: storage[0]?.bytes || 0, importsThisMonth: u?.month === month ? u.imports || 0 : 0 };
  }

  // Throws the plain-language reason if adding would pass a plan limit.
  async assertRoom(row: PipelineUserServiceDocument, add: { documents: number; imports: number; bytes: number }) {
    const limits = this.limitsOf(row);
    const u = await this.usage(row);
    const upgrade = row.plan?.tier === 'custom'
      ? 'contact us at hello@logicmate.io to raise your limit'
      : isProOrAbove(row.plan?.tier) ? 'contact us about the Custom plan' : 'archive old documents or upgrade to Pro';
    if (u.documents + add.documents > limits.documents) {
      throw new BadRequestException(`Your plan tracks up to ${limits.documents} documents at a time (you have ${u.documents}). To add more, ${upgrade}.`);
    }
    if (u.importsThisMonth + add.imports > limits.importsPerMonth) {
      throw new BadRequestException(`Your plan allows ${limits.importsPerMonth} imports a month (${u.importsThisMonth} used). It resets on the 1st — or ${upgrade}.`);
    }
    if (u.storageBytes + add.bytes > limits.storageBytes) {
      throw new BadRequestException(`Your plan includes ${Math.round(limits.storageBytes / 1024 ** 3)} GB of storage, which is full. Delete old versions, or ${upgrade}.`);
    }
  }

  // Reserves monthly imports atomically (two tabs can't both use the last slot).
  private async reserveImports(row: PipelineUserServiceDocument, n: number) {
    if (n <= 0) return;
    const limit = this.limitsOf(row).importsPerMonth;
    const month = new Date().toISOString().slice(0, 7);
    // Two tries: if a parallel upload starts the month's counter between our
    // two updates, the second try increments the counter it just created.
    for (let attempt = 0; attempt < 2; attempt++) {
      const same = await this.serviceModel.updateOne(
        { _id: row._id, 'config.tracker.usage.month': month, 'config.tracker.usage.imports': { $lte: limit - n } },
        { $inc: { 'config.tracker.usage.imports': n } },
      );
      if (same.modifiedCount) return;
      if (n > limit) break;
      const fresh = await this.serviceModel.updateOne(
        { _id: row._id, 'config.tracker.usage.month': { $ne: month } },
        { $set: { 'config.tracker.usage': { month, imports: n } } },
      );
      if (fresh.modifiedCount) return;
    }
    throw new BadRequestException(`Your plan allows ${limit} imports a month — this month's are used up.`);
  }

  private async releaseImports(row: PipelineUserServiceDocument, n: number) {
    await this.serviceModel.updateOne(
      { _id: row._id, 'config.tracker.usage.imports': { $gte: n } },
      { $inc: { 'config.tracker.usage.imports': -n } },
    ).catch(() => undefined);
  }

  // Upload purpose hook: called before a browser upload is signed.
  async assertCanUpload(serviceId: string, caller: Caller, size: number) {
    const row = await this.tracker(serviceId, caller);
    this.assertLive(row);
    await this.assertRoom(row, { documents: 1, imports: 1, bytes: size });
  }

  async ownerFolder(serviceId: string, caller: Caller): Promise<string> {
    const row = await this.tracker(serviceId, caller);
    return `users/${String(row.userId)}/tracker/${String(row._id)}/`;
  }

  async fileInUse(key: string): Promise<boolean> {
    return !!(await this.itemModel.exists({ fileKey: key }));
  }

  // ── Views ───────────────────────────────────────────────────────────────

  view(item: any, today: string) {
    const cb = cancelByDate(item);
    return {
      _id: item._id,
      title: item.title,
      category: item.category,
      holderName: item.holderName || '',
      holderEmail: item.holderEmail || '',
      documentNumber: item.documentNumber || '',
      issuer: item.issuer || '',
      issueDate: item.issueDate || '',
      expiryDate: item.expiryDate || '',
      renewalDate: item.renewalDate || '',
      noticeDays: item.noticeDays || 0,
      autoRenews: !!item.autoRenews,
      cancelByDate: cb,
      notes: item.notes || '',
      status: item.status,
      state: displayState(item, today),
      daysLeft: item.expiryDate ? daysBetween(today, item.expiryDate) : null,
      hasFile: !!item.fileKey,
      fileName: item.fileName || '',
      fileSize: item.fileSize || 0,
      contentType: item.contentType || '',
      reminderOffsets: item.reminderOffsets || null,
      extractionStatus: item.extractionStatus,
      extractionError: item.extractionError || '',
      ambiguous: item.extracted?.ambiguous || [],
      confidence: item.extracted?.confidence ?? null,
      duplicateOfId: item.duplicateOfId || null,
      previousVersionId: item.previousVersionId || null,
      source: item.source,
      lastReminderAt: item.reminderLog?.length ? item.reminderLog[item.reminderLog.length - 1].at : null,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  }

  async summary(serviceId: string, caller: Caller) {
    const row = await this.tracker(serviceId, caller);
    const today = this.today(row);
    const soon = addDays(today, 30);
    const base = { userserviceId: row._id };
    const [usage, needsReview, expired, expiring, archived] = await Promise.all([
      this.usage(row),
      this.itemModel.countDocuments({ ...base, status: TrackedItemStatus.NEEDS_REVIEW }),
      this.itemModel.countDocuments({ ...base, status: TrackedItemStatus.ACTIVE, expiryDate: { $gt: '', $lt: today } }),
      this.itemModel.countDocuments({ ...base, status: TrackedItemStatus.ACTIVE, expiryDate: { $gte: today, $lte: soon } }),
      this.itemModel.countDocuments({ ...base, status: TrackedItemStatus.ARCHIVED }),
    ]);
    return {
      tier: row.plan?.tier || 'basic',
      limits: this.limitsOf(row),
      customLimits: row.plan?.tier === 'custom' ? (row.config as any)?.tracker?.customLimits || null : null,
      usage,
      counts: { needsReview, expired, expiring, archived },
      settings: this.settingsOf(row),
      timezoneSet: !!(row.config as any)?.tracker?.timezone,
      today,
      live: (() => { try { this.assertLive(row); return true; } catch { return false; } })(),
    };
  }

  async list(serviceId: string, caller: Caller, q: { state?: string; search?: string; page?: string; limit?: string }) {
    const row = await this.tracker(serviceId, caller);
    const today = this.today(row);
    const filter: any = { userserviceId: row._id };
    switch (q.state) {
      case 'needs_review': filter.status = TrackedItemStatus.NEEDS_REVIEW; break;
      case 'expired': Object.assign(filter, { status: TrackedItemStatus.ACTIVE, expiryDate: { $gt: '', $lt: today } }); break;
      case 'expiring': Object.assign(filter, { status: TrackedItemStatus.ACTIVE, expiryDate: { $gte: today, $lte: addDays(today, 30) } }); break;
      case 'active': filter.status = TrackedItemStatus.ACTIVE; break;
      case 'archived': filter.status = TrackedItemStatus.ARCHIVED; break;
      case 'renewed': filter.status = TrackedItemStatus.RENEWED; break;
      case 'all': break;
      default: filter.status = { $in: COUNTED };
    }
    const search = typeof q.search === 'string' ? q.search.trim().slice(0, 80) : '';
    if (search) {
      const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ title: rx }, { holderName: rx }, { documentNumber: rx }, { issuer: rx }];
    }
    const page = Math.max(1, Math.floor(Number(q.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(q.limit) || 25)));
    const [rows, total] = await Promise.all([
      // Soonest deadline first; documents without an expiry date last.
      this.itemModel.aggregate([
        { $match: filter },
        { $addFields: { _sortDate: { $cond: [{ $gt: ['$expiryDate', ''] }, '$expiryDate', '9999-12-31'] } } },
        { $sort: { status: 1, _sortDate: 1, createdAt: -1 } },
        { $skip: (page - 1) * limit },
        { $limit: limit },
        { $project: { 'extracted.fields': 0, remindersSent: 0 } },
      ]),
      this.itemModel.countDocuments(filter),
    ]);
    return { data: rows.map((r) => this.view(r, today)), total, page, limit, pages: Math.ceil(total / limit), today };
  }

  async getOne(serviceId: string, itemId: string, caller: Caller) {
    const row = await this.tracker(serviceId, caller);
    return this.view(await this.item(row, itemId), this.today(row));
  }

  // What one AI read captured (File reading tab). Only the document's latest
  // read is kept; an older run of a file read again, or of a deleted file, has none.
  async readResult(serviceId: string, runId: string, caller: Caller) {
    const row = await this.tracker(serviceId, caller);
    const id = String(runId || '').slice(0, 100);
    const item = id ? await this.itemModel.findOne({ userserviceId: row._id, extractionRunId: id }).lean() : null;
    if (!item) return { found: false };
    const x: any = (item as any).extracted || {};
    return {
      found: true,
      itemId: String(item._id),
      title: item.title,
      fileName: (item as any).fileName || '',
      status: item.status,
      extractionStatus: (item as any).extractionStatus || null,
      extractionError: (item as any).extractionError || null,
      fields: x.fields || {},
      ambiguous: Array.isArray(x.ambiguous) ? x.ambiguous : [],
      confidence: typeof x.confidence === 'number' ? x.confidence : null,
      provider: x.provider || null,
      model: x.model || null,
      readAt: x.at || null,
    };
  }

  // At 80% of a limit: one email to the owner (and, on Custom, to the team)
  // plus a dashboard notice. Claimed atomically per limit value, so raising
  // a limit allows a new warning later; the monthly one is per month.
  async warnIfNearLimit(row: PipelineUserServiceDocument) {
    try {
      const month = new Date().toISOString().slice(0, 7);
      const fresh = await this.serviceModel.findById(row._id).lean();
      if (!fresh) return;
      const limits = this.limitsOf(fresh);
      const due = limitWarnings(limits, await this.usage(fresh as any), month);
      for (const w of due) {
        const claimed = await this.serviceModel.updateOne(
          { _id: row._id, 'config.tracker.limitWarnings': { $ne: w.key } },
          { $push: { 'config.tracker.limitWarnings': { $each: [w.key], $slice: -20 } } },
        );
        if (!claimed.modifiedCount) continue;
        const owner: any = await this.userModel.findById(fresh.userId).select('name email').lean();
        const tier = fresh.plan?.tier || 'basic';
        const label = w.kind === 'documents' ? 'documents tracked' : w.kind === 'imports' ? 'documents added this month' : 'file storage';
        const fmt = (n: number) => (w.kind === 'storage' ? `${(n / 1024 ** 3).toFixed(1)} GB` : n.toLocaleString('en-US'));
        const next = tier === 'custom' ? 'Reply to this email and we\'ll agree a higher limit with you.'
          : tier === 'pro' ? 'To go higher, ask us about the Custom plan.' : 'To go higher, move to the Pro plan on the Billing tab.';
        const data = {
          trackerName: fresh.name || 'Document tracker', label, used: fmt(w.used), max: fmt(w.max), percent: Math.min(100, Math.floor((w.used / w.max) * 100)),
          next, monthly: w.kind === 'imports',
          link: `${process.env.FRONTEND_URL || 'https://www.logicmate.io'}/dashboard/modules/${String(row._id)}`,
        };
        if (owner?.email) await this.email.sendTrackerLimitWarning({ name: owner.name || '', email: owner.email }, data);
        await this.notifications.create({
          userId: String(fresh.userId), type: NotificationType.SYSTEM_ALERT, priority: NotificationPriority.HIGH,
          title: `${data.percent}% of your ${label} limit used`,
          message: `"${data.trackerName}": ${data.used} of ${data.max}. ${next}`,
          actionUrl: `/dashboard/modules/${String(row._id)}`, metadata: { kind: 'tracker_limit', limit: w.kind },
        }).catch(() => undefined);
        if (tier === 'custom') {
          await this.email.sendAdminAlert(`Custom tracker at ${data.percent}% of a limit`,
            `${owner?.name || 'A customer'} (${owner?.email || String(fresh.userId)}) — "${data.trackerName}": ${data.used} of ${data.max} ${label}. Agree a higher limit and price, then set it on the tracker's Billing tab.`)
            .catch(() => undefined);
        }
      }
    } catch (err: any) {
      this.logger.warn(`Limit warning failed: ${err?.message || err}`);
      Sentry.captureException(err, { tags: { tenantUserId: String(row.userId), userserviceId: String(row._id) } });
    }
  }

  // Admin only, Custom plan only: this customer's own limits (or back to
  // the standard Custom limits with {reset:true}). Activity-logged.
  async setCustomLimits(serviceId: string, caller: Caller, body: any) {
    if (!caller.isAdmin) throw new ForbiddenException('Only an admin can change plan limits');
    const row = await this.tracker(serviceId, caller);
    if (row.plan?.tier !== 'custom') throw new BadRequestException('Set this tracker\'s plan to Custom first (pricing editor above)');
    let description: string;
    if (body?.reset === true) {
      await this.serviceModel.updateOne({ _id: row._id }, { $unset: { 'config.tracker.customLimits': 1 } });
      description = 'Admin reset the tracker to the standard Custom limits';
    } else {
      const limits = cleanCustomLimits(body);
      await this.serviceModel.updateOne({ _id: row._id }, { $set: { 'config.tracker.customLimits': limits } });
      description = `Admin set Custom limits: ${limits.documents.toLocaleString('en-US')} documents tracked, ${limits.importsPerMonth.toLocaleString('en-US')} added a month, ${limits.storageGB.toLocaleString('en-US')} GB`;
    }
    await this.activity.record({
      userId: String(row.userId), actorId: caller.userId, actorRole: ActorRole.ADMIN,
      action: ActivityAction.UPDATE, entityType: 'userservice', entityId: String(row._id), description,
    }).catch(() => undefined);
    return this.summary(serviceId, caller);
  }

  // ── Adding documents ────────────────────────────────────────────────────

  private defaultTitle(fileName: string) {
    return (fileName.replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[_-]+/g, ' ').trim() || 'Document').slice(0, 200);
  }

  // A file the browser already uploaded (purpose tracker-document).
  async addFromUpload(serviceId: string, caller: Caller, body: any) {
    const row = await this.tracker(serviceId, caller);
    this.assertLive(row);
    const file = await this.uploads.verifyUploaded(caller, UPLOAD_PURPOSE, { serviceId }, String(body?.key || ''));
    if (await this.fileInUse(file.key)) throw new BadRequestException('This file is already tracked');
    await this.assertRoom(row, { documents: 1, imports: 0, bytes: file.size });
    await this.reserveImports(row, 1);
    const fileName = String(body?.name || 'document').replace(/[\u0000-\u001f<>"]/g, '').slice(0, 160);
    let item: TrackedItemDocument;
    try {
      item = await this.itemModel.create({
        userId: row.userId, userserviceId: row._id, title: this.defaultTitle(fileName),
        fileKey: file.key, fileName, fileSize: file.size, contentType: file.contentType,
        status: TrackedItemStatus.NEEDS_REVIEW, source: 'upload',
      });
    } catch (err) {
      await this.releaseImports(row, 1);
      throw err;
    }
    await this.reopenToday(row);
    await this.logAdmin(caller, row, ActivityAction.CREATE, `Admin added "${item.title}" to the tracker`, String(item._id));
    await this.warnIfNearLimit(row);
    await this.startRead(row, item);
    return this.view(item, this.today(row));
  }

  // Typed in by hand: the customer's own entry counts as confirmed.
  async addManual(serviceId: string, caller: Caller, body: any) {
    const row = await this.tracker(serviceId, caller);
    this.assertLive(row);
    const fields = this.withPlanRules(row, cleanItemFields(body));
    if (!fields.title) throw new BadRequestException('Give the document a name');
    if (Array.isArray(body?.reminderOffsets) && body.reminderOffsets.length) {
      if (!isProOrAbove(row.plan?.tier)) throw new BadRequestException('A schedule per document is part of the Pro plan');
      fields.reminderOffsets = cleanOffsets(body.reminderOffsets);
    }
    await this.assertRoom(row, { documents: 1, imports: 0, bytes: 0 });
    const item = await this.itemModel.create({
      ...fields, userId: row.userId, userserviceId: row._id, status: TrackedItemStatus.ACTIVE, source: 'manual',
    });
    await this.flagDuplicate(row, item);
    await this.reopenToday(row);
    await this.logAdmin(caller, row, ActivityAction.CREATE, `Admin added "${item.title}" to the tracker`, String(item._id));
    await this.warnIfNearLimit(row);
    return this.view(item, this.today(row));
  }

  // Spreadsheet rows (the browser converts the sheet and its date format).
  // All-or-nothing: if any row is wrong, nothing is imported and every
  // problem is listed with its row number.
  async importRows(serviceId: string, caller: Caller, body: any) {
    const row = await this.tracker(serviceId, caller);
    this.assertLive(row);
    const input = Array.isArray(body?.rows) ? body.rows : null;
    if (!input || !input.length) throw new BadRequestException('No rows to import');
    if (input.length > MAX_IMPORT_ROWS) throw new BadRequestException(`Import up to ${MAX_IMPORT_ROWS} rows at a time`);
    const errors: { row: number; message: string }[] = [];
    const docs: any[] = [];
    input.forEach((r: any, i: number) => {
      try {
        const f = this.withPlanRules(row, cleanItemFields(r));
        if (!f.title) throw new BadRequestException('Name is missing');
        docs.push({ ...f, userId: row.userId, userserviceId: row._id, status: TrackedItemStatus.ACTIVE, source: 'spreadsheet' });
      } catch (e: any) {
        errors.push({ row: i + 1, message: e?.response?.message || e?.message || 'Invalid row' });
      }
    });
    if (errors.length) throw new BadRequestException({ message: `${errors.length} row(s) need fixing — nothing was imported.`, errors: errors.slice(0, 50) });
    await this.assertRoom(row, { documents: docs.length, imports: docs.length, bytes: 0 });
    await this.reserveImports(row, docs.length);
    try {
      await this.itemModel.insertMany(docs, { ordered: true });
    } catch (err) {
      await this.releaseImports(row, docs.length);
      throw err;
    }
    await this.reopenToday(row);
    await this.logAdmin(caller, row, ActivityAction.CREATE, `Admin imported ${docs.length} documents`);
    await this.warnIfNearLimit(row);
    return { imported: docs.length };
  }

  // Pro-only fields are refused on Basic rather than silently dropped.
  private withPlanRules(row: PipelineUserServiceDocument, fields: Record<string, any>) {
    if (fields.holderEmail && !isProOrAbove(row.plan?.tier)) {
      throw new BadRequestException("Reminders to each document's person are part of the Pro plan");
    }
    return fields;
  }

  private async flagDuplicate(row: PipelineUserServiceDocument, item: TrackedItemDocument) {
    if (!item.documentNumber) return;
    const rx = new RegExp(`^${item.documentNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    const other = await this.itemModel.findOne({
      userserviceId: row._id, _id: { $ne: item._id }, status: { $in: COUNTED }, documentNumber: rx,
      ...(item.holderName ? { holderName: item.holderName } : {}),
    }).select('_id').lean();
    if (other) await this.itemModel.updateOne({ _id: item._id }, { $set: { duplicateOfId: other._id } });
  }

  // ── Editing ─────────────────────────────────────────────────────────────

  async update(serviceId: string, itemId: string, caller: Caller, body: any) {
    const row = await this.tracker(serviceId, caller);
    this.assertLive(row);
    const item = await this.item(row, itemId);
    const fields = this.withPlanRules(row, cleanItemFields(body));
    if (body?.reminderOffsets !== undefined) {
      if (body.reminderOffsets === null) fields.reminderOffsets = undefined;
      else {
        if (!isProOrAbove(row.plan?.tier)) throw new BadRequestException('A schedule per document is part of the Pro plan');
        fields.reminderOffsets = cleanOffsets(body.reminderOffsets);
      }
    }
    if (fields.title === '') throw new BadRequestException('Give the document a name');
    const datesChanged = ['expiryDate', 'renewalDate', 'noticeDays'].some((k) => k in fields && fields[k] !== (item as any)[k]);
    item.set(fields);
    if ('reminderOffsets' in fields && fields.reminderOffsets === undefined) item.set('reminderOffsets', undefined);
    if (datesChanged) { item.remindersSent = []; item.lastOverdueReminderAt = undefined; }
    if (body?.confirm === true && item.status === TrackedItemStatus.NEEDS_REVIEW) item.status = TrackedItemStatus.ACTIVE;
    await item.save();
    if ('documentNumber' in fields || 'holderName' in fields) {
      item.duplicateOfId = undefined; await item.save(); await this.flagDuplicate(row, item);
    }
    await this.reopenToday(row);
    await this.logAdmin(caller, row, ActivityAction.UPDATE, `Admin edited "${item.title}"`, itemId);
    return this.view(await this.item(row, itemId), this.today(row));
  }

  async confirm(serviceId: string, itemId: string, caller: Caller) {
    return this.update(serviceId, itemId, caller, { confirm: true });
  }

  async setArchived(serviceId: string, itemId: string, caller: Caller, archived: boolean) {
    const row = await this.tracker(serviceId, caller);
    this.assertLive(row);
    const item = await this.item(row, itemId);
    if (archived) {
      if (![TrackedItemStatus.ACTIVE, TrackedItemStatus.NEEDS_REVIEW].includes(item.status)) throw new BadRequestException('Only tracked documents can be archived');
      item.status = TrackedItemStatus.ARCHIVED;
    } else {
      if (item.status !== TrackedItemStatus.ARCHIVED) throw new BadRequestException('This document is not archived');
      await this.assertRoom(row, { documents: 1, imports: 0, bytes: 0 });
      item.status = TrackedItemStatus.ACTIVE;
      item.remindersSent = []; item.lastOverdueReminderAt = undefined;
    }
    await item.save();
    if (!archived) await this.reopenToday(row);
    await this.logAdmin(caller, row, ActivityAction.UPDATE, `Admin ${archived ? 'archived' : 'restored'} "${item.title}"`, itemId);
    return this.view(item, this.today(row));
  }

  // Renewed: the old version is kept as history ("renewed"), a new version
  // takes over with the new dates and/or the new file.
  async renew(serviceId: string, itemId: string, caller: Caller, body: any) {
    const row = await this.tracker(serviceId, caller);
    this.assertLive(row);
    const old = await this.item(row, itemId);
    if (![TrackedItemStatus.ACTIVE, TrackedItemStatus.NEEDS_REVIEW].includes(old.status)) throw new BadRequestException('Only tracked documents can be renewed');
    const dates = cleanItemFields({ issueDate: body?.issueDate, expiryDate: body?.expiryDate, renewalDate: body?.renewalDate });
    let file: { key: string; size: number; contentType: string } | null = null;
    if (body?.key) {
      file = await this.uploads.verifyUploaded(caller, UPLOAD_PURPOSE, { serviceId }, String(body.key));
      if (await this.fileInUse(file.key)) throw new BadRequestException('This file is already tracked');
      await this.assertRoom(row, { documents: 0, imports: 0, bytes: file.size });
      await this.reserveImports(row, 1);
    } else if (!dates.expiryDate && !dates.renewalDate) {
      throw new BadRequestException('Upload the new document or enter its new expiry date');
    }
    const copy: any = {
      userId: row.userId, userserviceId: row._id, title: old.title, category: old.category,
      holderName: old.holderName, holderEmail: old.holderEmail, documentNumber: old.documentNumber, issuer: old.issuer,
      noticeDays: old.noticeDays, autoRenews: old.autoRenews, reminderOffsets: old.reminderOffsets, notes: old.notes,
      ...Object.fromEntries(Object.entries(dates).filter(([, v]) => v)),
      previousVersionId: old._id, source: 'renewal',
      status: file ? TrackedItemStatus.NEEDS_REVIEW : TrackedItemStatus.ACTIVE,
      ...(file ? { fileKey: file.key, fileName: String(body?.name || old.fileName || 'document').slice(0, 160), fileSize: file.size, contentType: file.contentType } : {}),
    };
    let next: TrackedItemDocument;
    try {
      next = await this.itemModel.create(copy);
    } catch (err) {
      if (file) await this.releaseImports(row, 1);
      throw err;
    }
    old.status = TrackedItemStatus.RENEWED;
    await old.save();
    await this.reopenToday(row);
    await this.logAdmin(caller, row, ActivityAction.UPDATE, `Admin renewed "${old.title}"`, String(next._id));
    if (file) await this.startRead(row, next);
    return this.view(next, this.today(row));
  }

  async remove(serviceId: string, itemId: string, caller: Caller) {
    const row = await this.tracker(serviceId, caller);
    const item = await this.item(row, itemId);
    if (item.fileKey) await this.storage.deleteKeys('private', [item.fileKey]);
    await this.itemModel.deleteOne({ _id: item._id });
    await this.itemModel.updateMany({ previousVersionId: item._id }, { $unset: { previousVersionId: 1 } });
    await this.logAdmin(caller, row, ActivityAction.DELETE, `Admin deleted "${item.title}"`, itemId);
    return { ok: true };
  }

  // 5-minute private link to the original file.
  async fileUrl(serviceId: string, itemId: string, caller: Caller) {
    const row = await this.tracker(serviceId, caller);
    const item = await this.item(row, itemId);
    if (!item.fileKey) throw new NotFoundException('This document has no file');
    await this.logAdmin(caller, row, ActivityAction.UPDATE, `Admin opened the file of "${item.title}"`, itemId);
    return { url: await this.storage.presignDownload(item.fileKey, item.fileName) };
  }

  async exportCsv(serviceId: string, caller: Caller): Promise<{ filename: string; csv: string }> {
    const row = await this.tracker(serviceId, caller);
    const today = this.today(row);
    const items = await this.itemModel.find({ userserviceId: row._id }).sort({ expiryDate: 1 }).limit(60000).lean();
    const rows: unknown[][] = [[
      'Name', 'Category', 'Holder', 'Holder email', 'Number', 'Issuer', 'Issue date', 'Expiry date', 'Renewal date',
      'Notice days', 'Cancel-by date', 'Renews automatically', 'Status', 'Days left', 'File', 'Notes', 'Added',
    ]];
    for (const it of items as any[]) {
      const v = this.view(it, today);
      rows.push([v.title, v.category, v.holderName, v.holderEmail, v.documentNumber, v.issuer, v.issueDate, v.expiryDate,
        v.renewalDate, v.noticeDays || '', v.cancelByDate || '', v.autoRenews ? 'yes' : 'no', v.state, v.daysLeft ?? '',
        v.fileName, v.notes, new Date(it.createdAt).toISOString().slice(0, 10)]);
    }
    return { filename: `documents-${today}.csv`, csv: toCsv(rows) };
  }

  async updateSettings(serviceId: string, caller: Caller, body: any) {
    const row = await this.tracker(serviceId, caller);
    const patch = cleanSettingsPatch(body, row.plan?.tier);
    const $set: Record<string, any> = {};
    for (const [k, v] of Object.entries(patch)) $set[`config.tracker.${k}`] = v;
    if (Object.keys($set).length) {
      await this.serviceModel.updateOne({ _id: row._id }, { $set });
      await this.reopenToday(row);
    }
    await this.logAdmin(caller, row, ActivityAction.UPDATE, 'Admin changed the tracker reminder settings');
    return this.settingsOf(await this.serviceModel.findById(row._id).lean());
  }

  // ── AI reading (Python job 'document_read', customer's own key) ─────────

  // Picks the owner's first AI key (OpenAI, Claude, Gemini) and hands the
  // file to the Python service. Never fails the upload: without a key or
  // when reading is off, the document simply waits for the details by hand.
  async startRead(row: PipelineUserServiceDocument, item: TrackedItemDocument) {
    const ownerId = String(row.userId);
    let provider = '';
    let key = '';
    // The provider the customer picked for this tracker (Overview → AI key),
    // or the first key on file (OpenAI → Claude → Gemini) on Automatic.
    const chosen = AI_PROVIDERS.includes((row.config as any)?.aiProvider) ? (row.config as any).aiProvider : null;
    for (const p of chosen ? [chosen] : AI_PROVIDERS) {
      try { key = await this.apiKeys.getDecryptedKey(ownerId, p); provider = p; break; } catch { /* next */ }
    }
    if (!key) {
      const names: Record<string, string> = { openai: 'OpenAI', anthropic: 'Claude', gemini: 'Gemini' };
      await this.itemModel.updateOne({ _id: item._id }, { $set: {
        extractionStatus: 'no_key',
        extractionError: chosen
          ? `This tracker is set to use ${names[chosen]}, but there's no ${names[chosen]} key under API Keys — add it, or pick another key on the Overview tab.`
          : 'Add an OpenAI, Claude or Gemini key under API Keys to read files automatically — or enter the dates by hand.',
      } });
      return;
    }
    const secret = this.config.get<string>('PIPELINE_SECRET');
    const pythonUrl = this.config.get<string>('PYTHON_SERVICE_URL');
    if (!secret || !pythonUrl) {
      await this.itemModel.updateOne({ _id: item._id }, { $set: { extractionStatus: 'failed', extractionError: 'Reading documents is not switched on yet — enter the details by hand.' } });
      return;
    }
    const runId = `docread_${ownerId.slice(-8)}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await this.runs.create({ userId: ownerId, agentId: String(row._id), moduleType: READ_JOB_TYPE, runId });
    await this.runs.setTitle(runId, `Read "${(item.fileName || item.title).slice(0, 80)}"`);
    await this.itemModel.updateOne({ _id: item._id }, { $set: { extractionStatus: 'pending', extractionRunId: runId }, $unset: { extractionError: 1 } });
    try {
      await axios.post(`${pythonUrl.replace(/\/+$/, '')}/jobs/run`, {
        job_type: READ_JOB_TYPE, run_id: runId, user_id: ownerId, userservice_id: String(row._id),
        settings: { file_name: item.fileName, content_type: item.contentType, provider, today: this.today(row) },
        keys: { [provider]: key },
      }, { headers: { 'Content-Type': 'application/json', 'x-pipeline-secret': secret }, timeout: 15000 });
    } catch (err: any) {
      const reason = err?.response?.data?.detail || err?.message || 'unreachable';
      this.logger.warn(`document read ${runId} not started: ${reason}`);
      Sentry.captureException(err, { tags: { area: 'document_tracker', tenantUserId: ownerId } });
      await this.runs.fail(runId, `Couldn't start reading: ${String(reason).slice(0, 200)}`);
      await this.itemModel.updateOne({ _id: item._id }, { $set: { extractionStatus: 'failed', extractionError: 'Reading could not start — try again or enter the details by hand.' } });
    }
  }

  async reread(serviceId: string, itemId: string, caller: Caller) {
    const row = await this.tracker(serviceId, caller);
    this.assertLive(row);
    const item = await this.item(row, itemId);
    if (!item.fileKey) throw new BadRequestException('This document has no file to read');
    if (item.extractionStatus === 'pending') throw new BadRequestException('It is already being read');
    await this.startRead(row, item);
    return this.view(await this.item(row, itemId), this.today(row));
  }

  // For the Python job (pipeline secret): a fresh 5-minute link to the file
  // of a read that is still running.
  async fileForRun(runId: string) {
    const item = await this.itemModel.findOne({ extractionRunId: String(runId), extractionStatus: 'pending' }).lean();
    if (!item?.fileKey) throw new NotFoundException('No file for this run');
    return { url: await this.storage.presignDownload(item.fileKey), file_name: item.fileName, content_type: item.contentType };
  }

  // The Python job finished: fill in what it read. The customer still checks
  // and confirms ("Needs review") — nothing is tracked on AI output alone.
  async applyExtraction(runId: string, result: any) {
    const item = await this.itemModel.findOne({ extractionRunId: String(runId) });
    if (!item) return;
    const r = result && typeof result === 'object' ? result : {};
    const ambiguous: string[] = Array.isArray(r.ambiguous) ? r.ambiguous.filter((x: unknown) => typeof x === 'string').slice(0, 10) : [];
    const read: Record<string, any> = {};
    const raw: Record<string, any> = r.fields && typeof r.fields === 'object' ? r.fields : {};
    for (const k of ['title', 'holderName', 'documentNumber', 'issuer', 'category']) {
      try { Object.assign(read, cleanItemFields({ [k]: raw[k] })); } catch { /* unknown category etc. */ }
    }
    for (const k of ['issueDate', 'expiryDate', 'renewalDate']) {
      if (raw[k] === undefined || raw[k] === null || raw[k] === '') continue;
      const d = cleanDate(raw[k]);
      if (d) read[k] = d; else if (!ambiguous.includes(k)) ambiguous.push(k);
    }
    const nd = Number(raw.noticeDays);
    if (Number.isInteger(nd) && nd > 0 && nd <= 3650) read.noticeDays = nd;
    if (typeof raw.autoRenews === 'boolean') read.autoRenews = raw.autoRenews;

    // Fill only what the customer hasn't already typed.
    const defaultTitle = this.defaultTitle(item.fileName || '');
    const $set: Record<string, any> = {};
    for (const [k, v] of Object.entries(read)) {
      if (v === '' || v === undefined) continue;
      const current = (item as any)[k];
      if (k === 'title' ? item.title === defaultTitle : current === undefined || current === '' || current === null || (k === 'category' && current === 'other')) $set[k] = v;
    }
    const confidence = typeof r.confidence === 'number' && r.confidence >= 0 && r.confidence <= 1 ? r.confidence : null;
    $set.extracted = { fields: read, ambiguous, confidence, provider: String(r.provider || '').slice(0, 20), model: String(r.model || '').slice(0, 60), at: new Date() };
    $set.extractionStatus = 'done';
    await this.itemModel.updateOne({ _id: item._id }, { $set, $unset: { extractionError: 1 } });
    const row = await this.serviceModel.findById(item.userserviceId);
    if (row) await this.flagDuplicate(row, (await this.itemModel.findById(item._id))!);
  }

  async failExtraction(runId: string, message?: string) {
    await this.itemModel.updateOne(
      { extractionRunId: String(runId) },
      { $set: { extractionStatus: 'failed', extractionError: String(message || "Couldn't read this file").slice(0, 300) } },
    );
  }

  // ── Account deletion / export ───────────────────────────────────────────

  async purgeForUser(userId: string) {
    const uid = new Types.ObjectId(userId);
    await this.storage.deletePrefix('private', `users/${userId}/tracker/`);
    await this.itemModel.deleteMany({ userId: uid });
  }

  async exportForUser(userId: string) {
    return this.itemModel.find({ userId: new Types.ObjectId(userId) }, { extracted: 0, remindersSent: 0, fileKey: 0 }).lean();
  }
}
