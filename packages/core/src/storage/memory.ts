import { BillingError } from '../errors.js';
import type {
  CustomerRow,
  PurchaseRow,
  PurchaseStatus,
  StorageAdapter,
  SubscriptionRow,
} from './types.js';

type EventState = { status: 'processing' | 'processed'; claimedAt: number };

/** 内存存储:单测与本地试跑用,不要用于生产 */
export function memoryStorage(): StorageAdapter & {
  dump(): { customers: CustomerRow[]; subs: SubscriptionRow[]; purchases: PurchaseRow[]; events: string[] };
} {
  const customers = new Map<string, CustomerRow>();
  const subs = new Map<string, SubscriptionRow>();
  const purchases = new Map<string, PurchaseRow>();
  const events = new Map<string, EventState>();

  const normalize = (row: PurchaseRow): PurchaseRow => ({
    ...row,
    createdAt: row.createdAt ?? new Date(),
    status: row.status ?? 'paid',
    quantity: row.quantity ?? 1,
    creditsTotal: row.creditsTotal ?? 0,
    creditsUsed: row.creditsUsed ?? 0,
    paymentIntentId: row.paymentIntentId ?? null,
  });

  const paidCreditRows = (userId: string) =>
    [...purchases.values()]
      .filter((p) => p.userId === userId && (p.status ?? 'paid') === 'paid' && (p.creditsTotal ?? 0) > (p.creditsUsed ?? 0))
      .sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));

  const balanceOf = (userId: string) =>
    paidCreditRows(userId).reduce((sum, p) => sum + ((p.creditsTotal ?? 0) - (p.creditsUsed ?? 0)), 0);

  return {
    async getCustomerByUserId(userId) {
      return customers.get(userId) ?? null;
    },
    async getCustomerByStripeCustomerId(stripeCustomerId) {
      for (const row of customers.values()) {
        if (row.stripeCustomerId === stripeCustomerId) return row;
      }
      return null;
    },
    async upsertCustomer(row) {
      customers.set(row.userId, row);
    },
    async claimEvent(eventId, _type, opts) {
      const existing = events.get(eventId);
      const now = Date.now();
      if (existing) {
        const lease = (opts?.leaseSeconds ?? 300) * 1000;
        const stale = existing.status === 'processing' && existing.claimedAt < now - lease;
        if (!stale) return false;
      }
      events.set(eventId, { status: 'processing', claimedAt: now });
      return true;
    },
    async completeEvent(eventId) {
      const existing = events.get(eventId);
      if (existing) events.set(eventId, { ...existing, status: 'processed' });
    },
    async releaseEvent(eventId) {
      const existing = events.get(eventId);
      if (existing?.status === 'processing') events.delete(eventId);
    },
    async upsertSubscription(row) {
      subs.set(row.stripeSubscriptionId, row);
    },
    async insertPurchase(row) {
      if (purchases.has(row.stripeSessionId)) return false;
      purchases.set(row.stripeSessionId, normalize(row));
      return true;
    },
    async getEntitlementRows(userId) {
      return {
        subs: [...subs.values()].filter((s) => s.userId === userId),
        purchases: [...purchases.values()].filter((p) => p.userId === userId),
      };
    },
    async setPurchaseStatusByPaymentIntent(paymentIntentId, status: PurchaseStatus, from) {
      let n = 0;
      for (const [id, p] of purchases) {
        if (p.paymentIntentId !== paymentIntentId) continue;
        if (from && !from.includes(p.status ?? 'paid')) continue;
        purchases.set(id, { ...p, status });
        n += 1;
      }
      return n;
    },
    async getCreditBalance(userId) {
      return balanceOf(userId);
    },
    async consumeCredit(userId, amount) {
      if (balanceOf(userId) < amount) {
        throw new BillingError('insufficient_credits', `额度不足：剩余 ${balanceOf(userId)}，需要 ${amount}`);
      }
      let remaining = amount;
      for (const row of paidCreditRows(userId)) {
        if (remaining <= 0) break;
        const take = Math.min(remaining, (row.creditsTotal ?? 0) - (row.creditsUsed ?? 0));
        purchases.set(row.stripeSessionId, { ...row, creditsUsed: (row.creditsUsed ?? 0) + take });
        remaining -= take;
      }
      return balanceOf(userId);
    },
    async listCustomers(limit, offset) {
      return [...customers.values()]
        .sort((a, b) => a.userId.localeCompare(b.userId))
        .slice(offset, offset + limit);
    },
    dump() {
      return {
        customers: [...customers.values()],
        subs: [...subs.values()],
        purchases: [...purchases.values()],
        events: [...events.keys()],
      };
    },
  };
}
