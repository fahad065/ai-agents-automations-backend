import { knowledgeEmbedText, validateKnowledge } from '../chat/knowledge-format';
import { Injectable, Logger, NotFoundException, ForbiddenException, BadRequestException, } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as crypto from 'crypto';
import {
  CHATBOT_FILTER, ChatbotUserService, ChatbotUserServiceDocument, UserServiceStatus, UserServiceType,
} from '../userservices/schemas/userservice.schema';
import { CHATBOT_FIELD_PATHS, ChatbotView, TEMPLATE_TO_SERVICE_SLUG, toChatbotView } from '../userservices/chatbot-view';
import { KnowledgeBase, KnowledgeBaseDocument } from './schemas/knowledge-base.schema';
import { Conversation, ConversationDocument } from './schemas/conversation.schema';
import { ApiKeysService } from '../api-keys/api-keys.service';
import { ApiKeyProvider } from '../api-keys/schemas/api-key.schema';
import { embeddingProviderFor, getEmbeddingVector, isChatCapableProvider, listChatModels } from '../api-keys/ai-provider.util';
import { BillingService } from '../billing/billing.service';
import { SubscriptionBillingService } from '../billing/subscription-billing.service';
import { EmailService } from '../email/email.service';
import { ServicesService } from '../services/services.service';
import { ActivityLogsService } from '../activity-logs/activity-logs.service';
import { ActivityAction, ActorRole } from '../activity-logs/schemas/activity-log.schema';
import { StorageService } from '../storage/storage.service';
import {
  KnowledgeAttachment,
  MEDIA_TYPES,
  MediaKind,
  cleanFileName,
  mediaFolder,
  planMediaLimits,
} from './knowledge-media';

// Fields the chatbot's own owner is allowed to change via PUT /chatbots/:id.
// Deliberately excludes `billing` and `embedKey` — those are admin-only /
// system-generated and must never be settable by the customer themselves.
const CUSTOMER_EDITABLE_FIELDS = [
  'name',
  'description',
  'persona',
  'bookingUrl',
  'language',
  'status',
  'fallbackMessage',
  'fallbackMessage_ar',
  'humanHandoff',
  'channels',
  'outlets',
  'chatModelConfig',
];

function pickCustomerEditable(dto: any): any {
  const out: any = {};
  for (const key of CUSTOMER_EDITABLE_FIELDS) {
    if (dto[key] !== undefined) out[key] = dto[key];
  }
  return out;
}

@Injectable()
export class ChatbotsService {
  private readonly logger = new Logger(ChatbotsService.name);

  constructor(
    @InjectModel(ChatbotUserService.name) private chatbotModel: Model<ChatbotUserServiceDocument>,
    @InjectModel(KnowledgeBase.name) private knowledgeBaseModel: Model<KnowledgeBaseDocument>,
    @InjectModel(Conversation.name) private conversationModel: Model<ConversationDocument>,
    @InjectModel('User') private userModel: Model<any>,
    private apiKeysService: ApiKeysService,
    private billingService: BillingService,
    private emailService: EmailService,
    private servicesService: ServicesService,
    private activityLogsService: ActivityLogsService,
    private storageService: StorageService,
    private subscriptionBilling: SubscriptionBillingService,
  ) {}

