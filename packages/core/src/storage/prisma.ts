import { BillingError } from '../errors.js';
import type { PurchaseRow, PurchaseStatus, StorageAdapter } from './types.js';

/**
 * 结构化兼容 PrismaClient(模型定义见 templates/schema/billing.prisma)。
 * 用 any 换取零依赖:产品侧传入真实 PrismaClient 即可,类型安全由模型模板保证。
 */
export interface PrismaLike {
  billingCustomer: any;
  billingSubscription: any;
  billingPurchase: any;
  billingEvent: any;
}

function toPurchaseRow(r: any): PurchaseRow {
  return {
    stripeSessionId: r.stripeSessionId,
    userId: r.userId,
    planKey: r.planKey,
    amountTotal: r.amountTotal,
    currency: r.currency,
    createdAt: r.purchasedAt ? new Date(r.purchasedAt) : undefined,
    metadata: (r.metadata as Record<string, string> | null) ?? {},
    status: (r.status ?? 'paid') as PurchaseStatus,
    paymentIntentId: r.paymentIntentId ?? null,
    quantity: r.quantity ?? 1,
    creditsTotal: r.creditsTotal ?? 0,
    creditsUsed: r.creditsUsed ?? 0,
  };
}

export function prismaStorage(prisma: PrismaLike): StorageAdapter {
  const creditRows = async (userId: string): Promise<Array<{ id: string; avail: number; used: number }>> => {
    const rows: any[] = await prisma.billingPurchase.findMany({
      where: { userId, status: 'paid' },
      orderBy: [{ purchasedAt: 'asc' }, { stripeSessionId: 'asc' }],
    });
    return rows
      .filter((r) => (r.creditsTotal ?? 0) > (r.creditsUsed ?? 0))
      .map((r) => ({ id: r.stripeSessionId, avail: r.creditsTotal - r.creditsUsed, used: r.creditsUsed }));
  };

  return {
    async getCustomerByUserId(userId) {
      const row = await prisma.billingCustomer.findUnique({ where: { userId } });
      return row ? { userId: row.userId, stripeCustomerId: row.stripeCustomerId } : null;
    },

    async getCustomerByStripeCustomerId(stripeCustomerId) {
      const row = await prisma.billingCustomer.findUnique({ where: { stripeCustomerId } });
      return row ? { userId: row.userId, stripeCustomerId: row.stripeCustomerId } : null;
    },

    async upsertCustomer(row) {
      await prisma.billingCustomer.upsert({
        where: { userId: row.userId },
        create: { userId: row.userId, stripeCustomerId: row.stripeCustomerId },
        update: { stripeCustomerId: row.stripeCustomerId },
      });
    },

    async claimEvent(eventId, type, opts) {
      const now = new Date();
      try {
        await prisma.billingEvent.create({
          data: { stripeEventId: eventId, type, status: 'processing', claimedAt: now },
        });
        return true;
      } catch (err: any) {
        // P2002 = Prisma 唯一约束冲突 → 已存在:仅当「处理中」且租约过期才允许重新认领
        if (err?.code !== 'P2002') throw err;
        const staleBefore = new Date(now.getTime() - (opts?.leaseSeconds ?? 300) * 1000);
        const res = await prisma.billingEvent.updateMany({
          where: { stripeEventId: eventId, status: 'processing', claimedAt: { lt: staleBefore } },
          data: { claimedAt: now, type },
        });
        return (res?.count ?? 0) > 0;
      }
    },

    async completeEvent(eventId) {
      await prisma.billingEvent.updateMany({
        where: { stripeEventId: eventId },
        data: { status: 'processed', processedAt: new Date() },
      });
    },

    async releaseEvent(eventId) {
      await prisma.billingEvent.deleteMany({ where: { stripeEventId: eventId, status: 'processing' } });
    },

    async upsertSubscription(row) {
      const data = {
        userId: row.userId,
        planKey: row.planKey,
        status: row.status,
        currentPeriodEnd: row.currentPeriodEnd,
        cancelAtPeriodEnd: row.cancelAtPeriodEnd,
        raw: row.raw as object,
        syncedAt: new Date(),
      };
      await prisma.billingSubscription.upsert({
        where: { stripeSubscriptionId: row.stripeSubscriptionId },
        create: { stripeSubscriptionId: row.stripeSubscriptionId, ...data },
        update: data,
      });
    },

    async insertPurchase(row) {
      try {
        await prisma.billingPurchase.create({
          data: {
            stripeSessionId: row.stripeSessionId,
            userId: row.userId,
            planKey: row.planKey,
            amountTotal: row.amountTotal,
            currency: row.currency,
            ...(row.createdAt ? { purchasedAt: row.createdAt } : {}),
            metadata: row.metadata ?? {},
            status: row.status ?? 'paid',
            paymentIntentId: row.paymentIntentId ?? null,
            quantity: row.quantity ?? 1,
            creditsTotal: row.creditsTotal ?? 0,
            creditsUsed: row.creditsUsed ?? 0,
          },
        });
        return true;
      } catch (err: any) {
        if (err?.code !== 'P2002') throw err; // 幂等:重复插入静默忽略
        return false;
      }
    },

    async getEntitlementRows(userId) {
      const [subs, purchases] = await Promise.all([
        prisma.billingSubscription.findMany({ where: { userId } }),
        prisma.billingPurchase.findMany({ where: { userId } }),
      ]);
      return {
        subs: subs.map((r: any) => ({
          stripeSubscriptionId: r.stripeSubscriptionId,
          userId: r.userId,
          planKey: r.planKey,
          status: r.status,
          currentPeriodEnd: r.currentPeriodEnd,
          cancelAtPeriodEnd: r.cancelAtPeriodEnd,
          raw: r.raw,
        })),
        purchases: purchases.map(toPurchaseRow),
      };
    },

    async setPurchaseStatusByPaymentIntent(paymentIntentId, status, from) {
      const res = await prisma.billingPurchase.updateMany({
        where: { paymentIntentId, ...(from?.length ? { status: { in: from } } : {}) },
        data: { status },
      });
      return res?.count ?? 0;
    },

    async getCreditBalance(userId) {
      const rows = await creditRows(userId);
      return rows.reduce((sum, r) => sum + r.avail, 0);
    },

    async consumeCredit(userId, amount) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const rows = await creditRows(userId);
        const total = rows.reduce((sum, r) => sum + r.avail, 0);
        if (total < amount) {
          throw new BillingError('insufficient_credits', `额度不足：剩余 ${total}，需要 ${amount}`);
        }

        // 乐观并发:以「读到的 creditsUsed」作为 where 条件做 CAS,并发冲突 count=0 → 回滚重试
        const taken: Array<{ id: string; from: number; to: number }> = [];
        const rollback = async () => {
          for (const t of taken.splice(0)) {
            // decrement 是数据库侧原子自减,即使该行期间又被并发扣减也不会丢失他人的扣减
            await prisma.billingPurchase.updateMany({
              where: { stripeSessionId: t.id },
              data: { creditsUsed: { decrement: t.to - t.from } },
            });
          }
        };
        let remaining = amount;
        let conflicted = false;
        try {
          for (const r of rows) {
            if (remaining <= 0) break;
            const take = Math.min(remaining, r.avail);
            const res = await prisma.billingPurchase.updateMany({
              where: { stripeSessionId: r.id, status: 'paid', creditsUsed: r.used },
              data: { creditsUsed: r.used + take },
            });
            if ((res?.count ?? 0) === 0) {
              conflicted = true;
              break;
            }
            taken.push({ id: r.id, from: r.used, to: r.used + take });
            remaining -= take;
          }
        } catch (err) {
          // 中途出错:补偿已扣部分再抛,保证「要么全扣要么不扣」
          await rollback().catch(() => undefined);
          throw err;
        }
        if (!conflicted) {
          const after = await creditRows(userId);
          return after.reduce((sum, r) => sum + r.avail, 0);
        }
        await rollback();
      }
      throw new BillingError('busy', '额度扣减遇到持续并发冲突,请重试');
    },

    async listCustomers(limit, offset) {
      const rows = await prisma.billingCustomer.findMany({
        orderBy: { userId: 'asc' },
        take: limit,
        skip: offset,
      });
      return rows.map((r: any) => ({ userId: r.userId, stripeCustomerId: r.stripeCustomerId }));
    },
  };
}
