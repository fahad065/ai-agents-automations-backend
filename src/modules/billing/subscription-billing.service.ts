import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { BillingService, PaymentKind } from './billing.service';
import { BillingStatus, BillingType } from './schemas/billing.schema';
import { EmailService } from '../email/email.service';
import { escapeHtml } from '../email/escape-html';
import { ServicesService } from '../services/services.service';
import {
  UserService, UserServiceDocument, UserServiceStatus, UserServiceType,
} from '../userservices/schemas/userservice.schema';

export type { PaymentKind };

// What every subscription's Billing tab reads (chatbots, agents and
// automations alike). Field names match the chatbot view's `billing`.
export interface SubscriptionBilling {
  tier: 'basic' | 'pro' | 'custom';
  monthlyFee: number;
  setupFee: number;
  currency: string;
  status: string;
  trialEndsAt?: Date;
  nextBillingDate?: Date;
  isFreeForever: boolean;
  notes?: string;
}

export function toSubscriptionBilling(row: any, isAdmin = false): SubscriptionBilling {
  return {
    tier: row.plan?.tier || 'basic',
    monthlyFee: row.plan?.monthlyFee || 0,
    setupFee: row.plan?.setupFee || 0,
    currency: row.plan?.currency || 'USD',
    status: row.status || 'trial',
    trialEndsAt: row.trialEndDate,
    nextBillingDate: row.nextRenewalDate,
    isFreeForever: !!row.isFreeForever,
    ...(isAdmin && { notes: row.adminNotes }),
  };
}

const KIND_LABEL: Record<PaymentKind, string> = {
  setup: 'Setup fee',
  monthly: 'Monthly fee',
  upgrade: 'Tier upgrade (Basic → Pro)',
};

// Manual bank-transfer billing for ANY subscription (one `userservices` row):
// admin sets the price, the customer says "I've paid", the admin confirms,
// an invoice is issued. Chatbots and agents/automations share this; callers
// check ownership/admin before handing a row in.
@Injectable()
export class SubscriptionBillingService {
  private readonly logger = new Logger(SubscriptionBillingService.name);

  constructor(
    @InjectModel(UserService.name) private rowModel: Model<UserServiceDocument>,
    @InjectModel('User') private userModel: Model<any>,
    private billingService: BillingService,
    private emailService: EmailService,
    private servicesService: ServicesService,
  ) {}

  // Plan price for a tier from the catalog service (pricing.tiers), else the
  // single plan price. null when it can't be found — callers then leave the
  // stored price alone rather than guess.
  async catalogPrice(serviceId: any, tier: string): Promise<number | null> {
    const ref = serviceId?.slug || (serviceId ? String(serviceId?._id || serviceId) : undefined);
    if (!ref) return null;
    try {
      const svc: any = await this.servicesService.findOne(ref);
      const t = svc?.pricing?.tiers?.find((x: any) => x.key === tier);
      if (t) return t.monthly ?? null;
      return tier === 'basic' && svc?.pricing?.monthly ? svc.pricing.monthly : null;
    } catch (err: any) {
      this.logger.warn(`catalogPrice(${ref}, ${tier}) failed: ${err?.message}`);
      return null;
    }
  }

  async serviceName(row: any): Promise<string> {
    const fallback = row.type === UserServiceType.CHATBOT ? 'Chatbot' : row.type === UserServiceType.AGENT ? 'Agent' : 'Automation';
    try {
      const svc: any = await this.servicesService.findOne(String(row.serviceId?._id || row.serviceId));
      return svc?.name || fallback;
    } catch {
      return fallback;
    }
  }