  // Every new chatbot starts a 30-day free trial automatically — no admin
  // step required. If `dto.moduleSlug` is set (the marketing detail page's
  // pricing section passes it), the chatbot inherits that template's tier
  // pricing (`module.pricingTiers`, see backend CLAUDE.md's "Tiered chatbot
  // pricing" section) as its billed rate. `dto.tier` selects which one —
  // only 'basic'/'pro' are ever accepted here since 'custom' is a
  // Contact-Us-only tier with no self-serve purchase flow (the frontend's
  // Custom card is a mailto link, never a POST to this route); anything
  // else defaults to 'basic', the safest/cheapest tier. Omitting moduleSlug
  // entirely keeps the hand-negotiated-deal flow (dashboard's own
  // "+ New Chatbot" modal): admin sets pricing/tier later via PUT /:id/pricing.
  async create(userId: string, dto: any, actor?: { id: string; role: 'user' | 'admin' }): Promise<ChatbotView> {
    const { moduleSlug, tier: requestedTier, template, ...rest } = dto;

    // Every chatbot is a subscription to a real catalog service (no blank
    // "custom" bots): the marketing page / Browse Services send moduleSlug,
    // the admin's "build for a client" form sends template.
    const slug = moduleSlug || (template ? TEMPLATE_TO_SERVICE_SLUG[template] : undefined);
    if (!slug) throw new BadRequestException('Choose which chatbot service to start.');
    let service: any;
    try {
      service = await this.servicesService.findOne(slug);
    } catch {
      throw new BadRequestException('That chatbot service does not exist.');
    }
    if (service.type !== 'chatbot') throw new BadRequestException('That service is not a chatbot.');

    const wanted = requestedTier === 'pro' ? 'pro' : 'basic';
    const tierPricing = service.pricing?.tiers?.find((t: any) => t.key === wanted);
    const trialEndDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    const settings: Record<string, any> = {};
    for (const key of Object.keys(pickCustomerEditable(rest))) {
      if (key === 'name' || key === 'status') continue;
      settings[CHATBOT_FIELD_PATHS[key].replace('config.', '')] = rest[key];
    }

    const created = await this.chatbotModel.create({
      userId: new Types.ObjectId(userId),
      type: UserServiceType.CHATBOT,
      serviceId: service._id,
      name: (rest.name || '').trim() || service.name,
      status: UserServiceStatus.TRIAL,
      trialEndDate,
      plan: {
        tier: tierPricing ? wanted : 'basic',
        monthlyFee: tierPricing?.monthly ?? service.pricing?.monthly ?? 0,
        setupFee: 0,
        currency: 'USD',
      },
      config: { ...settings, embedKey: crypto.randomBytes(16).toString('hex') },
    });
    const chatbot = toChatbotView({ ...created.toObject(), serviceId: { _id: service._id, slug } });
    const billing = { trialEndsAt: trialEndDate };

    try {
      const user = await this.userModel.findById(userId).lean();
      if (user) {
        await this.emailService.sendTrialStartedEmail(
          { name: (user as any).name, email: (user as any).email },
          { moduleName: chatbot.name, trialEndDate: billing.trialEndsAt },
        );
        // Setup-guide email always goes to the bot's actual owner, not the
        // caller — matters when an admin creates this chatbot on a client's
        // behalf (see the isAdmin flow), where the caller and owner differ.
        await this.emailService.sendChatbotSetupGuideEmail(
          { name: (user as any).name, email: (user as any).email },
          { chatbotName: chatbot.name },
        );
      }
    } catch (err) {
      this.logger.warn(`create() onboarding email(s) failed for chatbot=${chatbot._id}: ${err?.message}`);
    }

    await this.activityLogsService.record({
      userId, actorId: actor?.id || userId,
      actorRole: actor?.role === 'admin' ? ActorRole.ADMIN : ActorRole.USER,
      action: ActivityAction.CREATE, entityType: 'chatbot', entityId: (chatbot._id as Types.ObjectId).toString(),
      changes: { after: { name: chatbot.name, template: chatbot.template } },
      description: `Chatbot "${chatbot.name}" created`,
    });

    return chatbot;
  }

  // Template key → service id, for the dashboard's ?template= filters.
  private async serviceIdForTemplate(template?: string): Promise<Types.ObjectId | null> {
    const slug = template ? TEMPLATE_TO_SERVICE_SLUG[template] : undefined;
    if (!slug) return null;
    try {
      return (await this.servicesService.findOne(slug))._id as Types.ObjectId;
    } catch {
      return null;
    }
  }

  async findAllByUser(userId: string, template?: string): Promise<ChatbotView[]> {
    const filter: any = { ...CHATBOT_FILTER, userId: new Types.ObjectId(userId), isDeleted: false };
    if (template) filter.serviceId = await this.serviceIdForTemplate(template);
    const rows = await this.chatbotModel.find(filter).populate('serviceId', 'slug').sort({ createdAt: -1 }).lean();
    return rows.map((r) => toChatbotView(r));
  }

  async findOneView(id: string, userId: string, isAdmin = false): Promise<ChatbotView> {
    return toChatbotView(await this.findOne(id, userId, isAdmin), isAdmin);
  }

  // isAdmin bypasses the ownership check — lets an admin view/manage a
  // client's chatbot through the same routes the client themselves uses
  // (onboarding a client after a deal closes, or helping with support),
  // without duplicating every method for an admin-only variant.
  async findOne(id: string, userId: string, isAdmin = false): Promise<ChatbotUserServiceDocument> {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Chatbot not found');
    const chatbot = await this.chatbotModel.findOne({ _id: id, ...CHATBOT_FILTER, isDeleted: false }).populate('serviceId', 'slug');
    if (!chatbot) throw new NotFoundException('Chatbot not found');
    if (!isAdmin && chatbot.userId.toString() !== userId) throw new ForbiddenException('Access denied');
    return chatbot;
  }

  // Admin-only lookup — no ownership check. Only ever call this from a route
  // that has already verified req.user.role === 'admin'.
  async findOneAdmin(id: string): Promise<ChatbotUserServiceDocument> {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Chatbot not found');
    const chatbot = await this.chatbotModel.findOne({ _id: id, ...CHATBOT_FILTER, isDeleted: false }).populate('serviceId', 'slug');
    if (!chatbot) throw new NotFoundException('Chatbot not found');
    return chatbot;
  }

