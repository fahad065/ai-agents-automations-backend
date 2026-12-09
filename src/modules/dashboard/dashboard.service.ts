import { Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';

// Read-only numbers and lists for the two dashboards (customer and admin).
// Customer queries are always filtered by the caller's own userId.
const TYPES = ['agent', 'automation', 'chatbot'];
const LIVE = ['trial', 'active', 'past_due'];
const MAX_LIMIT = 50;

export interface ListQuery { search?: string; type?: string; status?: string; from?: string; to?: string; page?: string; limit?: string }

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function paging(q: ListQuery) {
  const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
  const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(q.limit || '10', 10) || 10));
  return { page, limit, skip: (page - 1) * limit };
}
function searchRx(q: ListQuery) {
  const s = String(q.search || '').trim().slice(0, 100);
  return s ? new RegExp(esc(s), 'i') : null;
}
function monthRange() {
  const now = new Date();
  return { start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)), end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)) };
}
// ?from=YYYY-MM-DD&to=YYYY-MM-DD (inclusive); default: this month.
function dateRange(q: ListQuery) {
  const ok = (s?: string) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));
  const m = monthRange();
  const start = ok(q.from) ? new Date(`${q.from}T00:00:00Z`) : m.start;
  const end = ok(q.to) ? new Date(Date.parse(`${q.to}T00:00:00Z`) + 864e5) : m.end;
  return { start, end };
}
// Sums per currency → [{currency, amount}] (most customers use one).
function byCurrency(rows: { _id: string; amount: number }[]) {
  return rows.filter((r) => r.amount).map((r) => ({ currency: r._id || 'USD', amount: Math.round(r.amount * 100) / 100 }));
}
const serviceLink = (r: any) => (r.type === 'chatbot' ? `/dashboard/chatbots/${r._id}` : `/dashboard/modules/${r._id}`);
const nextPayment = (r: any) => (r.isFreeForever || r.status === 'cancelled' ? null : r.status === 'trial' ? r.trialEndDate || null : r.nextRenewalDate || null);

@Injectable()
export class DashboardService {
  constructor(@InjectConnection() private conn: Connection) {}

  private col(name: string) { return this.conn.collection(name); }

  // ── Customer ────────────────────────────────────────────────────────────

  async mySummary(userId: string) {
    const uid = new Types.ObjectId(userId);
    const { start, end } = monthRange();
    const [types, fees, paid, pending, keys, trials] = await Promise.all([
      this.col('userservices').aggregate([{ $match: { userId: uid, isDeleted: { $ne: true }, status: { $ne: 'cancelled' } } }, { $group: { _id: '$type', n: { $sum: 1 } } }]).toArray(),
      this.col('userservices').aggregate([
        { $match: { userId: uid, isDeleted: { $ne: true }, isFreeForever: { $ne: true }, status: { $in: LIVE } } },
        { $group: { _id: '$plan.currency', amount: { $sum: { $ifNull: ['$plan.monthlyFee', 0] } } } },
      ]).toArray(),
      this.col('billings').aggregate([
        { $match: { userId: uid, isDeleted: { $ne: true }, status: 'paid', billingDate: { $gte: start, $lt: end } } },
        { $group: { _id: '$currency', amount: { $sum: '$amount' } } },
      ]).toArray(),
      this.col('billings').countDocuments({ userId: uid, isDeleted: { $ne: true }, status: 'pending' }),
      this.col('apikeys').countDocuments({ userId: uid }),
      this.col('userservices').find({ userId: uid, isDeleted: { $ne: true }, isFreeForever: { $ne: true }, status: { $in: LIVE } })
        .project({ name: 1, type: 1, status: 1, trialEndDate: 1, nextRenewalDate: 1, plan: 1 }).toArray(),
    ]);
    const count = (t: string) => (types.find((x: any) => x._id === t) as any)?.n || 0;
    const upcoming = trials.map((r: any) => ({ ...r, due: nextPayment(r) })).filter((r: any) => r.due)
      .sort((a: any, b: any) => +new Date(a.due) - +new Date(b.due))[0];
    return {
      services: { total: count('agent') + count('automation') + count('chatbot'), agents: count('agent'), automations: count('automation'), chatbots: count('chatbot') },
      monthlyFees: byCurrency(fees as any),
      paidThisMonth: byCurrency(paid as any),
      pendingPayments: pending,
      apiKeys: keys,
      nextPayment: upcoming ? {
        serviceId: String(upcoming._id), name: upcoming.name, date: upcoming.due, trial: upcoming.status === 'trial',
        amount: upcoming.plan?.monthlyFee || 0, currency: upcoming.plan?.currency || 'USD', link: serviceLink(upcoming),
      } : null,
    };
  }