  // Admin only.
  async updatePricing(
    row: UserServiceDocument,
    dto: { setupFee?: number; monthlyFee?: number; currency?: string; trialEndsAt?: string; notes?: string; tier?: 'basic' | 'pro' | 'custom' },
  ): Promise<UserServiceDocument> {
    if (dto.tier !== undefined && !['basic', 'pro', 'custom'].includes(dto.tier)) throw new BadRequestException('Unknown plan');
    if (dto.setupFee !== undefined) row.set('plan.setupFee', Number(dto.setupFee) || 0);
    if (dto.monthlyFee !== undefined) row.set('plan.monthlyFee', Number(dto.monthlyFee) || 0);
    if (dto.currency !== undefined) row.set('plan.currency', dto.currency);
    if (dto.tier !== undefined) row.set('plan.tier', dto.tier);
    if (dto.trialEndsAt !== undefined) row.trialEndDate = new Date(dto.trialEndsAt);
    if (dto.notes !== undefined) row.adminNotes = dto.notes;
    // A setup fee on a trial means that payment is now owed: the service
    // stops (past_due) until an admin confirms it. Changing only the tier
    // or the monthly price never ends a trial.
    if (row.status === UserServiceStatus.TRIAL && dto.setupFee !== undefined && Number(dto.setupFee) > 0) {
      row.status = UserServiceStatus.PAST_DUE;
    }
    return row.save();
  }

  // The customer made the bank transfer (or, for 'upgrade', asks for Pro).
  async notifyPayment(
    row: UserServiceDocument,
    userId: string,
    dto: { kind: PaymentKind; transactionRef: string; notes?: string },
  ): Promise<{ ok: true }> {
    if (!['setup', 'monthly', 'upgrade'].includes(dto?.kind)) throw new BadRequestException('Unknown payment kind');
    if (typeof dto.transactionRef !== 'string' || !dto.transactionRef.trim()) throw new BadRequestException('Enter the transfer reference');
    dto = { ...dto, transactionRef: dto.transactionRef.trim().slice(0, 120), notes: typeof dto.notes === 'string' ? dto.notes.slice(0, 1000) : undefined };
    if (dto.kind === 'upgrade' && row.plan?.tier !== 'basic') {
      throw new BadRequestException('This service is already on Pro or Custom — nothing to upgrade to.');
    }
    const proPrice = dto.kind === 'upgrade' ? await this.catalogPrice(row.serviceId, 'pro') : null;
    const amount = dto.kind === 'setup' ? row.plan?.setupFee || 0
      : dto.kind === 'upgrade' ? (proPrice ?? row.plan?.monthlyFee ?? 0)
      : row.plan?.monthlyFee || 0;
    const id = String(row._id);

    await this.billingService.create({
      userId,
      userserviceId: id,
      moduleType: row.type,
      moduleName: row.name,
      amount,
      description: `${KIND_LABEL[dto.kind]} — ${row.name} — ref ${dto.transactionRef}${dto.notes ? ` — ${dto.notes}` : ''}`,
      type: dto.kind === 'setup' ? BillingType.SETUP : BillingType.SUBSCRIPTION,
      status: BillingStatus.PENDING,
      kind: dto.kind,
      transactionRef: dto.transactionRef,
    });

    await this.emailService.sendAdminAlert(
      `💰 Payment notification — ${row.name}`,
      `Service: ${escapeHtml(row.name)} (${row.type}, ${id})<br>
       Kind: ${dto.kind}<br>
       Amount: ${escapeHtml(row.plan?.currency || 'USD')} ${amount}<br>
       Transaction Ref: ${escapeHtml(dto.transactionRef)}<br>
       Notes: ${escapeHtml(dto.notes || 'none')}<br><br>
       Go to the admin dashboard to confirm and activate.`,
    );
    return { ok: true };
  }

