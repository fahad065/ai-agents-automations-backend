import { ForbiddenException } from '@nestjs/common';
import { ChatbotsService } from './chatbots.service';
import { toUserServiceRow } from '../../../test/fixtures/chatbot-row';

// Tests describe bots in the familiar chatbot shape; this turns that into a
// userservices row with the same converter the real migration uses, plus
// the bits of a Mongoose document the service calls (set/save).
function asUserServiceRow(legacy: any) {
  const row: any = toUserServiceRow(legacy, new Map());
  row.userId = legacy.userId;
  row.set = (path: string, value: any) => {
    const keys = path.split('.');
    let node = row;
    for (const k of keys.slice(0, -1)) node = node[k] ??= {};
    node[keys[keys.length - 1]] = value;
  };
  row.save = jest.fn().mockResolvedValue(row);
  return row;
}

// Exercises the real Basic-vs-Pro gating logic on a restaurant-template
// chatbot end to end, using dummy WhatsApp/Instagram credentials (this
// sandbox has no network path to a real Meta app or a live database — see
// backend CLAUDE.md's sandbox-limitation notes — so this drives the actual
// service methods directly against mocked Mongoose models instead of a
// running server, which is the strongest verification available here).
const BOT_ID = '507f1f77bcf86cd799439011';

function makeChatbot(overrides: any = {}) {
  const bot: any = {
    _id: BOT_ID,
    userId: { toString: () => 'owner1' },
    name: 'Sunset Cafe Bot',
    template: 'restaurant',
    status: 'active',
    channels: {
      website: { enabled: true, customColor: '#7c3aed' },
      whatsapp: { enabled: false, phoneNumberId: '', accessToken: '' },
      instagram: { enabled: false, accountId: '', accessToken: '' },
    },
    billing: { tier: 'basic', status: 'trial', trialEndsAt: new Date(Date.now() + 10 * 86400000) },
    ...overrides,
  };
  return asUserServiceRow(bot);
}

function makeService(chatbot: any, userIsVerified = true, opts: { knowledgeBaseModel?: any; hasOpenAiKey?: boolean } = {}) {
  const chatbotModel: any = { findOne: jest.fn().mockReturnValue({ populate: jest.fn().mockResolvedValue(chatbot) }) };
  const knowledgeBaseModel: any = opts.knowledgeBaseModel || {};
  const conversationModel: any = {};
  const userModel: any = {
    findById: jest.fn().mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ auth: { isEmailVerified: userIsVerified } }) }),
    }),
  };
  const apiKeysService: any = {
    getDecryptedKey: opts.hasOpenAiKey
      ? jest.fn().mockResolvedValue('sk-dummy-not-a-real-key')
      : jest.fn().mockRejectedValue(new Error('no key on file')),
  };
  const billingService: any = {};
  const emailService: any = {};
  const servicesService: any = {};
  const activityLogsService: any = { record: jest.fn().mockResolvedValue(undefined) };

  return new ChatbotsService(
    chatbotModel,
    knowledgeBaseModel,
    conversationModel,
    userModel,
    apiKeysService,
    billingService,
    emailService,
    servicesService,
    activityLogsService, { deletePrefix: jest.fn(), deleteKeys: jest.fn(), isConfigured: () => false } as any, {} as any);
}

const KB_ID = '507f1f77bcf86cd799439022';

function makeKnowledgeEntry(overrides: any = {}) {
  const entry: any = {
    _id: KB_ID,
    userserviceId: BOT_ID,
    type: 'faq',
    question: 'What time do you open?',
    answer: 'We open at 9am.',
    ...overrides,
  };
  entry.save = jest.fn().mockResolvedValue(entry);
  return entry;
}

const DUMMY_WHATSAPP = { phoneNumberId: '109876543210987', accessToken: 'DUMMY_WA_ACCESS_TOKEN_123' };
const DUMMY_INSTAGRAM = { accountId: '17841400000000000', accessToken: 'DUMMY_IG_ACCESS_TOKEN_456' };