  private myFilter(userId: string, q: ListQuery) {
    const f: any = { userId: new Types.ObjectId(userId), isDeleted: { $ne: true } };
    if (TYPES.includes(q.type || '')) f.type = q.type;
    const rx = searchRx(q);
    if (rx) f.name = rx;
    return f;
  }

  async myServices(userId: string, q: ListQuery) {
    const { page, limit, skip } = paging(q);
    const f = this.myFilter(userId, q);
    if (['trial', 'active', 'past_due', 'suspended', 'cancelled'].includes(q.status || '')) f.status = q.status;
    const [rows, total] = await Promise.all([
      this.col('userservices').find(f).sort({ createdAt: -1 }).skip(skip).limit(limit)
        .project({ name: 1, type: 1, status: 1, plan: 1, isFreeForever: 1, trialEndDate: 1, nextRenewalDate: 1, createdAt: 1, 'config.botStatus': 1, 'config.paused': 1 }).toArray(),
      this.col('userservices').countDocuments(f),
    ]);
    return {
      data: rows.map((r: any) => ({
        _id: String(r._id), name: r.name, type: r.type, status: r.status, tier: r.plan?.tier || 'basic',
        isFreeForever: !!r.isFreeForever, live: r.type === 'chatbot' ? r.config?.botStatus === 'active' : !r.config?.paused,
        nextPayment: nextPayment(r), createdAt: r.createdAt, link: serviceLink(r),
      })),
      total, page, limit, pages: Math.ceil(total / limit),
    };
  }

