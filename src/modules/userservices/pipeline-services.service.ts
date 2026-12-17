import { BadRequestException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { Model, Types } from 'mongoose';
import axios from 'axios';
import * as Sentry from '@sentry/nestjs';
import {
  PIPELINE_FILTER, PipelineUserService, PipelineUserServiceDocument, UserService, UserServiceDocument,
  UserServiceStatus, UserServiceType,
} from './schemas/userservice.schema';
import { PIPELINE_FIELD_PATHS, toPipelineView } from './pipeline-view';
import { Service, ServiceDocument } from '../services/schemas/service.schema';
import { PipelineRun, PipelineRunDocument } from '../pipeline-runs/schemas/pipeline-run.schema';
import { PipelineRunsService } from '../pipeline-runs/pipeline-runs.service';
import { EmailService } from '../email/email.service';
import { User, UserDocument } from '../users/schemas/user.schema';
import { ActivityLogsService } from '../activity-logs/activity-logs.service';
import { SubscriptionBillingService, toSubscriptionBilling } from '../billing/subscription-billing.service';
import { ApiKeysService } from '../api-keys/api-keys.service';
import { ActivityAction, ActorRole } from '../activity-logs/schemas/activity-log.schema';

const AI_PROVIDER_CHOICES = ['auto', 'openai', 'anthropic', 'gemini'];
const PROVIDER_NAMES: Record<string, string> = { openai: 'OpenAI', anthropic: 'Claude', gemini: 'Gemini' };

// Agents and automations a customer subscribed to — `userservices` rows of
// type 'agent' | 'automation' (replaced `usermodules` on 2026-11-17; there
// was no customer data to move). Chatbots live in the same collection but
// are handled by ChatbotsService.
const SERVICE_POPULATE = 'name slug display pipeline pricing content.capabilities content.tagline';
const RUNNABLE = [UserServiceStatus.TRIAL, UserServiceStatus.ACTIVE];

@Injectable()
export class PipelineServicesService {
  constructor(
    @InjectModel(PipelineUserService.name) private model: Model<PipelineUserServiceDocument>,
    // Untyped config: used only by the admin subscription actions below,
    // which touch top-level fields and must work for every service type
    // (chatbots included) without re-casting a chatbot's config.
    @InjectModel(UserService.name) private anyServiceModel: Model<UserServiceDocument>,
    @InjectModel(Service.name) private serviceModel: Model<ServiceDocument>,
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    @InjectModel(PipelineRun.name) private pipelineRunModel: Model<PipelineRunDocument>,
    private readonly config: ConfigService,
    private readonly pipelineRunsService: PipelineRunsService,
    private readonly emailService: EmailService,
    private readonly activityLogsService: ActivityLogsService,
    private readonly apiKeysService: ApiKeysService,
    private readonly subscriptionBilling: SubscriptionBillingService,
  ) {}

  private ownFilter(id: string, userId: string) {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Service not found');
    return { _id: new Types.ObjectId(id), userId: new Types.ObjectId(userId), ...PIPELINE_FILTER, isDeleted: false };
  }

  // ── Subscribe ─────────────────────────────────────────────

  // Starts a 30-day trial of an agent/automation from the catalog. Name,
  // type and pipeline come from the catalog entry, not the request body.
  async subscribe(userId: string, data: {
    moduleId?: string; serviceId?: string; name?: string; niche?: string;
    scheduleFrequency?: string; scheduleTime?: string; tier?: string;
  }) {
    const serviceId = data.serviceId || data.moduleId;
    if (!serviceId || !Types.ObjectId.isValid(serviceId)) throw new BadRequestException('Choose a service to subscribe to.');
    const service: any = await this.serviceModel.findOne({ _id: serviceId, isDeleted: false }).lean();
    if (!service) throw new NotFoundException('Service not found');
    if (![UserServiceType.AGENT, UserServiceType.AUTOMATION].includes(service.type)) {
      throw new BadRequestException('Chatbots are started from the chatbot setup, not here.');
    }
    if (service.status !== 'active') throw new BadRequestException('This service is not available yet.');

    const existing = await this.model.exists({
      userId: new Types.ObjectId(userId), serviceId: service._id, ...PIPELINE_FILTER, isDeleted: false,
    });
    if (existing) throw new BadRequestException('You already have this service.');

    const trialEndDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    // Basic/Pro when the catalog service has tiers; otherwise its one plan.
    const tiers: any[] = service.pricing?.tiers || [];
    const tier: 'basic' | 'pro' = data.tier === 'pro' && tiers.some((t) => t.key === 'pro') ? 'pro' : 'basic';
    const monthlyFee = tiers.find((t) => t.key === tier)?.monthly ?? service.pricing?.monthly ?? 0;
    const frequency = ['daily', 'weekly'].includes(data.scheduleFrequency || '') ? data.scheduleFrequency : 'manual';
    const created = await this.model.create({
      userId: new Types.ObjectId(userId),
      type: service.type,
      serviceId: service._id,
      name: (data.name || '').trim() || service.name,
      status: UserServiceStatus.TRIAL,
      trialEndDate,
      plan: { tier, monthlyFee, setupFee: 0, currency: 'USD' },
      config: {
        pipelineType: service.pipeline?.pipelineType || 'custom',
        pipelineCategory: service.pipeline?.pipelineCategory || 'standalone',
        nicheSlug: service.nicheSlug,
        niche: data.niche?.trim() || undefined,
        schedule: { frequency, time: data.scheduleTime || '08:00', days: ['1'] },
      },
    });

    try {
      const user: any = await this.userModel.findById(userId).lean();
      if (user) {
        await this.emailService.sendTrialStartedEmail(
          { name: user.name, email: user.email },
          { moduleName: service.name, trialEndDate },
        );
      }
    } catch (e) {
      console.warn(`[Services] Trial email failed: ${e.message}`);
    }

    await this.activityLogsService.record({
      userId, actorId: userId, actorRole: ActorRole.USER,
      action: ActivityAction.CREATE, entityType: 'userservice', entityId: String(created._id),
      changes: { after: { service: service.name, type: service.type } },
      description: `Subscribed to "${service.name}" (30-day trial)`,
    });

    return toPipelineView({ ...created.toObject(), serviceId: service });
  }

  // ── Read ──────────────────────────────────────────────────

  private listFilter(options: { moduleType?: string; status?: string }) {
    const filter: any = { ...PIPELINE_FILTER, isDeleted: false };
    if (options.moduleType === 'agent' || options.moduleType === 'automation') filter.type = options.moduleType;
    if (options.status === 'paused') filter['config.paused'] = true;
    else if (options.status === 'expired') filter.status = UserServiceStatus.PAST_DUE;
    else if (options.status) filter.status = options.status;
    return filter;
  }

  async findByUser(userId: string, options: { moduleType?: string; status?: string; page?: number; limit?: number } = {}) {
    const { page = 1, limit = 20 } = options;
    const filter = { ...this.listFilter(options), userId: new Types.ObjectId(userId) };
    const [rows, total] = await Promise.all([
      this.model.find(filter).populate('serviceId', SERVICE_POPULATE).sort({ createdAt: -1 })
        .skip((page - 1) * limit).limit(limit).lean(),
      this.model.countDocuments(filter),
    ]);
    return { data: await this.withUsage(rows), total, page, limit, pages: Math.ceil(total / limit) };
  }

  async findAll(options: { userId?: string; moduleType?: string; status?: string; page?: number; limit?: number } = {}) {
    const { page = 1, limit = 10 } = options;
    const filter: any = this.listFilter(options);
    if (options.userId && Types.ObjectId.isValid(options.userId)) filter.userId = new Types.ObjectId(options.userId);
    const [rows, total] = await Promise.all([
      this.model.find(filter).populate('userId', 'name email').populate('serviceId', SERVICE_POPULATE)
        .sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.model.countDocuments(filter),
    ]);
    return { data: await this.withUsage(rows), total, page, limit, pages: Math.ceil(total / limit) };
  }

  // A customer reads their own; an admin may read any (support).
  async findOne(id: string, userId: string, isAdmin = false) {
    const filter: any = this.ownFilter(id, userId);
    if (isAdmin) delete filter.userId;
    const row = await this.model.findOne(filter).populate('serviceId', SERVICE_POPULATE).lean();
    if (!row) throw new NotFoundException('Service not found');
    return { ...toPipelineView(row), usage: (await this.runUsage([row._id])).get(String(row._id)) };
  }

  // Runs and AI cost for one service, counted from its run records (covers
  // the document tracker's file reads too). Cost = what each run reported:
  // tokens used × the provider's list price — an estimate of the owner's bill.
  private async runUsage(serviceIds: (Types.ObjectId | string)[]) {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const rows = serviceIds.length ? await this.pipelineRunModel.aggregate([
      { $match: { agentId: { $in: serviceIds.map((id) => new Types.ObjectId(String(id))) }, isDeleted: { $ne: true } } },
      { $group: {
        _id: '$agentId',
        runs: { $sum: 1 },
        failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
        cost: { $sum: { $ifNull: ['$totalCost', 0] } },
        runsThisMonth: { $sum: { $cond: [{ $gte: ['$createdAt', monthStart] }, 1, 0] } },
        costThisMonth: { $sum: { $cond: [{ $gte: ['$createdAt', monthStart] }, { $ifNull: ['$totalCost', 0] }, 0] } },
      } },
    ]) : [];
    const round = (n: number) => Math.round((n || 0) * 10000) / 10000;
    const byId = new Map(rows.map((r: any) => [String(r._id), r]));
    const out = new Map<string, { runs: number; failed: number; runsThisMonth: number; cost: number; costThisMonth: number }>();
    for (const id of serviceIds) {
      const r: any = byId.get(String(id));
      out.set(String(id), {
        runs: r?.runs || 0, failed: r?.failed || 0, runsThisMonth: r?.runsThisMonth || 0,
        cost: round(r?.cost), costThisMonth: round(r?.costThisMonth),
      });
    }
    return out;
  }

  private async withUsage(rows: any[]) {
    const usage = await this.runUsage(rows.map((r) => r._id));
    return rows.map((r) => ({ ...toPipelineView(r), usage: usage.get(String(r._id)) }));
  }

  // ── Update ────────────────────────────────────────────────

  async update(id: string, userId: string, data: Record<string, any>) {
    const $set: Record<string, any> = {};
    for (const [key, path] of Object.entries(PIPELINE_FIELD_PATHS)) {
      if (data[key] !== undefined) $set[path] = data[key];
    }
    if ($set['config.schedule.frequency'] && !['manual', 'daily', 'weekly'].includes($set['config.schedule.frequency'])) {
      throw new BadRequestException('Schedule must be manual, daily or weekly.');
    }
    if ($set['config.aiProvider'] !== undefined && !AI_PROVIDER_CHOICES.includes($set['config.aiProvider'])) {
      throw new BadRequestException('AI provider must be auto, openai, anthropic or gemini.');
    }
    if (!Object.keys($set).length) return this.findOne(id, userId);
    const row = await this.model.findOneAndUpdate(this.ownFilter(id, userId), { $set }, { new: true, runValidators: true })
      .populate('serviceId', SERVICE_POPULATE).lean();
    if (!row) throw new NotFoundException('Service not found');
    return toPipelineView(row);
  }

  // Pause / resume — the customer's own switch for scheduled runs.
  async toggle(id: string, userId: string) {
    const row = await this.model.findOne(this.ownFilter(id, userId));
    if (!row) throw new NotFoundException('Service not found');
    const paused = !row.config.paused;
    row.set('config.paused', paused);
    await row.save();
    await this.activityLogsService.record({
      userId, actorId: userId, actorRole: ActorRole.USER,
      action: ActivityAction.UPDATE, entityType: 'userservice', entityId: id,
      changes: { after: { paused } },
      description: `"${row.name}" ${paused ? 'paused' : 'resumed'}`,
    });
    return toPipelineView(await row.populate('serviceId', SERVICE_POPULATE));
  }

  async softDelete(id: string, userId: string): Promise<void> {
    const row = await this.model.findOneAndUpdate(
      this.ownFilter(id, userId),
      { $set: { isDeleted: true, status: UserServiceStatus.CANCELLED, cancelledAt: new Date() } },
    );
    if (row) {
      await this.activityLogsService.record({
        userId, actorId: userId, actorRole: ActorRole.USER,
        action: ActivityAction.DELETE, entityType: 'userservice', entityId: id,
        changes: { before: { name: row.name } },
        description: `Cancelled "${row.name}"`,
      });
    }
  }

  // ── Billing (same manual bank-transfer flow as chatbots) ──

  // The agent/automation row itself (a full document, so billing can save
  // it). A customer only ever gets their own; an admin gets any.
  private async billingRow(id: string, userId: string, isAdmin: boolean): Promise<UserServiceDocument> {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Service not found');
    const filter: any = { _id: new Types.ObjectId(id), ...PIPELINE_FILTER, isDeleted: false };
    if (!isAdmin) filter.userId = new Types.ObjectId(userId);
    const row = await this.anyServiceModel.findOne(filter);
    if (!row) throw new NotFoundException('Service not found');
    return row;
  }

  async getBilling(id: string, userId: string, isAdmin: boolean) {
    const row = await this.billingRow(id, userId, isAdmin);
    const history = await this.subscriptionBilling.history(id);
    return { billing: toSubscriptionBilling(row, isAdmin), history };
  }

  async updatePricing(id: string, dto: any) {
    const row = await this.billingRow(id, '', true);
    const saved = await this.subscriptionBilling.updatePricing(row, dto || {});
    return { billing: toSubscriptionBilling(saved, true) };
  }

  async notifyPayment(id: string, userId: string, dto: any) {
    const row = await this.billingRow(id, userId, false);
    return this.subscriptionBilling.notifyPayment(row, userId, dto || {});
  }

  async confirmPayment(id: string, dto: any) {
    const row = await this.billingRow(id, '', true);
    const saved = await this.subscriptionBilling.confirmPayment(row, dto || {});
    return { billing: toSubscriptionBilling(saved, true) };
  }

  // ── Admin ─────────────────────────────────────────────────

  // Admin subscription actions (Customer Services → Manage). They act on
  // any userservices row — chatbot, agent or automation — since all three
  // share the same status / trialEndDate / isFreeForever fields.
  private async adminRow(id: string) {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Service not found');
    const row = await this.anyServiceModel.findOne({ _id: new Types.ObjectId(id), isDeleted: false }).lean();
    if (!row) throw new NotFoundException('Service not found');
    return row;
  }

  async extendTrial(id: string, days: number): Promise<void> {
    const row = await this.adminRow(id);
    const base = row.trialEndDate && row.trialEndDate > new Date() ? new Date(row.trialEndDate) : new Date();
    base.setDate(base.getDate() + Number(days || 0));
    await this.anyServiceModel.updateOne(
      { _id: row._id },
      { $set: { trialEndDate: base, status: UserServiceStatus.TRIAL }, $unset: { trialReminderSentAt: 1 } },
    );
  }

  async grantFreeForever(id: string): Promise<void> {
    const row = await this.adminRow(id);
    await this.anyServiceModel.updateOne(
      { _id: row._id },
      { $set: { isFreeForever: true, status: UserServiceStatus.ACTIVE, 'plan.monthlyFee': 0 } },
    );
  }

  // Ends the subscription but keeps the row (and a chatbot's knowledge base
  // and conversations) so it shows as cancelled and can be looked back at.
  async cancelAsAdmin(id: string, actorId: string): Promise<void> {
    const row = await this.adminRow(id);
    await this.anyServiceModel.updateOne(
      { _id: row._id },
      { $set: { status: UserServiceStatus.CANCELLED, cancelledAt: new Date(), isFreeForever: false } },
    );
    await this.activityLogsService.record({
      userId: String(row.userId), actorId, actorRole: ActorRole.ADMIN,
      action: ActivityAction.UPDATE, entityType: 'userservice', entityId: id,
      changes: { before: { status: row.status }, after: { status: UserServiceStatus.CANCELLED } },
      description: `Admin cancelled "${row.name}"`,
    });
  }

  // ── Runs ──────────────────────────────────────────────────

  // Called by the Python service when a run finishes (PipelineSecretGuard).
  async recordRun(id: string, cost: number): Promise<void> {
    if (!Types.ObjectId.isValid(id)) return;
    await this.model.updateOne(
      { _id: id, ...PIPELINE_FILTER },
      { $inc: { 'config.totalCost': cost }, $set: { 'config.lastRunAt': new Date() } },
    );
  }

  // Hands one run to the Python job service. The customer's own keys for
  // the providers the catalog service lists in Required API Keys are
  // decrypted here and sent with the job (bring-your-own-key — the Python
  // service holds none). Both directions are signed with PIPELINE_SECRET.
  async runPipeline(id: string, userId: string): Promise<any> {
    const row: any = await this.model.findOne(this.ownFilter(id, userId)).lean();
    if (!row) throw new NotFoundException('Service not found');
    // The document tracker has no "run": it reads each document as it's
    // added and sends reminders on its own.
    if (row.config?.pipelineType === 'document_tracker') {
      throw new BadRequestException('This automation works on its own — add documents in the Documents tab.');
    }
    if (row.config?.pipelineType === 'appointment_reminders') {
      throw new BadRequestException('This automation works on its own — add appointments or link a calendar in the Appointments tab.');
    }
    if (row.config?.pipelineType === 'payment_reminders') {
      throw new BadRequestException('This automation works on its own — add invoices in the Invoices tab.');
    }
    if (!RUNNABLE.includes(row.status)) {
      throw new BadRequestException(row.status === UserServiceStatus.PAST_DUE
        ? 'Your trial has ended — renew to keep running this service.'
        : `This service is ${row.status} — it can't run.`);
    }
    const secret = this.config.get<string>('PIPELINE_SECRET');
    const pythonUrl = this.config.get<string>('PYTHON_SERVICE_URL');
    if (!secret || !pythonUrl) {
      throw new ServiceUnavailableException('Agents and automations are not switched on yet — please try again later.');
    }
    const c = row.config || {};
    const ownerId = String(row.userId);

    const service: any = row.serviceId
      ? await this.serviceModel.findById(row.serviceId).select('pipeline.requiredApiKeys').lean()
      : null;
    // The catalog's required keys, plus the AI provider the customer picked
    // for this service (if not Automatic) — its key must be on file too.
    const aiProvider = c.aiProvider && c.aiProvider !== 'auto' ? c.aiProvider : null;
    const providers: string[] = [...new Set<string>([...(service?.pipeline?.requiredApiKeys || []), ...(aiProvider ? [aiProvider] : [])])];
    const keys: Record<string, string> = {};
    const missing: string[] = [];
    for (const provider of providers) {
      try {
        keys[provider] = await this.apiKeysService.getDecryptedKey(ownerId, provider);
      } catch {
        missing.push(provider);
      }
    }
    if (missing.length) {
      throw new BadRequestException(`Add your ${missing.map((m) => PROVIDER_NAMES[m] || m).join(', ')} key${missing.length > 1 ? 's' : ''} under API Keys to run this.`);
    }

    const runId = `${c.pipelineType}_${ownerId.slice(-8)}_${Date.now()}`;
    await this.pipelineRunsService.create({
      userId: ownerId, runId, moduleType: c.pipelineType, niche: c.niche, agentId: id,
    });

    const payload = {
      job_type: c.pipelineType,
      run_id: runId,
      user_id: ownerId,
      userservice_id: id,
      settings: {
        niche: c.niche || null,
        niche_slug: c.nicheSlug || null,
        custom_prompt: c.useCustomPrompt ? c.customPrompt || null : null,
        enabled_components: c.enabledComponents || [],
        ai_provider: aiProvider,
      },
      keys,
    };

    try {
      // Python accepts the job at once (202) and reports progress back.
      await axios.post(`${pythonUrl.replace(/\/+$/, '')}/jobs/run`, payload, {
        headers: { 'Content-Type': 'application/json', 'x-pipeline-secret': secret },
        timeout: 15000,
      });
    } catch (err: any) {
      const reason = err?.response?.data?.detail || err?.message || 'The job service did not answer';
      await this.pipelineRunsService.fail(runId, `Couldn't start: ${reason}`);
      Sentry.captureException(err, { tags: { tenantUserId: ownerId, userServiceId: id, runId, jobType: c.pipelineType } });
      throw new ServiceUnavailableException(`Couldn't start this run: ${reason}`);
    }

    await this.model.updateOne({ _id: id }, { $set: { 'config.lastRunAt': new Date() }, $inc: { 'config.totalRuns': 1 } });
    return { success: true, runId, message: 'Started. You will be notified when it finishes.' };
  }

  async getLatestRunStatus(id: string, userId: string): Promise<any> {
    try {
      const run = await this.pipelineRunModel
        .findOne({ userId: new Types.ObjectId(userId), agentId: new Types.ObjectId(id) })
        .sort({ createdAt: -1 })
        .lean();
      return run || { status: 'no_runs', message: 'No pipeline runs yet' };
    } catch (err) {
      console.error(`[Pipeline] run-status lookup failed for ${id}: ${err?.message}`);
      return { status: 'no_runs', message: 'No pipeline runs yet' };
    }
  }

  // Runs every service whose schedule is due this minute. Schedule times are
  // stored in UAE time (UTC+4). Each row is claimed atomically for the day
  // (config.lastRunAt) before running, so two replicas never both run it.
  async runScheduledServices(): Promise<{ ran: number; skipped: number }> {
    const now = new Date();
    const currentMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
    const currentDay = String(now.getUTCDay());
    const rows: any[] = await this.model.find({
      ...PIPELINE_FILTER,
      isDeleted: false,
      status: { $in: RUNNABLE },
      'config.paused': { $ne: true },
      'config.schedule.frequency': { $in: ['daily', 'weekly'] },
    }).lean();

    let ran = 0;
    let skipped = 0;
    const startOfTodayUTC = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    for (const row of rows) {
      try {
        const schedule = row.config?.schedule || {};
        const [hourUAE, minute] = String(schedule.time || '08:00').split(':').map(Number);
        const scheduled = ((hourUAE - 4 + 24) % 24) * 60 + minute;
        if (Math.abs(currentMinutes - scheduled) > 1) { skipped++; continue; }
        if (schedule.frequency === 'weekly' && !(schedule.days || ['1']).includes(currentDay)) { skipped++; continue; }

        const claimed = await this.model.findOneAndUpdate(
          { _id: row._id, $or: [{ 'config.lastRunAt': { $exists: false } }, { 'config.lastRunAt': { $lt: startOfTodayUTC } }] },
          { $set: { 'config.lastRunAt': now } },
        );
        if (!claimed) { skipped++; continue; }
        await this.runPipeline(String(row._id), String(row.userId));
        ran++;
      } catch (e) {
        console.error(`[Cron] Failed service ${row._id}: ${e}`);
        Sentry.captureException(e, { tags: { tenantUserId: String(row.userId), userServiceId: String(row._id) } });
        skipped++;
      }
    }
    return { ran, skipped };
  }

  // ── Trials (used by PipelineServicesCron) ─────────────────

  async getExpiringSoon(days: number) {
    const now = new Date();
    return this.model.find({
      ...PIPELINE_FILTER,
      status: UserServiceStatus.TRIAL,
      trialEndDate: { $gte: now, $lte: new Date(now.getTime() + days * 86400000) },
      trialReminderSentAt: { $exists: false },
      isFreeForever: { $ne: true },
      isDeleted: false,
    }).populate('userId', 'name email').lean();
  }

  // True only for the replica whose update set the reminder date.
  async claimReminderSent(id: string): Promise<boolean> {
    const res = await this.model.findOneAndUpdate(
      { _id: id, trialReminderSentAt: { $exists: false } },
      { $set: { trialReminderSentAt: new Date() } },
    );
    return !!res;
  }

  async getExpired() {
    return this.model.find({
      ...PIPELINE_FILTER,
      status: UserServiceStatus.TRIAL,
      trialEndDate: { $lt: new Date() },
      isFreeForever: { $ne: true },
      isDeleted: false,
    }).populate('userId', 'name email').lean();
  }

  // Trial ended unpaid → past_due. True only for the replica that changed it.
  async claimExpire(id: string): Promise<boolean> {
    const res = await this.model.findOneAndUpdate(
      { _id: id, status: UserServiceStatus.TRIAL },
      { $set: { status: UserServiceStatus.PAST_DUE } },
    );
    return !!res;
  }

  // ── Billing summary (dashboard overview) ──────────────────

  async getBillingSummary(userId: string) {
    const uid = new Types.ObjectId(userId);
    const [rows, runs] = await Promise.all([
      this.model.find({ userId: uid, ...PIPELINE_FILTER, isDeleted: false }).populate('serviceId', 'name').lean(),
      this.pipelineRunModel.find({ userId: uid, isDeleted: false }).select('moduleType totalCost').lean(),
    ]);
    const costByType: Record<string, number> = {};
    for (const run of runs as any[]) costByType[run.moduleType || 'unknown'] = (costByType[run.moduleType || 'unknown'] || 0) + (run.totalCost || 0);
    const views = rows.map(toPipelineView);
    return {
      total: (runs as any[]).reduce((sum, r) => sum + (r.totalCost || 0), 0),
      byModule: views.map((v) => ({
        name: v.moduleName,
        moduleType: v.moduleType,
        amount: costByType[v.pipelineType] || 0,
        status: v.status,
        totalRuns: (runs as any[]).filter((r) => r.moduleType === v.pipelineType).length,
      })),
      count: views.length,
      totalRuns: runs.length,
    };
  }

  assertAdmin(role: string) {
    if (role !== 'admin') throw new ForbiddenException('Admins only');
  }
}