  // Admin-only — every customer's chatbot, with owner name/email populated
  // so admin can tell whose bot they're pricing. Also computes a
  // "needs setup" flag per bot — see the onboarding model in CLAUDE.md
  // (client is hands-off, admin does WhatsApp/Instagram/OpenAI-key setup):
  // this is the queue view for that, so an admin managing many clients
  // doesn't have to remember or dig through each bot's tabs to see who's
  // still waiting. Flags are:
  //   - noOpenAiKey: bot owner has no active OpenAI key on file at all
  //   - whatsappPending: owner enabled WhatsApp but never got credentials
  //   - instagramPending: same, for Instagram
  // Batched into 2 queries total (bots + one api-key existence check),
  // not one per bot, so this stays cheap as the list grows.
  async findAllAdmin(template?: string): Promise<any[]> {
    const filter: any = { ...CHATBOT_FILTER, isDeleted: false };
    if (template) filter.serviceId = await this.serviceIdForTemplate(template);
    const rows = await this.chatbotModel
      .find(filter)
      .populate('userId', 'name email')
      .populate('serviceId', 'slug')
      .sort({ createdAt: -1 })
      .lean();
    const bots: any[] = rows.map((r) => toChatbotView(r, true));

    const ownerIds = [...new Set(
      bots.map((b) => (b.userId as any)?._id?.toString()).filter(Boolean),
    )];

    // "Needs setup" has to reflect whichever provider each bot is actually
    // configured for (chatModelConfig defaults to OpenAI, but may be
    // Anthropic/Gemini) — not a blanket OpenAI check.
    // A bot fully set up on Claude should never show as "needs setup" just
    // because its owner has no OpenAI key.
    const providersInUse = [...new Set(
      bots.flatMap((b: any) => [
        b.chatModelConfig?.provider || ApiKeyProvider.OPENAI,
      ]),
    )] as ApiKeyProvider[];
    const keysByProvider = new Map<ApiKeyProvider, Set<string>>();
    await Promise.all(
      providersInUse.map(async (provider) => {
        keysByProvider.set(provider, await this.apiKeysService.getUserIdsWithActiveKey(ownerIds, provider));
      }),
    );

    // Per-tenant usage — message volume, not just global aggregate stats.
    // Two aggregate queries across the whole Conversation collection
    // (grouped by chatbotId), not one query per bot — same "batched, not
    // N+1" rule getUserIdsWithActiveKey already follows above, so this
    // list stays a fixed number of queries regardless of how many
    // chatbots exist.
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [allTimeStats, recentStats] = await Promise.all([
      this.conversationModel.aggregate([
        {
          $group: {
            _id: '$userserviceId',
            totalConversations: { $sum: 1 },
            totalMessages: { $sum: { $size: { $ifNull: ['$messages', []] } } },
          },
        },
      ]),
      this.conversationModel.aggregate([
        { $match: { createdAt: { $gte: thirtyDaysAgo } } },
        {
          $group: {
            _id: '$userserviceId',
            conversations30d: { $sum: 1 },
            messages30d: { $sum: { $size: { $ifNull: ['$messages', []] } } },
          },
        },
      ]),
    ]);
    const allTimeByBot = new Map(allTimeStats.map((s) => [String(s._id), s]));
    const recentByBot = new Map(recentStats.map((s) => [String(s._id), s]));

    return bots.map((b: any) => {
      const ownerId = (b.userId as any)?._id?.toString();
      const botId = String(b._id);
      const chatProvider = b.chatModelConfig?.provider || ApiKeyProvider.OPENAI;
      // Field name kept as noOpenAiKey for frontend compatibility — it means
      // "no key on file for this bot's AI provider" (one provider covers
      // both replies and knowledge-base embeddings).
      const noOpenAiKey = !ownerId || !keysByProvider.get(chatProvider)?.has(ownerId);
      const whatsappPending = !!b.channels?.whatsapp?.enabled && !b.channels?.whatsapp?.phoneNumberId;
      const instagramPending = !!b.channels?.instagram?.enabled && !b.channels?.instagram?.accountId;
      const allTime = allTimeByBot.get(botId);
      const recent = recentByBot.get(botId);
      return {
        ...b,
        setupFlags: { noOpenAiKey, whatsappPending, instagramPending },
        needsSetup: noOpenAiKey || whatsappPending || instagramPending,
        usage: {
          totalConversations: allTime?.totalConversations || 0,
          totalMessages: allTime?.totalMessages || 0,
          conversations30d: recent?.conversations30d || 0,
          messages30d: recent?.messages30d || 0,
        },
      };
    });
  }