  // One row per service: its monthly fee and what was paid in the period.
  async myBilling(userId: string, q: ListQuery) {
    const { page, limit, skip } = paging(q);
    const { start, end } = dateRange(q);
    const f = this.myFilter(userId, q);
    const [rows, total] = await Promise.all([
      this.col('userservices').find(f).sort({ createdAt: -1 }).skip(skip).limit(limit)
        .project({ name: 1, type: 1, status: 1, plan: 1, isFreeForever: 1, trialEndDate: 1, nextRenewalDate: 1 }).toArray(),
      this.col('userservices').countDocuments(f),
    ]);
    const ids = rows.map((r: any) => r._id);
    const pays = ids.length ? await this.col('billings').aggregate([
      { $match: { userserviceId: { $in: ids }, isDeleted: { $ne: true }, status: { $in: ['paid', 'pending'] } } },
      { $group: {
        _id: '$userserviceId',
        paidInRange: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'paid'] }, { $gte: ['$billingDate', start] }, { $lt: ['$billingDate', end] }] }, '$amount', 0] } },
        paidTotal: { $sum: { $cond: [{ $eq: ['$status', 'paid'] }, '$amount', 0] } },
        pending: { $sum: { $cond: [{ $eq: ['$status', 'pending'] }, '$amount', 0] } },
        lastPaidAt: { $max: { $cond: [{ $eq: ['$status', 'paid'] }, '$billingDate', null] } },
      } },
    ]).toArray() : [];
    const byId = new Map(pays.map((p: any) => [String(p._id), p]));
    return {
      from: start.toISOString().slice(0, 10), to: new Date(+end - 864e5).toISOString().slice(0, 10),
      data: rows.map((r: any) => {
        const p: any = byId.get(String(r._id)) || {};
        return {
          _id: String(r._id), name: r.name, type: r.type, status: r.status, tier: r.plan?.tier || 'basic',
          isFreeForever: !!r.isFreeForever, monthlyFee: r.isFreeForever ? 0 : r.plan?.monthlyFee || 0, currency: r.plan?.currency || 'USD',
          paidInRange: p.paidInRange || 0, paidTotal: p.paidTotal || 0, pending: p.pending || 0, lastPaidAt: p.lastPaidAt || null,
          nextPayment: nextPayment(r), link: `${serviceLink(r)}?tab=billing`,
        };
      }),
      total, page, limit, pages: Math.ceil(total / limit),
    };
  }

  // ── Admin ───────────────────────────────────────────────────────────────

  async adminSummary() {
    const { start, end } = monthRange();
    const [users, catalog, expected, received, pending, tracked, files, invoices] = await Promise.all([
      this.col('users').aggregate([{ $match: { role: { $ne: 'admin' } } }, { $group: {
        _id: null, total: { $sum: 1 },
        active: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } },
        inactive: { $sum: { $cond: [{ $ne: ['$status', 'active'] }, 1, 0] } },
        trial: { $sum: { $cond: [{ $eq: ['$plan.planType', 'trial'] }, 1, 0] } },
      } }]).toArray(),
      this.col('services').aggregate([{ $match: { isDeleted: { $ne: true }, type: { $in: TYPES } } }, { $group: { _id: '$type', n: { $sum: 1 } } }]).toArray(),
      // Expected this month: every paying subscription, plus trials ending this month.
      this.col('userservices').aggregate([
        { $match: { isDeleted: { $ne: true }, isFreeForever: { $ne: true }, $or: [
          { status: { $in: ['active', 'past_due'] } },
          { status: 'trial', trialEndDate: { $gte: start, $lt: end } },
        ] } },
        { $group: { _id: '$plan.currency', amount: { $sum: { $ifNull: ['$plan.monthlyFee', 0] } } } },
      ]).toArray(),
      this.col('billings').aggregate([
        { $match: { isDeleted: { $ne: true }, status: 'paid', billingDate: { $gte: start, $lt: end } } },
        { $group: { _id: '$currency', amount: { $sum: '$amount' } } },
      ]).toArray(),
      this.col('billings').aggregate([
        { $match: { isDeleted: { $ne: true }, status: 'pending' } },
        { $group: { _id: '$currency', amount: { $sum: '$amount' }, n: { $sum: 1 } } },
      ]).toArray(),
      this.col('trackeditems').countDocuments({ status: { $in: ['needs_review', 'active'] } }),
      this.col('documents').countDocuments({ isDeleted: { $ne: true } }),
      this.col('billings').countDocuments({ isDeleted: { $ne: true }, invoiceNumber: { $exists: true, $ne: null } }),
    ]);
    const u: any = users[0] || {};
    const c = (t: string) => (catalog.find((x: any) => x._id === t) as any)?.n || 0;
    return {
      users: { total: u.total || 0, active: u.active || 0, inactive: u.inactive || 0, trial: u.trial || 0 },
      services: { total: c('agent') + c('automation') + c('chatbot'), agents: c('agent'), automations: c('automation'), chatbots: c('chatbot') },
      billing: {
        expectedThisMonth: byCurrency(expected as any),
        receivedThisMonth: byCurrency(received as any),
        awaitingConfirmation: byCurrency(pending as any),
        awaitingCount: pending.reduce((s: number, p: any) => s + p.n, 0),
      },
      documents: { tracked, files },
      invoices: { total: invoices, awaiting: pending.reduce((s: number, p: any) => s + p.n, 0) },
    };
  }

  async adminSubscriptions(q: ListQuery) {
    const { page, limit, skip } = paging(q);
    const match: any = { isDeleted: { $ne: true } };
    if (TYPES.includes(q.type || '')) match.type = q.type;
    if (['trial', 'active', 'past_due', 'suspended', 'cancelled'].includes(q.status || '')) match.status = q.status;
    const rx = searchRx(q);
    const pipeline: any[] = [
      { $match: match },
      { $lookup: { from: 'users', localField: 'userId', foreignField: '_id', as: 'u', pipeline: [{ $project: { name: 1, email: 1 } }] } },
      { $unwind: { path: '$u', preserveNullAndEmptyArrays: true } },
    ];
    if (rx) pipeline.push({ $match: { $or: [{ name: rx }, { 'u.name': rx }, { 'u.email': rx }] } });
    const [out] = await this.col('userservices').aggregate([
      ...pipeline,
      { $sort: { createdAt: -1 } },
      { $facet: {
        rows: [{ $skip: skip }, { $limit: limit }, { $project: { name: 1, type: 1, status: 1, plan: 1, isFreeForever: 1, trialEndDate: 1, nextRenewalDate: 1, createdAt: 1, u: 1 } }],
        total: [{ $count: 'n' }],
      } },
    ]).toArray();
    const total = out?.total?.[0]?.n || 0;
    return {
      data: (out?.rows || []).map((r: any) => ({
        _id: String(r._id), name: r.name, type: r.type, status: r.status, tier: r.plan?.tier || 'basic',
        monthlyFee: r.isFreeForever ? 0 : r.plan?.monthlyFee || 0, currency: r.plan?.currency || 'USD', isFreeForever: !!r.isFreeForever,
        user: r.u ? { _id: String(r.u._id), name: r.u.name, email: r.u.email } : null,
        nextPayment: nextPayment(r), createdAt: r.createdAt, link: serviceLink(r),
      })),
      total, page, limit, pages: Math.ceil(total / limit),
    };
  }

  async adminUsers(q: ListQuery) {
    const { page, limit, skip } = paging(q);
    const match: any = { role: { $ne: 'admin' } };
    if (q.status === 'active') match.status = 'active';
    if (q.status === 'inactive') match.status = { $ne: 'active' };
    if (q.status === 'trial') match['plan.planType'] = 'trial';
    const rx = searchRx(q);
    if (rx) match.$or = [{ name: rx }, { email: rx }];
    const [rows, total] = await Promise.all([
      this.col('users').aggregate([
        { $match: match }, { $sort: { createdAt: -1 } }, { $skip: skip }, { $limit: limit },
        { $lookup: { from: 'userservices', localField: '_id', foreignField: 'userId', as: 's', pipeline: [{ $match: { isDeleted: { $ne: true }, status: { $ne: 'cancelled' } } }, { $project: { _id: 1 } }] } },
        { $project: { name: 1, email: 1, status: 1, createdAt: 1, 'plan.planType': 1, 'plan.trialEndDate': 1, 'auth.isEmailVerified': 1, 'profile.country': 1, services: { $size: '$s' } } },
      ]).toArray(),
      this.col('users').countDocuments(match),
    ]);
    return {
      data: rows.map((r: any) => ({
        _id: String(r._id), name: r.name, email: r.email, status: r.status || 'active', plan: r.plan?.planType || 'trial',
        trialEndDate: r.plan?.trialEndDate || null, verified: !!r.auth?.isEmailVerified, country: r.profile?.country || '',
        services: r.services, createdAt: r.createdAt,
      })),
      total, page, limit, pages: Math.ceil(total / limit),
    };
  }

  // Issued invoices and payments waiting for the admin to confirm.
  async adminInvoices(q: ListQuery) {
    const { page, limit, skip } = paging(q);
    const { start, end } = dateRange(q);
    const match: any = {
      isDeleted: { $ne: true }, billingDate: { $gte: start, $lt: end },
      $or: [{ invoiceNumber: { $exists: true, $ne: null } }, { status: 'pending' }],
    };
    if (q.status === 'paid') match.status = 'paid';
    if (q.status === 'pending') match.status = 'pending';
    if (TYPES.includes(q.type || '')) match.moduleType = q.type;
    const rx = searchRx(q);
    const pipeline: any[] = [
      { $match: match },
      { $lookup: { from: 'users', localField: 'userId', foreignField: '_id', as: 'u', pipeline: [{ $project: { name: 1, email: 1 } }] } },
      { $unwind: { path: '$u', preserveNullAndEmptyArrays: true } },
    ];
    if (rx) pipeline.push({ $match: { $or: [{ invoiceNumber: rx }, { moduleName: rx }, { transactionRef: rx }, { 'u.name': rx }, { 'u.email': rx }] } });
    const [out] = await this.col('billings').aggregate([
      ...pipeline, { $sort: { billingDate: -1 } },
      { $facet: { rows: [{ $skip: skip }, { $limit: limit }], total: [{ $count: 'n' }] } },
    ]).toArray();
    const total = out?.total?.[0]?.n || 0;
    return {
      from: start.toISOString().slice(0, 10), to: new Date(+end - 864e5).toISOString().slice(0, 10),
      data: (out?.rows || []).map((r: any) => ({
        _id: String(r._id), invoiceNumber: r.invoiceNumber || null, status: r.status, kind: r.kind || r.type,
        amount: r.amount, currency: r.currency || 'USD', date: r.invoiceIssuedAt || r.billingDate,
        serviceName: r.moduleName, type: r.moduleType, transactionRef: r.transactionRef || '',
        user: r.u ? { _id: String(r.u._id), name: r.u.name, email: r.u.email } : null,
        link: r.userserviceId ? serviceLink({ _id: r.userserviceId, type: r.moduleType }) + '?tab=billing' : null,
      })),
      total, page, limit, pages: Math.ceil(total / limit),
    };
  }
}
