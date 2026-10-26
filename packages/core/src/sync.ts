import type Stripe from 'stripe';
import type { BillingContext } from './config.js';
import { resolveUserByCustomerId } from './customers.js';
import { BillingError, isStripeError, wrapStripeError } from './errors.js';
import { listAll } from './paging.js';
import { subscriptionPlanKey } from './plans.js';
import { recordPurchaseFromSession, sessionUserAndPlan } from './purchases.js';

/**
 * API 2025-03-31.basil 起 current_period_end 从 Subscription 移到了 SubscriptionItem。
 * 取所有 item 的最大周期结束时间。
 */
function periodEndOf(sub: Stripe.Subscription): Date | null {
  let max = 0;
  for (const item of sub.items.data) {
    if (item.current_period_end && item.current_period_end > max) max = item.current_period_end;
  }
  return max > 0 ? new Date(max * 1000) : null;
}

/**
 * ★ 全套件唯一的订阅状态写入口。
 * 从 Stripe 拉取该 customer 的订阅真相并 upsert 本地表 (本地库只是读副本)。
 * webhook 与成功回跳页都调它;幂等，可重复调用。
 */
export async function syncStripeToDb(ctx: BillingContext, stripeCustomerId: string): Promise<void> {
  const userId = await resolveUserByCustomerId(ctx, stripeCustomerId);
  if (!userId) {
    ctx.logger.warn('billing.sync.user_not_found', { stripeCustomerId });
    return;
  }

  const subs = await listAll((startingAfter) =>
    ctx.stripe.subscriptions.list({
      customer: stripeCustomerId,
      status: 'all',
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    }),
  );

  for (const sub of subs) {
    const planKey = subscriptionPlanKey(ctx, sub);
    if (!planKey) {
      ctx.logger.warn('billing.sync.plan_unresolved', { subscriptionId: sub.id, stripeCustomerId });
    }
    await ctx.storage.upsertSubscription({
      stripeSubscriptionId: sub.id,
      userId,
      planKey: planKey ?? 'unknown',
      status: sub.status,
      currentPeriodEnd: periodEndOf(sub),
      cancelAtPeriodEnd: sub.cancel_at_period_end,
      raw: sub,
    });
  }

  const activeCount = subs.filter((s) => s.status === 'active' || s.status === 'trialing').length;
  ctx.logger.info('billing.sync.completed', {
    stripeCustomerId,
    userId,
    totalSubscriptions: subs.length,
    activeSubscriptions: activeCount,
  });
}

export interface SyncCheckoutSessionOptions {
  /** 当前登录用户。提供后会校验该会话属于此用户(成功回跳页必传,防止用别人的 session_id 触发同步) */
  userId?: string;
}

/**
 * 成功回跳页兜底:按 checkout session id 同步。
 * 订阅 → syncStripeToDb;买断 → 落 purchase(幂等,且仅在资金已到账时)。
 * 权益授予依然以 webhook 为准,这里只是防延迟。
 */
export async function syncCheckoutSession(
  ctx: BillingContext,
  sessionId: string,
  options?: SyncCheckoutSessionOptions,
): Promise<{ recorded: boolean }> {
  if (!/^cs_[a-zA-Z0-9_]+$/.test(sessionId)) {
    throw new BillingError('invalid_request', '非法的 checkout session id');
  }
  let session;
  try {
    session = await ctx.stripe.checkout.sessions.retrieve(sessionId);
  } catch (err) {
    // 格式合法但不存在 → 404,而不是把 Stripe 的 resource_missing 当成 502
    if (isStripeError(err) && err.code === 'resource_missing') {
      throw new BillingError('not_found', `checkout 会话不存在:${sessionId}`);
    }
    throw wrapStripeError(err, '查询 checkout 会话失败');
  }

  const { userId } = sessionUserAndPlan(session);
  if (options?.userId && userId !== options.userId) {
    throw new BillingError('forbidden', '该 checkout 会话不属于当前用户');
  }

  if (session.status !== 'complete') {
    ctx.logger.info('billing.sync.session_not_complete', { sessionId, status: session.status });
    return { recorded: false };
  }

  const purchase = await recordPurchaseFromSession(ctx, session);
  const customerId = typeof session.customer === 'string' ? session.customer : session.customer?.id;
  if (customerId) await syncStripeToDb(ctx, customerId);
  return { recorded: purchase?.recorded ?? false };
}