  // One plan, everything included — same story as agents/automations. No
  // per-tier channel gating: once subscribed, a chatbot owner can enable
  // website/WhatsApp/Instagram freely.
  async update(id: string, userId: string, dto: any, isAdmin = false): Promise<ChatbotView> {
    const chatbot = await this.findOne(id, userId, isAdmin);
    const changes = pickCustomerEditable(dto);
    const embeddingBefore = embeddingProviderFor(chatbot.config.chatModelConfig?.provider || ApiKeyProvider.OPENAI);

    // Setup/exploration stays open to an unverified account — only going
    // live is gated. Deliberately not a full account lock/deadline: that
    // would punish anyone still mid-setup for a slow inbox, and the
    // verification link itself already expires in 24h (see
    // AuthService.register()) with a one-click resend, so there's already
    // a natural forcing function without adding a second one here.
    if (changes.status === 'active' && chatbot.config.botStatus !== 'active') {
      const owner = await this.userModel.findById(chatbot.userId).select('auth.isEmailVerified').lean();
      if (!owner || !(owner as any).auth?.isEmailVerified) {
        throw new BadRequestException(
          isAdmin
            ? 'This chatbot\'s owner needs to verify their email before it can go live.'
            : 'Verify your email before making this chatbot live.',
        );
      }
    }

    // Tier gate — WhatsApp/Instagram are Pro+ features (see backend
    // CLAUDE.md's "Tiered chatbot pricing"). The config page's UI already
    // replaces these toggles with a locked upgrade prompt on Basic, so this
    // is defense-in-depth against a direct API call bypassing that, not
    // the primary UX — hence a clear error rather than a silent strip.
    if (chatbot.plan?.tier === 'basic') {
      if (changes.channels?.whatsapp?.enabled === true) {
        throw new ForbiddenException('WhatsApp integration requires the Pro plan. Upgrade to enable it.');
      }
      if (changes.channels?.instagram?.enabled === true) {
        throw new ForbiddenException('Instagram integration requires the Pro plan. Upgrade to enable it.');
      }
    }

    for (const [key, value] of Object.entries(changes)) chatbot.set(CHATBOT_FIELD_PATHS[key], value);
    // Every bot gets its own random webhook verify token per Meta channel,
    // so the handshake can't be completed by anyone who just guesses a URL.
    for (const ch of ['whatsapp', 'instagram'] as const) {
      const cfg: any = chatbot.config.channels?.[ch];
      if (cfg && !cfg.verifyToken) cfg.verifyToken = crypto.randomBytes(16).toString('hex');
    }
    const saved = await chatbot.save();

    // Switching provider changes the embedding space: vectors from the old
    // provider can't be compared with the new one's, so re-embed the
    // knowledge base in the background (entries left without a vector are
    // still found by word matching meanwhile).
    const embeddingAfter = embeddingProviderFor(saved.config.chatModelConfig?.provider || ApiKeyProvider.OPENAI);
    if (embeddingAfter !== embeddingBefore) {
      this.reembedKnowledge(saved).catch((err) =>
        this.logger.warn(`Re-embedding knowledge for ${saved._id} failed: ${err?.message || err}`),
      );
    }

    // `changes` can include `channels` (plaintext WhatsApp/Instagram access
    // tokens — never encrypted the way ApiKey.encryptedKey is). Logging the
    // field *names* that changed, never their values, is enough to be
    // useful and keeps no secret anywhere near activity_logs (see
    // ai/rules.md #10 — the caller picks exactly what's safe to log).
    await this.activityLogsService.record({
      userId: chatbot.userId.toString(), actorId: userId,
      actorRole: isAdmin ? ActorRole.ADMIN : ActorRole.USER,
      action: ActivityAction.UPDATE, entityType: 'chatbot', entityId: (chatbot._id as Types.ObjectId).toString(),
      changes: { after: { fieldsChanged: Object.keys(changes) } },
      description: `Chatbot "${chatbot.name}" updated (${Object.keys(changes).join(', ')})`,
    });

    return toChatbotView(saved, isAdmin);
  }

  async delete(id: string, userId: string, isAdmin = false): Promise<{ message: string }> {
    const chatbot = await this.findOne(id, userId, isAdmin);
    const chatbotId = chatbot._id as Types.ObjectId;
    const template = toChatbotView(chatbot).template;
    await Promise.all([
      this.chatbotModel.deleteOne({ _id: chatbotId, ...CHATBOT_FILTER }),
      this.knowledgeBaseModel.deleteMany({ userserviceId: chatbotId }),
      this.conversationModel.deleteMany({ userserviceId: chatbotId }),
    ]);
    await this.storageService.deletePrefix('public', `chatbots/${chatbotId.toString()}/`);

    await this.activityLogsService.record({
      userId: chatbot.userId.toString(), actorId: userId,
      actorRole: isAdmin ? ActorRole.ADMIN : ActorRole.USER,
      action: ActivityAction.DELETE, entityType: 'chatbot', entityId: chatbotId.toString(),
      changes: { before: { name: chatbot.name, template } },
      description: `Chatbot "${chatbot.name}" deleted`,
    });

    return { message: 'Chatbot deleted' };
  }

