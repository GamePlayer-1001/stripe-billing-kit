import { createHash } from 'node:crypto';
import type { BillingContext } from './config.js';

export interface CustomerProfile {
  email?: string;
  name?: string;
}

/**
 * 取或建 user ↔ Stripe customer 映射(每产品一行/用户)。
 * profile(email/name)只在首次创建 customer 时写入,让收据/发票/Portal 有收件人。
 */
export async function getOrCreateCustomer(
  ctx: BillingContext,
  userId: string,
  profile?: CustomerProfile,
): Promise<string> {
  const existing = await ctx.storage.getCustomerByUserId(userId);
  if (existing) return existing.stripeCustomerId;

  const email = profile?.email?.trim() || undefined;
  const name = profile?.name?.trim() || undefined;
  // 幂等 key 带上 profile 摘要:同一用户同一资料重试不重复建,资料变化也不会触发「同 key 不同参数」错误
  const digest = createHash('sha256').update(JSON.stringify([email ?? null, name ?? null])).digest('hex').slice(0, 8);
  const rawKey = `bk:customer:${userId}:${digest}`;
  // Stripe 幂等 key 上限 255 字符:超长 userId 退化为哈希
  const idempotencyKey = rawKey.length <= 240 ? rawKey : `bk:customer:${createHash('sha256').update(rawKey).digest('hex')}`;
  const customer = await ctx.stripe.customers.create(
    { metadata: { userId }, ...(email ? { email } : {}), ...(name ? { name } : {}) },
    { idempotencyKey },
  );
  await ctx.storage.upsertCustomer({ userId, stripeCustomerId: customer.id });
  ctx.logger.info('billing.customer.created', { userId, stripeCustomerId: customer.id });
  return customer.id;
}

/** stripe customer id → userId(webhook 场景反查;库里没有则回查 Stripe metadata 兜底) */
export async function resolveUserByCustomerId(ctx: BillingContext, stripeCustomerId: string): Promise<string | null> {
  const row = await ctx.storage.getCustomerByStripeCustomerId(stripeCustomerId);
  if (row) return row.userId;

  try {
    const customer = await ctx.stripe.customers.retrieve(stripeCustomerId);
    const metaUserId = !customer.deleted ? customer.metadata?.userId : undefined;
    if (metaUserId) {
      // 该 userId 已绑定了另一个 customer → 不覆盖现有映射(防止同账号下手工建的 customer 劫持映射)
      const bound = await ctx.storage.getCustomerByUserId(metaUserId);
      if (bound && bound.stripeCustomerId !== stripeCustomerId) {
        ctx.logger.warn('billing.customer.mapping_conflict', {
          userId: metaUserId,
          stripeCustomerId,
          boundStripeCustomerId: bound.stripeCustomerId,
        });
        return null;
      }
      await ctx.storage.upsertCustomer({ userId: metaUserId, stripeCustomerId });
      return metaUserId;
    }
  } catch (err) {
    ctx.logger.warn('billing.customer.resolve_failed', { stripeCustomerId, err: String(err) });
  }
  return null;
}
