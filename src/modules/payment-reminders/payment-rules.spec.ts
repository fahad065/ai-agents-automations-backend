import { createHmac } from 'crypto';
import {
  PAYMENT_LIMITS, agingBucket, balanceOf, businessReady, cleanBusinessPatch, cleanInvoiceFields, cleanPaymentSettingsPatch, readPaymentSettings,
  cleanSchedule, cleanWordingPatch, customerStageDue, dailyEmailCap, fillWording, invoiceState, isWorkingDay,
  missingForConfirm, nameKey, paymentLimitWarnings, paymentLimitsFor, readWording, senderHeader, toneForStage,
} from './payment-rules';
import { verifySvix } from './payment-reminders.controller';
import { customerReminderHtml } from '../email/payment-emails';

describe('payment rules', () => {
  it('limits per plan, Custom overrides only on Custom', () => {
    expect(paymentLimitsFor('basic').emailsPerMonth).toBe(0);
    expect(paymentLimitsFor('pro')).toEqual(PAYMENT_LIMITS.pro);
    expect(paymentLimitsFor('custom', { openInvoices: 50000 }).openInvoices).toBe(50000);
    expect(paymentLimitsFor('pro', { openInvoices: 50000 }).openInvoices).toBe(2000);
    expect(paymentLimitsFor(undefined)).toEqual(PAYMENT_LIMITS.basic);
  });

  it('warns at 80% of each limit, monthly ones keyed per month', () => {
    const w = paymentLimitWarnings(PAYMENT_LIMITS.pro, { openInvoices: 1600, readsThisMonth: 10, emailsThisMonth: 4000, storageBytes: 0 }, '2027-01');
    expect(w.map((x) => x.kind)).toEqual(['invoices', 'emails']);
    expect(w[1].key).toBe('emails:5000:2027-01');
  });

  it('customer emails a day: none on Basic, low for a new account', () => {
    const now = new Date('2027-01-20T00:00:00Z');
    expect(dailyEmailCap('basic', '2026-01-01', now)).toBe(0);
    expect(dailyEmailCap('pro', '2027-01-18', now)).toBe(100);
    expect(dailyEmailCap('pro', '2026-12-01', now)).toBe(2000);
    expect(dailyEmailCap('custom', '2026-12-01', now)).toBe(10000);
  });

  it('cleans invoice fields and refuses bad ones', () => {
    expect(cleanInvoiceFields({ amount: '12,500.505', currency: 'aed', dueDate: '2027-02-28', partyName: ' Blue\nDunes ' }))
      .toEqual({ amount: 12500.51, currency: 'AED', dueDate: '2027-02-28', partyName: 'Blue Dunes' });
    expect(() => cleanInvoiceFields({ dueDate: '2027-02-30' })).toThrow(/real date/);
    expect(() => cleanInvoiceFields({ currency: 'dirham' })).toThrow(/3-letter/);
    expect(() => cleanInvoiceFields({ amount: -1 })).toThrow(/number/);
    expect(() => cleanInvoiceFields({ direction: 'steal' })).toThrow(/collect/);
    expect(missingForConfirm({ partyName: 'A', amount: 0, dueDate: '2027-01-01' })).toMatch(/amount/);
    expect(missingForConfirm({ partyName: 'A', amount: 5, dueDate: '2027-01-01' })).toBeNull();
    expect(balanceOf({ amount: 100, amountPaid: 40.25 })).toBe(59.75);
    expect(nameKey('  Blue-Dunes  Trading LLC. ')).toBe('blue dunes trading llc');
  });

  it('states and days-late buckets', () => {
    const today = '2027-03-01';
    expect(invoiceState({ status: 'open', dueDate: '2027-02-27' }, today)).toBe('overdue');
    expect(invoiceState({ status: 'open', dueDate: '2027-03-05' }, today)).toBe('due_soon');
    expect(invoiceState({ status: 'open', dueDate: '2027-02-27', customerAnswer: 'claimed_paid' }, today)).toBe('claimed');
    expect(invoiceState({ status: 'open', dueDate: '2027-02-27', customerAnswer: 'promised', promisedDate: '2027-03-10' }, today)).toBe('promised');
    expect(invoiceState({ status: 'open', dueDate: '2027-02-27', customerAnswer: 'promised', promisedDate: '2027-02-28' }, today)).toBe('overdue');
    expect(agingBucket('2027-03-01', today)).toBe('not_due');
    expect(agingBucket('2027-01-15', today)).toBe('d31_60');
    expect(agingBucket('2026-10-01', today)).toBe('d90_plus');
  });

  it('settings: Pro-only options refused on Basic; schedule validated', () => {
    expect(() => cleanPaymentSettingsPatch({ customerEmails: true }, 'basic')).toThrow(/Pro/);
    expect(cleanPaymentSettingsPatch({ customerEmails: true, workingDays: 'sun_thu' }, 'pro')).toEqual({ customerEmails: true, workingDays: 'sun_thu' });
    expect(() => cleanPaymentSettingsPatch({ workingDays: 'weekends' }, 'pro')).toThrow();
    expect(cleanSchedule([30, -3, 0, 7, 7])).toEqual([-3, 0, 7, 30]);
    // Simplified (2026-12-15): overdue weekly and the monthly report are always on, not settings.
    expect(cleanPaymentSettingsPatch({ overdueWeekly: false, monthlyReport: false }, 'pro')).toEqual({});
    expect(readPaymentSettings({ overdueWeekly: false, monthlyReport: false })).toMatchObject({ overdueWeekly: true, monthlyReport: true });
    expect(() => cleanBusinessPatch({ replyToEmail: 'reminders@notify.logicmate.io' })).toThrow(/own business email/);
    expect(cleanBusinessPatch({ replyToEmail: 'Accounts@Acme.com' }).replyToEmail).toBe('accounts@acme.com');
    expect(() => cleanSchedule([200])).toThrow();
  });

  it('customer stages: one email for the latest stage, no backlog, no final as a first email', () => {
    const schedule = [-3, 0, 3, 7, 14, 30];
    expect(customerStageDue({ dueDate: '2027-03-10' }, schedule, '2027-03-06')).toBeNull();
    const s1 = customerStageDue({ dueDate: '2027-03-10' }, schedule, '2027-03-07')!;
    expect(s1).toMatchObject({ offset: -3, keys: ['c:2027-03-10:-3'], first: true });
    // Imported 40 days late: every stage marked at once, one email, firm not final.
    const late = customerStageDue({ dueDate: '2027-01-20' }, schedule, '2027-03-01')!;
    expect(late.keys).toHaveLength(6);
    expect(late.isLast).toBe(true);
    expect(toneForStage(late, schedule)).toBe('firm');
    // Already sent up to +7: on day +14 only that stage.
    const sent = ['-3', '0', '3', '7'].map((o) => `c:2027-03-10:${o}`);
    const s14 = customerStageDue({ dueDate: '2027-03-10', customerStagesSent: sent }, schedule, '2027-03-24')!;
    expect(s14.keys).toEqual(['c:2027-03-10:14']);
    expect(toneForStage(s14, schedule)).toBe('firm');
    const s30 = customerStageDue({ dueDate: '2027-03-10', customerStagesSent: [...sent, 'c:2027-03-10:14'] }, schedule, '2027-04-09')!;
    expect(toneForStage(s30, schedule)).toBe('final');
    expect(customerStageDue({ dueDate: '2027-03-10', customerStagesSent: [...sent, 'c:2027-03-10:14', 'c:2027-03-10:30'] }, schedule, '2027-05-01')).toBeNull();
  });

  it('working weeks', () => {
    expect(isWorkingDay('2027-03-05', 'mon_fri')).toBe(true);  // Friday
    expect(isWorkingDay('2027-03-05', 'sun_thu')).toBe(false);
    expect(isWorkingDay('2027-03-07', 'sun_thu')).toBe(true);  // Sunday
    expect(isWorkingDay('2027-03-06', 'all')).toBe(true);
  });

  it('business details: link must be https, ready only with name, reply-to and a way to pay', () => {
    expect(() => cleanBusinessPatch({ paymentLink: 'javascript:alert(1)' })).toThrow(/https/);
    expect(() => cleanBusinessPatch({ replyToEmail: 'nope' })).toThrow();
    expect(cleanBusinessPatch({ businessName: 'Acme "<b>" Ltd' }).businessName).toBe('Acme b Ltd');
    expect(businessReady({ businessName: 'A', replyToEmail: 'a@b.co', bankDetails: '', paymentLink: '', mpesa: '', address: '' })).toMatch(/pay/);
    expect(businessReady({ businessName: 'A', replyToEmail: 'a@b.co', bankDetails: '', paymentLink: '', mpesa: 'Paybill 123', address: '' })).toBeNull();
  });

  it('sender header can\'t be broken by the business name', () => {
    expect(senderHeader('Acme "Supplies" <evil@x.com>\r\nBcc: y', 'reminders@notify.logicmate.io'))
      .toBe('"Acme Supplies evil@x.comBcc: y via LogicMate" <reminders@notify.logicmate.io>');
  });

  it('wording: defaults in both languages, plain text only, placeholders filled', () => {
    const w = readWording({ en: { due: { subject: 'Pay {business}', body: 'Hi {customer}' } } });
    expect(w.en.due.subject).toBe('Pay {business}');
    expect(w.ar.final.subject).toContain('{business}');
    expect(() => cleanWordingPatch({ en: { due: { subject: 'x', body: '<script>' } } })).toThrow(/HTML/);
    expect(fillWording('Hi {customer}, {count} from {business}: {total} {unknown}', { customer: 'Sam', count: '2', business: 'Acme', total: '5 AED' }))
      .toBe('Hi Sam, 2 from Acme: 5 AED {unknown}');
  });

  it('customer email escapes everything from the business and invoice', () => {
    const html = customerReminderHtml({
      lang: 'ar', businessName: '<img src=x onerror=1>', logoUrl: '', address: '', replyToEmail: 'a@b.co', customerName: 'x',
      intro: 'Hi <b>there</b>', invoices: [{ invoiceNumber: '<i>1</i>', issueDate: '', dueDate: '2027-01-01', currency: 'AED', balance: 10, daysLate: 3 }],
      totals: '10.00 AED', bankDetails: 'IBAN <x>', paymentLink: '', mpesa: '', pageUrl: 'https://p', paidUrl: 'https://p?a=paid', unsubscribeUrl: 'https://p?u=1',
    });
    expect(html).not.toMatch(/<img src=x|<b>there|<i>1<\/i>|IBAN <x>/);
    expect(html).toContain('dir="rtl"');
  });
});

describe('Resend (Svix) webhook signature', () => {
  const secret = 'whsec_' + Buffer.from('super-secret-key-123').toString('base64');
  const raw = Buffer.from('{"type":"email.bounced"}');
  const sign = (id: string, ts: string) =>
    'v1,' + createHmac('sha256', Buffer.from('super-secret-key-123')).update(`${id}.${ts}.${raw.toString()}`).digest('base64');
  const now = 1_800_000_000_000;
  const ts = String(now / 1000);

  it('accepts a correct, fresh signature', () => {
    expect(verifySvix(secret, 'msg_1', ts, `v1,bad ${sign('msg_1', ts)}`, raw, now)).toBe(true);
  });
  it('refuses wrong, stale, missing or unconfigured', () => {
    expect(verifySvix(secret, 'msg_2', ts, sign('msg_1', ts), raw, now)).toBe(false);
    expect(verifySvix(secret, 'msg_1', String(now / 1000 - 600), sign('msg_1', String(now / 1000 - 600)), raw, now)).toBe(false);
    expect(verifySvix(secret, 'msg_1', ts, sign('msg_1', ts), undefined, now)).toBe(false);
    expect(verifySvix('', 'msg_1', ts, sign('msg_1', ts), raw, now)).toBe(false);
  });
});