  // Admin only — the money arrived: activate, mark/record the payment,
  // issue + email the invoice.
  async confirmPayment(
    row: UserServiceDocument,
    dto: { kind: PaymentKind; billingRecordId?: string },
  ): Promise<UserServiceDocument> {
    if (!['setup', 'monthly', 'upgrade'].includes(dto?.kind)) throw new BadRequestException('Unknown payment kind');
    const now = new Date();
    if (dto.kind === 'setup') row.status = UserServiceStatus.ACTIVE;
    if (dto.kind === 'upgrade') {
      row.set('plan.tier', 'pro');
      const proPrice = await this.catalogPrice(row.serviceId, 'pro');
      if (proPrice !== null) row.set('plan.monthlyFee', proPrice);
    }
    if ((row.plan?.monthlyFee || 0) > 0) {
      // A month paid before the current one ends runs on from its end date,
      // so paying early (after the 5-day reminder) never loses days.
      const current = row.nextRenewalDate ? new Date(row.nextRenewalDate) : null;
      const base = dto.kind === 'monthly' && current && current > now ? current : now;
      const next = new Date(base);
      next.setDate(next.getDate() + 30);
      row.nextRenewalDate = next;
      row.status = UserServiceStatus.ACTIVE;
    }
    const saved = await row.save();
    await this.recordPaymentAndInvoice(saved, dto.kind, dto.billingRecordId, now);
    return saved;
  }

  async history(userserviceId: string) {
    return this.billingService.findByUserService(userserviceId);
  }

  // Mark the customer's "I've paid" row PAID (or record the payment now),
  // then issue and email the invoice. Invoicing is best-effort: a failure
  // there never undoes the confirmation.
  private async recordPaymentAndInvoice(row: UserServiceDocument, kind: PaymentKind, billingRecordId: string | undefined, now: Date) {
    const id = String(row._id);
    const tierName = row.plan?.tier === 'pro' ? 'Pro' : row.plan?.tier === 'custom' ? 'Custom' : 'Basic';
    const amount = kind === 'setup' ? row.plan?.setupFee || 0 : row.plan?.monthlyFee || 0;

    let record = billingRecordId ? await this.billingService.findById(billingRecordId) : await this.billingService.findPending(id, kind);
    if (record && String(record.userserviceId) !== id) record = null;
    if (record) {
      await this.billingService.updateStatus(String(record._id), BillingStatus.PAID);
    } else {
      if (!amount) return;
      record = await this.billingService.create({
        userId: row.userId.toString(),
        userserviceId: id,
        moduleType: row.type,
        moduleName: row.name,
        amount,
        description: `${KIND_LABEL[kind]} — ${row.name} — confirmed by admin`,
        type: kind === 'setup' ? BillingType.SETUP : BillingType.SUBSCRIPTION,
        status: BillingStatus.PAID,
        kind,
      });
    }
    if (!record.amount) return;

    try {
      const serviceName = await this.serviceName(row);
      const line = kind === 'setup'
        ? `${serviceName} "${row.name}" — one-time setup fee`
        : kind === 'upgrade'
          ? `${serviceName} "${row.name}" — upgrade to the Pro plan, first month`
          : `${serviceName} "${row.name}" — ${tierName} plan, monthly fee`;
      const periodEnd = kind === 'setup' ? undefined : row.nextRenewalDate || undefined;
      const issued = await this.billingService.issueInvoice(String(record._id), { line, periodStart: periodEnd ? now : undefined, periodEnd });
      const owner = await this.userModel.findById(row.userId).select('name email').lean();
      if (!owner) return;
      const { filename, pdf } = await this.billingService.archiveInvoice(String(issued._id));
      const billingPath = row.type === UserServiceType.CHATBOT ? `/dashboard/chatbots/${id}?tab=billing` : `/dashboard/modules/${id}?tab=billing`;
      await this.emailService.sendInvoiceEmail(owner as any, {
        billingPath, serviceName, invoiceNumber: issued.invoiceNumber!, amount: issued.amount,
        currency: issued.currency || 'USD', filename, pdf,
      });
    } catch (err: any) {
      this.logger.error(`Invoice for ${row.type} ${id} (${kind}) failed: ${err?.message || err}`);
    }
  }
}
