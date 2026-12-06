import { BadRequestException } from '@nestjs/common';
import { SubscriptionBillingService, toSubscriptionBilling } from './subscription-billing.service';

function row(overrides: any = {}) {
  const r: any = {
    _id: '507f1f77bcf86cd799439011', userId: '507f1f77bcf86cd799439012', type: 'automation', name: 'Doc Tracker',
    serviceId: '507f1f77bcf86cd799439013', status: 'trial',
    plan: { tier: 'basic', monthlyFee: 29, setupFee: 0, currency: 'USD' },
    ...overrides,
  };
  r.set = (path: string, v: any) => { const [a, b] = path.split('.'); r[a][b] = v; };
  r.save = jest.fn().mockImplementation(async () => r);
  return r;
}

function make(catalog: any = { pricing: { monthly: 29, tiers: [{ key: 'basic', monthly: 29 }, { key: 'pro', monthly: 59 }] } }) {
  const billingService: any = {
    create: jest.fn().mockResolvedValue({ _id: 'b1', amount: 0 }),
    findPending: jest.fn().mockResolvedValue(null),
    findById: jest.fn(),
    updateStatus: jest.fn(),
    findByUserService: jest.fn().mockResolvedValue([]),
  };
  const emailService: any = { sendAdminAlert: jest.fn().mockResolvedValue(undefined) };
  const servicesService: any = { findOne: jest.fn().mockResolvedValue(catalog) };
  const svc = new SubscriptionBillingService({} as any, {} as any, billingService, emailService, servicesService);
  return { svc, billingService, emailService };
}

describe('SubscriptionBillingService', () => {
  it('records a pending payment at the Pro price for an upgrade request', async () => {
    const { svc, billingService, emailService } = make();
    await svc.notifyPayment(row(), 'u1', { kind: 'upgrade', transactionRef: 'TX1' });
    expect(billingService.create).toHaveBeenCalledWith(expect.objectContaining({
      amount: 59, status: 'pending', kind: 'upgrade', moduleType: 'automation', transactionRef: 'TX1',
    }));
    expect(emailService.sendAdminAlert).toHaveBeenCalled();
  });

  it('refuses an upgrade when already on Pro, and a missing reference', async () => {
    const { svc } = make();
    await expect(svc.notifyPayment(row({ plan: { tier: 'pro', monthlyFee: 59 } }), 'u1', { kind: 'upgrade', transactionRef: 'X' }))
      .rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.notifyPayment(row(), 'u1', { kind: 'monthly', transactionRef: '  ' }))
      .rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.notifyPayment(row(), 'u1', { kind: 'free' as any, transactionRef: 'X' }))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('confirming an upgrade moves the plan to Pro at the catalog price and activates it', async () => {
    const { svc } = make();
    const r = row();
    const saved: any = await svc.confirmPayment(r, { kind: 'upgrade' });
    expect(saved.plan.tier).toBe('pro');
    expect(saved.plan.monthlyFee).toBe(59);
    expect(saved.status).toBe('active');
    expect(saved.nextRenewalDate).toBeInstanceOf(Date);
  });

  it('a setup fee on a trial makes it past_due until paid', async () => {
    const { svc } = make();
    const saved: any = await svc.updatePricing(row(), { setupFee: 100 });
    expect(saved.status).toBe('past_due');
    await expect(svc.updatePricing(row(), { tier: 'gold' as any })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('never shows admin notes to a customer', () => {
    expect(toSubscriptionBilling(row({ adminNotes: 'deal' }), false).notes).toBeUndefined();
    expect(toSubscriptionBilling(row({ adminNotes: 'deal' }), true).notes).toBe('deal');
  });
});