describe('ChatbotsService — Basic vs Pro tier gating (restaurant bot)', () => {
  describe('Basic tier', () => {
    it('blocks enabling WhatsApp with a clear upgrade error, even with valid-looking dummy credentials', async () => {
      const chatbot = makeChatbot({ billing: { tier: 'basic', status: 'trial' } });
      const service = makeService(chatbot);

      await expect(
        service.update(BOT_ID, 'owner1', {
          channels: { whatsapp: { enabled: true, ...DUMMY_WHATSAPP } },
        }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        service.update(BOT_ID, 'owner1', {
          channels: { whatsapp: { enabled: true, ...DUMMY_WHATSAPP } },
        }),
      ).rejects.toThrow(/Pro plan/);
    });

    it('blocks enabling Instagram the same way', async () => {
      const chatbot = makeChatbot({ billing: { tier: 'basic', status: 'trial' } });
      const service = makeService(chatbot);

      await expect(
        service.update(BOT_ID, 'owner1', {
          channels: { instagram: { enabled: true, ...DUMMY_INSTAGRAM } },
        }),
      ).rejects.toThrow(/Pro plan/);
    });

    it('still allows editing the website channel and other basic fields', async () => {
      const chatbot = makeChatbot({ billing: { tier: 'basic', status: 'trial' } });
      const service = makeService(chatbot);

      const result = await service.update(BOT_ID, 'owner1', {
        persona: 'Warm, upbeat, knows the full menu',
        channels: { website: { enabled: true, customColor: '#ff6b35' } },
      });

      expect(result.persona).toBe('Warm, upbeat, knows the full menu');
      expect(result.channels.website.customColor).toBe('#ff6b35');
      expect(chatbot.save).toHaveBeenCalled();
    });

    it('blocks the Analytics endpoint with a clear upgrade error', async () => {
      const chatbot = makeChatbot({ billing: { tier: 'basic', status: 'trial' } });
      const service = makeService(chatbot);

      await expect(service.getAnalytics(BOT_ID, 'owner1')).rejects.toThrow(/Pro plan/);
    });

    it('blocks going live if the owner has not verified their email', async () => {
      const chatbot = makeChatbot({ status: 'draft', billing: { tier: 'basic', status: 'trial' } });
      const service = makeService(chatbot, /* userIsVerified */ false);

      await expect(
        service.update(BOT_ID, 'owner1', { status: 'active' }),
      ).rejects.toThrow(/verify your email/i);
    });

    it('lets a verified owner take the chatbot live (reads auth.isEmailVerified)', async () => {
      const chatbot = makeChatbot({ status: 'draft', billing: { tier: 'basic', status: 'trial' } });
      const service = makeService(chatbot, /* userIsVerified */ true);

      await expect(service.update(BOT_ID, 'owner1', { status: 'active' })).resolves.toBeDefined();
      expect(chatbot.config.botStatus).toBe('active');
    });
  });

  describe('Pro tier', () => {
    it('allows enabling WhatsApp with dummy credentials and persists them', async () => {
      const chatbot = makeChatbot({ billing: { tier: 'pro', status: 'active' } });
      const service = makeService(chatbot);

      const result = await service.update(BOT_ID, 'owner1', {
        channels: { whatsapp: { enabled: true, ...DUMMY_WHATSAPP } },
      });

      expect(result.channels.whatsapp.enabled).toBe(true);
      expect(result.channels.whatsapp.phoneNumberId).toBe(DUMMY_WHATSAPP.phoneNumberId);
      expect(result.channels.whatsapp.accessToken).toBe(DUMMY_WHATSAPP.accessToken);
    });

    it('allows enabling Instagram with dummy credentials and persists them', async () => {
      const chatbot = makeChatbot({ billing: { tier: 'pro', status: 'active' } });
      const service = makeService(chatbot);

      const result = await service.update(BOT_ID, 'owner1', {
        channels: { instagram: { enabled: true, ...DUMMY_INSTAGRAM } },
      });

      expect(result.channels.instagram.enabled).toBe(true);
      expect(result.channels.instagram.accountId).toBe(DUMMY_INSTAGRAM.accountId);
    });

    it('returns real analytics instead of throwing', async () => {
      const chatbot = makeChatbot({ billing: { tier: 'pro', status: 'active' } });
      const conversationModel: any = {
        find: jest.fn().mockResolvedValue([
          { messages: [{}, {}], status: 'closed', channel: 'website' },
          { messages: [{}, {}, {}], status: 'handoff', channel: 'whatsapp' },
        ]),
      };
      const service = makeService(chatbot);
      // Swap in a conversationModel with real find() data for this one test.
      (service as any).conversationModel = conversationModel;

      const analytics = await service.getAnalytics(BOT_ID, 'owner1');
      expect(analytics.totalConversations).toBe(2);
      expect(analytics.totalMessages).toBe(5);
      expect(analytics.handoffs).toBe(1);
      expect(analytics.byChannel).toEqual({ website: 1, whatsapp: 1, instagram: 0 });
    });
  });

  describe('Custom tier', () => {
    it('is treated the same as Pro for channel gating (only Basic is restricted)', async () => {
      const chatbot = makeChatbot({ billing: { tier: 'custom', status: 'active' } });
      const service = makeService(chatbot);

      const result = await service.update(BOT_ID, 'owner1', {
        channels: { whatsapp: { enabled: true, ...DUMMY_WHATSAPP } },
      });
      expect(result.channels.whatsapp.enabled).toBe(true);
    });
  });
});

// Real KB edit-in-place capability added for the Wok On Fire demo — the
// admin panel used to only support add/delete, so "edit an FAQ answer,
// then immediately ask the widget the same question" (a live demo moment)
// had no clean way to happen. Verifies the actual service method, not just
// that the route exists.
describe('ChatbotsService.updateKnowledge()', () => {
  it('updates an FAQ entry\'s fields and re-embeds it when an OpenAI key is on file', async () => {
    const chatbot = makeChatbot();
    const entry = makeKnowledgeEntry();
    const knowledgeBaseModel: any = { findOne: jest.fn().mockResolvedValue(entry) };
    const service = makeService(chatbot, true, { knowledgeBaseModel, hasOpenAiKey: true });
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ embedding: [0.1, 0.2, 0.3] }] }),
    } as any);

    const result = await service.updateKnowledge(BOT_ID, KB_ID, 'owner1', {
      answer: 'We open at 8am now — hours changed this month.',
    });

    expect(result.answer).toBe('We open at 8am now — hours changed this month.');
    expect(result.question).toBe('What time do you open?'); // untouched field preserved
    expect(result.embedding).toEqual([0.1, 0.2, 0.3]);
    expect(entry.save).toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('still saves the text change even when no OpenAI key is on file (embedding left as-is)', async () => {
    const chatbot = makeChatbot();
    const entry = makeKnowledgeEntry();
    const knowledgeBaseModel: any = { findOne: jest.fn().mockResolvedValue(entry) };
    const service = makeService(chatbot, true, { knowledgeBaseModel, hasOpenAiKey: false });

    const result = await service.updateKnowledge(BOT_ID, KB_ID, 'owner1', {
      answer: 'Updated answer text',
    });

    expect(result.answer).toBe('Updated answer text');
    expect(entry.save).toHaveBeenCalled();
  });

  it('throws NotFoundException for a knowledge entry that does not belong to this chatbot', async () => {
    const chatbot = makeChatbot();
    const knowledgeBaseModel: any = { findOne: jest.fn().mockResolvedValue(null) };
    const service = makeService(chatbot, true, { knowledgeBaseModel });

    await expect(
      service.updateKnowledge(BOT_ID, '507f1f77bcf86cd799439099', 'owner1', { answer: 'x' }),
    ).rejects.toThrow(/not found/i);
  });
});