  // Embeds with the provider the bot is set to (its one AI provider) and the
  // owner's BYOK key for it — never the caller's key, so an admin embedding
  // knowledge on a client's behalf still bills the client. No platform-wide
  // fallback. null means no embedding: an Anthropic bot (no embeddings API)
  // or no key on file; the entry is then found by word matching.
  private async resolveEmbedding(chatbot: ChatbotUserServiceDocument, text: string): Promise<number[] | null> {
    const provider = embeddingProviderFor(chatbot.config.chatModelConfig?.provider || ApiKeyProvider.OPENAI);
    if (!provider) return null;
    let apiKey: string;
    try {
      apiKey = await this.apiKeysService.getDecryptedKey(chatbot.userId.toString(), provider);
    } catch {
      return null;
    }
    return getEmbeddingVector({ provider, apiKey, text });
  }

  private async reembedKnowledge(chatbot: ChatbotUserServiceDocument): Promise<void> {
    const entries = await this.knowledgeBaseModel.find({ userserviceId: chatbot._id });
    for (const entry of entries) {
      const text = knowledgeEmbedText(entry as any);
      let vector: number[] | null = null;
      try {
        vector = text ? await this.resolveEmbedding(chatbot, text) : null;
      } catch {
        vector = null;
      }
      await this.knowledgeBaseModel.updateOne({ _id: entry._id }, { $set: { embedding: vector || [] } });
    }
  }

  // Chat models the bot owner's key can use for a provider, for the model
  // picker on the Overview tab. "auto" is always offered by the frontend.
  async listModels(id: string, userId: string, provider: string, isAdmin = false) {
    const chatbot = await this.findOne(id, userId, isAdmin);
    if (!isChatCapableProvider(provider as ApiKeyProvider)) throw new BadRequestException('Unknown AI provider.');
    let apiKey: string;
    try {
      apiKey = await this.apiKeysService.getDecryptedKey(chatbot.userId.toString(), provider);
    } catch {
      return { provider, keyMissing: true, models: [] };
    }
    try {
      return { provider, keyMissing: false, models: await listChatModels(provider as ApiKeyProvider, apiKey) };
    } catch (err: any) {
      this.logger.warn(`Listing ${provider} models failed: ${err?.message || err}`);
      return { provider, keyMissing: false, models: [], error: 'Could not load models from the provider — check the API key.' };
    }
  }

  async addKnowledge(chatbotId: string, userId: string, dto: any, isAdmin = false): Promise<KnowledgeBaseDocument> {
    // Verify ownership (or admin access)
    const chatbot = await this.findOne(chatbotId, userId, isAdmin);

    const fields: Record<string, any> = pickKnowledgeFields(dto);
    if (dto?.attachments !== undefined) {
      fields.attachments = await this.resolveAttachments(chatbot, dto.attachments, [], null);
    }
    const invalid = validateKnowledge(fields);
    if (invalid) throw new BadRequestException(invalid);

    let embedding: number[] = [];

    try {
      // Always embeds with the bot OWNER's key + configured provider (BYOK)
      // — an admin adding knowledge on a client's behalf still bills the
      // client's own key, never a platform-wide fallback.
      const textToEmbed = knowledgeEmbedText(fields);

      if (textToEmbed) {
        const vector = await this.resolveEmbedding(chatbot, textToEmbed);
        if (!vector) throw new Error('No API key available for embedding provider');
        embedding = vector;
      }
    } catch (err) {
      // No API key or embedding failed — store without embedding
      this.logger.warn(`addKnowledge() embedding skipped for chatbot=${chatbotId}: ${err?.message}`);
      embedding = [];
    }

    const entry = await this.knowledgeBaseModel.create({
      ...fields,
      userserviceId: new Types.ObjectId(chatbotId),
      embedding,
    });

    await this.activityLogsService.record({
      userId: chatbot.userId.toString(), actorId: userId,
      actorRole: isAdmin ? ActorRole.ADMIN : ActorRole.USER,
      action: ActivityAction.CREATE, entityType: 'knowledge_base', entityId: (entry._id as Types.ObjectId).toString(),
      changes: { after: { type: dto.type } },
      description: `Knowledge base entry added to "${chatbot.name}"`,
    });

    return entry;
  }

