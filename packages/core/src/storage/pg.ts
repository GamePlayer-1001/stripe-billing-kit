import { BillingError } from '../errors.js';
import type { PurchaseRow, PurchaseStatus, StorageAdapter, SubscriptionRow } from './types.js';

/** 结构化兼容 node-postgres 的 Pool/Client,避免对 pg 的硬依赖 */
export interface PgLike {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

const PURCHASE_COLUMNS = `stripe_session_id, user_id, plan_key, amount_total, currency, purchased_at,
  metadata, status, payment_intent_id, quantity, credits_total, credits_used`;

function toPurchaseRow(r: any): PurchaseRow {
  return {
    stripeSessionId: r.stripe_session_id,
    userId: r.user_id,
    planKey: r.plan_key,
    amountTotal: r.amount_total,
    currency: r.currency,
    createdAt: r.purchased_at ? new Date(r.purchased_at) : undefined,
    metadata: (typeof r.metadata === 'string' ? JSON.parse(r.metadata) : r.metadata) ?? {},
    status: (r.status ?? 'paid') as PurchaseStatus,
    paymentIntentId: r.payment_intent_id ?? null,
    quantity: r.quantity ?? 1,
    creditsTotal: r.credits_total ?? 0,
    creditsUsed: r.credits_used ?? 0,
  };
}

/**
 * Postgres 存储实现。建表 SQL 见 templates/schema/billing.sql。
 *
 * 幂等关键点:
 * - claimEvent 用 INSERT … ON CONFLICT 的原子性防重,并支持「处理中」租约过期后重新认领;
 * - insertPurchase 用 ON CONFLICT DO NOTHING;
 * - consumeCredit 用「受保护的原子自增」(credits_used + n <= credits_total)逐行扣减,失败整体回滚,
 *   并发下不会超扣。
 */
export function pgStorage(db: PgLike): StorageAdapter {
  const creditBalance = async (userId: string): Promise<number> => {
    const { rows } = await db.query(
      `SELECT COALESCE(SUM(credits_total - credits_used), 0)::bigint AS balance
       FROM billing_purchases
       WHERE user_id = $1 AND status = 'paid' AND credits_total > credits_used`,
      [userId],
    );
    return Number(rows[0]?.balance ?? 0);
  };

  return {
    async getCustomerByUserId(userId) {
      const { rows } = await db.query(
        'SELECT user_id, stripe_customer_id FROM billing_customers WHERE user_id = $1',
        [userId],
      );
      const row = rows[0];
      return row ? { userId: row.user_id, stripeCustomerId: row.stripe_customer_id } : null;
    },

    async getCustomerByStripeCustomerId(stripeCustomerId) {
      const { rows } = await db.query(
        'SELECT user_id, stripe_customer_id FROM billing_customers WHERE stripe_customer_id = $1',
        [stripeCustomerId],
      );
      const row = rows[0];
      return row ? { userId: row.user_id, stripeCustomerId: row.stripe_customer_id } : null;
    },

    async upsertCustomer(row) {
      await db.query(
        `INSERT INTO billing_customers (user_id, stripe_customer_id)
         VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET stripe_customer_id = EXCLUDED.stripe_customer_id`,
        [row.userId, row.stripeCustomerId],
      );
    },

    async claimEvent(eventId, type, opts) {
      const now = new Date();
      const staleBefore = new Date(now.getTime() - (opts?.leaseSeconds ?? 300) * 1000);
      const { rowCount } = await db.query(
        `INSERT INTO billing_events (stripe_event_id, type, status, claimed_at)
         VALUES ($1, $2, 'processing', $3)
         ON CONFLICT (stripe_event_id) DO UPDATE
           SET status = 'processing', claimed_at = $3, type = EXCLUDED.type
           WHERE billing_events.status = 'processing' AND billing_events.claimed_at < $4`,
        [eventId, type, now, staleBefore],
      );
      return (rowCount ?? 0) > 0;
    },

    async completeEvent(eventId) {
      await db.query(
        `UPDATE billing_events SET status = 'processed', processed_at = now() WHERE stripe_event_id = $1`,
        [eventId],
      );
    },

    async releaseEvent(eventId) {
      await db.query(`DELETE FROM billing_events WHERE stripe_event_id = $1 AND status = 'processing'`, [eventId]);
    },

    async upsertSubscription(row: SubscriptionRow) {
      await db.query(
        `INSERT INTO billing_subscriptions
           (stripe_subscription_id, user_id, plan_key, status, current_period_end, cancel_at_period_end, raw, synced_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now())
         ON CONFLICT (stripe_subscription_id) DO UPDATE SET
           user_id = EXCLUDED.user_id,
           plan_key = EXCLUDED.plan_key,
           status = EXCLUDED.status,
           current_period_end = EXCLUDED.current_period_end,
           cancel_at_period_end = EXCLUDED.cancel_at_period_end,
           raw = EXCLUDED.raw,
           synced_at = now()`,
        [
          row.stripeSubscriptionId,
          row.userId,
          row.planKey,
          row.status,
          row.currentPeriodEnd,
          row.cancelAtPeriodEnd,
          JSON.stringify(row.raw),
        ],
      );
    },

    async insertPurchase(row) {
      const { rowCount } = await db.query(
        `INSERT INTO billing_purchases
           (stripe_session_id, user_id, plan_key, amount_total, currency, purchased_at,
            metadata, status, payment_intent_id, quantity, credits_total, credits_used)
         VALUES ($1, $2, $3, $4, $5, COALESCE($6, now()), $7, $8, $9, $10, $11, $12)
         ON CONFLICT (stripe_session_id) DO NOTHING`,
        [
          row.stripeSessionId,
          row.userId,
          row.planKey,
          row.amountTotal,
          row.currency,
          row.createdAt ?? null,
          JSON.stringify(row.metadata ?? {}),
          row.status ?? 'paid',
          row.paymentIntentId ?? null,
          row.quantity ?? 1,
          row.creditsTotal ?? 0,
          row.creditsUsed ?? 0,
        ],
      );
      return (rowCount ?? 0) > 0;
    },

    async getEntitlementRows(userId) {
      const [subsRes, purchasesRes] = await Promise.all([
        db.query(
          `SELECT stripe_subscription_id, user_id, plan_key, status, current_period_end, cancel_at_period_end, raw
           FROM billing_subscriptions WHERE user_id = $1`,
          [userId],
        ),
        db.query(`SELECT ${PURCHASE_COLUMNS} FROM billing_purchases WHERE user_id = $1`, [userId]),
      ]);
      return {
        subs: subsRes.rows.map((r) => ({
          stripeSubscriptionId: r.stripe_subscription_id,
          userId: r.user_id,
          planKey: r.plan_key,
          status: r.status,
          currentPeriodEnd: r.current_period_end ? new Date(r.current_period_end) : null,
          cancelAtPeriodEnd: r.cancel_at_period_end,
          raw: typeof r.raw === 'string' ? JSON.parse(r.raw) : r.raw,
        })),
        purchases: purchasesRes.rows.map(toPurchaseRow),
      };
    },

    async setPurchaseStatusByPaymentIntent(paymentIntentId, status, from) {
      const { rowCount } = from?.length
        ? await db.query(
            `UPDATE billing_purchases SET status = $2 WHERE payment_intent_id = $1 AND status = ANY($3)`,
            [paymentIntentId, status, from],
          )
        : await db.query(`UPDATE billing_purchases SET status = $2 WHERE payment_intent_id = $1`, [
            paymentIntentId,
            status,
          ]);
      return rowCount ?? 0;
    },

    async getCreditBalance(userId) {
      return creditBalance(userId);
    },

    async consumeCredit(userId, amount) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const { rows } = await db.query(
          `SELECT stripe_session_id, credits_total - credits_used AS avail
           FROM billing_purchases
           WHERE user_id = $1 AND status = 'paid' AND credits_total > credits_used
           ORDER BY purchased_at, stripe_session_id`,
          [userId],
        );
        const total = rows.reduce((sum: number, r: any) => sum + Number(r.avail), 0);
        if (total < amount) {
          throw new BillingError('insufficient_credits', `额度不足：剩余 ${total}，需要 ${amount}`);
        }

        const taken: Array<{ id: string; take: number }> = [];
        const rollback = async () => {
          for (const t of taken.splice(0)) {
            await db.query(`UPDATE billing_purchases SET credits_used = credits_used - $2 WHERE stripe_session_id = $1`, [
              t.id,
              t.take,
            ]);
          }
        };
        let remaining = amount;
        let conflicted = false;
        try {
          for (const r of rows) {
            if (remaining <= 0) break;
            const take = Math.min(remaining, Number(r.avail));
            // 受保护的原子自增:并发扣减时条件不成立 → rowCount=0
            const res = await db.query(
              `UPDATE billing_purchases SET credits_used = credits_used + $2
               WHERE stripe_session_id = $1 AND status = 'paid' AND credits_used + $2 <= credits_total`,
              [r.stripe_session_id, take],
            );
            if ((res.rowCount ?? 0) === 0) {
              conflicted = true;
              break;
            }
            taken.push({ id: r.stripe_session_id, take });
            remaining -= take;
          }
        } catch (err) {
          // 中途出错(连接断开 / 死锁 / 超时):补偿已扣部分再抛,保证「要么全扣要么不扣」
          await rollback().catch(() => undefined);
          throw err;
        }
        if (!conflicted) return creditBalance(userId);

        // 与并发扣减冲突:回滚本轮已扣部分后重试
        await rollback();
      }
      throw new BillingError('busy', '额度扣减遇到持续并发冲突,请重试');
    },

    async listCustomers(limit, offset) {
      const { rows } = await db.query(
        'SELECT user_id, stripe_customer_id FROM billing_customers ORDER BY user_id LIMIT $1 OFFSET $2',
        [limit, offset],
      );
      return rows.map((r) => ({ userId: r.user_id, stripeCustomerId: r.stripe_customer_id }));
    },
  };
}