// Backs the admin chatbot list's type filter dropdown — ?template=X on
// GET /chatbots/admin/all should be one server-side-filtered query, not a
// fetch-all-then-filter-in-JS.
describe('ChatbotsService.findAllAdmin() — template filter', () => {
  function makeAdminListService(bots: any[]) {
    const chainable: any = {
      populate: jest.fn().mockReturnThis(),
      sort: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue(bots),
    };
    const chatbotModel: any = { find: jest.fn().mockReturnValue(chainable) };
    const conversationModel: any = { aggregate: jest.fn().mockResolvedValue([]) };
    const apiKeysService: any = { getUserIdsWithActiveKey: jest.fn().mockResolvedValue(new Set()) };

    const servicesService: any = { findOne: jest.fn().mockResolvedValue({ _id: 'svc-restaurant' }) };
    const service = new ChatbotsService(
      chatbotModel,
      {} as any,
      conversationModel,
      {} as any,
      apiKeysService,
      {} as any,
      {} as any,
      servicesService,
      {} as any, { deletePrefix: jest.fn(), deleteKeys: jest.fn(), isConfigured: () => false } as any, {} as any);
    return { service, chatbotModel };
  }

  it('filters by the template catalog service when a template is given', async () => {
    const { service, chatbotModel } = makeAdminListService([]);
    await service.findAllAdmin('restaurant');
    expect(chatbotModel.find).toHaveBeenCalledWith({ type: 'chatbot', isDeleted: false, serviceId: 'svc-restaurant' });
  });

  it('passes an empty filter (all templates) when none is given', async () => {
    const { service, chatbotModel } = makeAdminListService([]);
    await service.findAllAdmin();
    expect(chatbotModel.find).toHaveBeenCalledWith({ type: 'chatbot', isDeleted: false });
  });
});

// Plan limits on knowledge photos/PDFs (checked before POST /uploads signs).
describe('ChatbotsService — knowledge photo/PDF plan limits', () => {
  function quotaService(used: { image?: number; pdf?: number }, tier = 'basic') {
    const chatbot = makeChatbot({ billing: { tier, status: 'trial', trialEndsAt: new Date(Date.now() + 86400000) } });
    const rows = Object.entries(used).map(([kind, n]) => ({ _id: kind, n }));
    const knowledgeBaseModel: any = { aggregate: jest.fn().mockResolvedValue(rows) };
    return makeService(chatbot, true, { knowledgeBaseModel });
  }

  it('Basic allows 100 photos and 20 PDFs per chatbot', async () => {
    await expect(quotaService({ image: 99 }).assertMediaQuota(BOT_ID, 'owner1', false, 'image')).resolves.toBeUndefined();
    await expect(quotaService({ image: 100 }).assertMediaQuota(BOT_ID, 'owner1', false, 'image')).rejects.toThrow(/allows 100 photos/);
    await expect(quotaService({ pdf: 20 }).assertMediaQuota(BOT_ID, 'owner1', false, 'pdf')).rejects.toThrow(/allows 20 PDFs/);
  });

  it('Pro allows 500 photos', async () => {
    await expect(quotaService({ image: 100 }, 'pro').assertMediaQuota(BOT_ID, 'owner1', false, 'image')).resolves.toBeUndefined();
    await expect(quotaService({ image: 500 }, 'pro').assertMediaQuota(BOT_ID, 'owner1', false, 'image')).rejects.toThrow(/allows 500 photos/);
  });
});