  // Edits an existing entry in place and re-embeds it, since the text
  // changed — same BYOK key resolution as addKnowledge (the bot owner's
  // key, never the caller's, so an admin editing a client's entry still
  // bills the client, not themselves). Added specifically so a knowledge
  // update can be demoed live (edit -> ask the widget the same question ->
  // see the new answer) instead of the previous delete-then-recreate
  // workaround, which had no edit route at all.
  async updateKnowledge(
    chatbotId: string,
    knowledgeId: string,
    userId: string,
    dto: any,
    isAdmin = false,
  ): Promise<KnowledgeBaseDocument> {
    const chatbot = await this.findOne(chatbotId, userId, isAdmin);

    const entry = await this.knowledgeBaseModel.findOne({
      _id: new Types.ObjectId(knowledgeId),
      userserviceId: new Types.ObjectId(chatbotId),
    });
    if (!entry) throw new NotFoundException('Knowledge entry not found');

    const changes = pickKnowledgeFields(dto);
    for (const [key, value] of Object.entries(changes)) (entry as any)[key] = value;
    let removedKeys: string[] = [];
    if (dto?.attachments !== undefined) {
      const before = ((entry.attachments || []) as any[]).map((a) => (a.toObject ? a.toObject() : a)) as KnowledgeAttachment[];
      const next = await this.resolveAttachments(chatbot, dto.attachments, before, entry._id as Types.ObjectId);
      removedKeys = before.map((a) => a.key).filter((k) => !next.some((n) => n.key === k));
      entry.set('attachments', next);
    }
    const invalid = validateKnowledge(entry);
    if (invalid) throw new BadRequestException(invalid);

    try {
      const textToEmbed = knowledgeEmbedText(entry);
      if (textToEmbed) {
        const vector = await this.resolveEmbedding(chatbot, textToEmbed);
        if (!vector) throw new Error('No API key available for embedding provider');
        entry.embedding = vector;
      }
    } catch (err) {
      this.logger.warn(`updateKnowledge() re-embedding skipped for chatbot=${chatbotId}: ${err?.message}`);
    }

    const saved = await entry.save();
    await this.storageService.deleteKeys('public', removedKeys);

    await this.activityLogsService.record({
      userId: chatbot.userId.toString(), actorId: userId,
      actorRole: isAdmin ? ActorRole.ADMIN : ActorRole.USER,
      action: ActivityAction.UPDATE, entityType: 'knowledge_base', entityId: (entry._id as Types.ObjectId).toString(),
      changes: { after: { fieldsChanged: Object.keys(dto) } },
      description: `Knowledge base entry updated on "${chatbot.name}"`,
    });

    return saved;
  }

  // Photos/PDFs already attached across this bot's knowledge base.
  private async mediaCounts(chatbotId: Types.ObjectId | string, excludeEntry?: Types.ObjectId | null): Promise<Record<MediaKind, number>> {
    const match: any = { userserviceId: new Types.ObjectId(chatbotId.toString()) };
    if (excludeEntry) match._id = { $ne: excludeEntry };
    const rows = await this.knowledgeBaseModel.aggregate([
      { $match: match },
      { $unwind: '$attachments' },
      { $group: { _id: '$attachments.kind', n: { $sum: 1 } } },
    ]);
    const out: Record<MediaKind, number> = { image: 0, pdf: 0 };
    for (const r of rows) if (r._id in out) out[r._id as MediaKind] = r.n;
    return out;
  }

  async knowledgeMediaUsage(chatbotId: string, userId: string, isAdmin = false) {
    const chatbot = await this.findOne(chatbotId, userId, isAdmin);
    return {
      enabled: this.storageService.isConfigured('public'),
      used: await this.mediaCounts(chatbot._id as Types.ObjectId),
      limits: planMediaLimits(chatbot.plan?.tier),
      perEntry: { image: MEDIA_TYPES.image.perEntry, pdf: MEDIA_TYPES.pdf.perEntry },
      maxBytes: { image: MEDIA_TYPES.image.maxBytes, pdf: MEDIA_TYPES.pdf.maxBytes },
    };
  }

  // Called by the uploads service before signing a knowledge photo/PDF.
  async assertMediaQuota(chatbotId: string, userId: string, isAdmin: boolean, kind: MediaKind): Promise<void> {
    const chatbot = await this.findOne(chatbotId, userId, isAdmin);
    const limit = planMediaLimits(chatbot.plan?.tier)[kind];
    const used = (await this.mediaCounts(chatbot._id as Types.ObjectId))[kind];
    if (used >= limit) throw new BadRequestException(this.limitMessage(kind, limit));
  }

  private limitMessage(kind: MediaKind, limit: number): string {
    return `Your plan allows ${limit} ${kind === 'image' ? 'photos' : 'PDFs'} per chatbot. Remove some, or upgrade for more.`;
  }

  // Turns what the browser sends ({key, name}) into stored attachments:
  // keys must belong to this bot and (unless already on the entry) exist in
  // storage with an allowed type and size; per-entry and plan limits apply.
  private async resolveAttachments(
    chatbot: any,
    incoming: any,
    existing: KnowledgeAttachment[],
    entryId: Types.ObjectId | null,
  ): Promise<KnowledgeAttachment[]> {
    if (!Array.isArray(incoming)) throw new BadRequestException('attachments must be a list');
    const chatbotId = (chatbot._id as Types.ObjectId).toString();
    const prefix = mediaFolder(chatbotId);
    const out: KnowledgeAttachment[] = [];
    for (const item of incoming) {
      const key = String(item?.key || '');
      if (!key.startsWith(prefix) || key.includes('..') || out.some((a) => a.key === key)) {
        throw new BadRequestException('Invalid attachment');
      }
      const known = existing.find((a) => a.key === key);
      if (known) {
        out.push({ ...known, name: item?.name ? cleanFileName(item.name) : known.name });
        continue;
      }
      if (!this.storageService.isConfigured('public')) throw new BadRequestException('Photo and PDF uploads are not set up on this server yet.');
      const stat = await this.storageService.stat('public', key);
      if (!stat) throw new BadRequestException('An uploaded file was not found — please upload it again');
      const contentType = (stat.contentType || '').toLowerCase();
      const kind = (Object.keys(MEDIA_TYPES) as MediaKind[]).find((k) => MEDIA_TYPES[k].types[contentType]);
      if (!kind || stat.size > MEDIA_TYPES[kind].maxBytes) throw new BadRequestException('Unsupported file');
      out.push({ kind, key, url: this.storageService.publicUrl(key), name: cleanFileName(item?.name), size: stat.size, contentType });
    }
    const limits = planMediaLimits(chatbot.plan?.tier);
    const others = await this.mediaCounts(chatbot._id as Types.ObjectId, entryId);
    for (const kind of Object.keys(MEDIA_TYPES) as MediaKind[]) {
      const n = out.filter((a) => a.kind === kind).length;
      if (n > MEDIA_TYPES[kind].perEntry) {
        throw new BadRequestException(kind === 'image' ? `Up to ${MEDIA_TYPES.image.perEntry} photos per entry` : 'One PDF per entry');
      }
      if (others[kind] + n > limits[kind]) throw new BadRequestException(this.limitMessage(kind, limits[kind]));
    }
    return out;
  }

  async listKnowledge(chatbotId: string, userId: string, isAdmin = false): Promise<KnowledgeBaseDocument[]> {
    await this.findOne(chatbotId, userId, isAdmin);
    return this.knowledgeBaseModel
      .find({ userserviceId: new Types.ObjectId(chatbotId) })
      .select('-embedding')
      .sort({ createdAt: -1 });
  }

  async deleteKnowledge(chatbotId: string, knowledgeId: string, userId: string, isAdmin = false): Promise<{ message: string }> {
    const chatbot = await this.findOne(chatbotId, userId, isAdmin);
    const result = await this.knowledgeBaseModel.findOneAndDelete({
      _id: new Types.ObjectId(knowledgeId),
      userserviceId: new Types.ObjectId(chatbotId),
    });
    if (!result) throw new NotFoundException('Knowledge entry not found');
    await this.storageService.deleteKeys('public', (result.attachments || []).map((a) => a.key));

    await this.activityLogsService.record({
      userId: chatbot.userId.toString(), actorId: userId,
      actorRole: isAdmin ? ActorRole.ADMIN : ActorRole.USER,
      action: ActivityAction.DELETE, entityType: 'knowledge_base', entityId: knowledgeId,
      changes: { before: { type: result.type } },
      description: `Knowledge base entry removed from "${chatbot.name}"`,
    });

    return { message: 'Knowledge entry deleted' };
  }

  async getConversations(chatbotId: string, userId: string, limit = 20, isAdmin = false): Promise<ConversationDocument[]> {
    await this.findOne(chatbotId, userId, isAdmin);
    return this.conversationModel
      .find({ userserviceId: new Types.ObjectId(chatbotId) })
      .sort({ createdAt: -1 })
      .limit(Number(limit));
  }

  async getAnalytics(chatbotId: string, userId: string, isAdmin = false): Promise<any> {
    const chatbot = await this.findOne(chatbotId, userId, isAdmin);

    // Analytics is a Pro+ feature — the config page hides this tab entirely
    // for Basic, this is the server-side backstop for a direct API call.
    if (chatbot.plan?.tier === 'basic') {
      throw new ForbiddenException('Analytics requires the Pro plan. Upgrade to unlock it.');
    }

    const conversations = await this.conversationModel.find({
      userserviceId: new Types.ObjectId(chatbotId),
    });

    const totalConversations = conversations.length;
    const totalMessages = conversations.reduce((sum, c) => sum + c.messages.length, 0);
    const avgMessagesPerConversation = totalConversations
      ? Math.round((totalMessages / totalConversations) * 10) / 10
      : 0;
    const handoffs = conversations.filter((c) => c.status === 'handoff').length;

    const byChannel: Record<string, number> = { website: 0, whatsapp: 0, instagram: 0 };
    for (const c of conversations) {
      byChannel[c.channel] = (byChannel[c.channel] || 0) + 1;
    }

    return {
      totalConversations,
      totalMessages,
      avgMessagesPerConversation,
      handoffs,
      byChannel,
    };
  }

  // A single self-closing <script> tag with only data-* attributes — no
  // inline JS body, no object literal, no curly braces at all. That's
  // deliberate: a customer pastes this exactly as copied into their site's
  // <head>, and because there's no text content for the tag to carry, it's
  // valid as-is in plain HTML *and* as a literal JSX/Vue-template element —
  // the previous `<script>window.LMChatbot = {...}</script>` form needed
  // dangerouslySetInnerHTML (or an equivalent) to paste into a Next.js/
  // React/Vue codebase, since those frameworks don't execute inline
  // <script> text the way a browser parsing raw HTML does. color/botName
  // are included only as an instant-paint fallback before the widget's own
  // live-config fetch (GET /chat/:embedKey/config) resolves — embedKey and
  // the script's own src are the only two values this snippet must carry.
  async getEmbedCode(chatbotId: string, userId: string, isAdmin = false): Promise<{ embedCode: string }> {
    const chatbot = await this.findOne(chatbotId, userId, isAdmin);
    const color = chatbot.config.channels?.website?.customColor || '#7c3aed';
    const frontendUrl = process.env.FRONTEND_URL || 'https://www.logicmate.io';
    const backendUrl = process.env.PUBLIC_API_URL || process.env.BACKEND_URL || 'https://www.logicmate.io';
    const apiUrl = `${backendUrl.replace(/\/$/, '')}/api/v1`;
    const embedCode = `<!-- LogicMate Chatbot Widget — paste exactly as copied into your site's <head>. Works as-is on any platform, including Next.js/React/Vue. -->
<script
  src="${frontendUrl}/chatbot-widget.js"
  data-embed-key="${chatbot.config.embedKey}"
  data-api-url="${apiUrl}"
  data-color="${color}"
  async
></script>`;
    return { embedCode };
  }

  // ── Pricing & billing (admin-set, manual bank-transfer payment) ────────

  // Billing is shared with agents/automations (SubscriptionBillingService);
  // these keep the chatbot routes and return the chatbot view.
  async updatePricing(
    id: string,
    dto: { setupFee?: number; monthlyFee?: number; currency?: string; trialEndsAt?: string; notes?: string; tier?: 'basic' | 'pro' | 'custom' },
  ): Promise<ChatbotView> {
    const chatbot = await this.findOneAdmin(id);
    return toChatbotView(await this.subscriptionBilling.updatePricing(chatbot as any, dto), true);
  }

  async notifyPayment(
    chatbotId: string,
    userId: string,
    dto: { kind: 'setup' | 'monthly' | 'upgrade'; transactionRef: string; notes?: string },
  ): Promise<{ ok: true }> {
    const chatbot = await this.findOne(chatbotId, userId);
    return this.subscriptionBilling.notifyPayment(chatbot as any, userId, dto);
  }

  async confirmPayment(
    id: string,
    dto: { kind: 'setup' | 'monthly' | 'upgrade'; billingRecordId?: string },
  ): Promise<ChatbotView> {
    const chatbot = await this.findOneAdmin(id);
    return toChatbotView(await this.subscriptionBilling.confirmPayment(chatbot as any, dto), true);
  }

  async getBillingHistory(chatbotId: string, userId: string, isAdmin: boolean) {
    const chatbot = isAdmin ? await this.findOneAdmin(chatbotId) : await this.findOne(chatbotId, userId);
    const history = await this.billingService.findByUserService(chatbotId);
    return { billing: toChatbotView(chatbot, isAdmin).billing, history };
  }
}

// Only these fields are writable on a knowledge entry (chatbotId/embedding
// are set by the server). `type` may change between faq and text on edit.
function pickKnowledgeFields(dto: any) {
  const out: Record<string, any> = {};
  if (dto?.type !== undefined) {
    if (!['faq', 'text', 'url'].includes(dto.type)) throw new BadRequestException('Unknown entry type');
    out.type = dto.type;
  }
  for (const key of ['question', 'answer', 'content', 'sourceUrl', 'linkLabel']) {
    if (dto?.[key] !== undefined) out[key] = typeof dto[key] === 'string' ? dto[key].trim() : dto[key];
  }
  return out;
}
