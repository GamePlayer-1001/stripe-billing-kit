import type Stripe from 'stripe';
import type { BillingContext, CheckoutCompletedContext } from './config.js';
import { runOnce } from './once.js';
import type { PurchaseRow, PurchaseStatus } from './storage/types.js';

type Session = Stripe.Checkout.Session;

/**
 * 资金是否已到账。
 * - paid                : 已付款
 * - no_payment_required : 0 元订单(100% 优惠券 / 试用),无需收款
 * - unpaid              : 延迟支付方式(银行转账 / 借记 / Boleto 等)尚未到账,
 *                         需等 checkout.session.async_payment_succeeded
 */
export function isSessionPaid(session: Pick<Session, 'payment_status'>): boolean {
  return session.payment_status === 'paid' || session.payment_status === 'no_payment_required';
}

function intMeta(meta: Record<string, string> | null | undefined, key: string): number | undefined {
  const raw = meta?.[key];
  if (raw === undefined || raw === '') return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : undefined;
}

export function sessionUserAndPlan(session: Session): { userId: string | null; planKey: string | null } {
  return {
    userId: session.metadata?.userId ?? session.client_reference_id ?? null,
    planKey: session.metadata?.planKey ?? null,
  };
}

function paymentIntentIdOf(session: Session): string | null {
  const pi = session.payment_intent;
  if (!pi) return null;
  return typeof pi === 'string' ? pi : pi.id;
}

/**
 * 一次性购买(mode=payment)的 PurchaseRow。metadata / 数量 / 额度 / 入账时间 / PaymentIntent
 * 全部在这里落齐 —— daily 有效期、额度余额、退款回查都依赖这些字段。
 */
export function buildPurchaseRow(ctx: BillingContext, session: Session, now: Date = new Date()): PurchaseRow | null {
  const { userId, planKey } = sessionUserAndPlan(session);
  if (!userId || !planKey) return null;

  const plan = ctx.plansByKey.get(planKey);
  const quantity = intMeta(session.metadata, 'quantity') ?? 1;
  let creditsTotal = 0;
  if (plan?.type === 'credit_package') {
    creditsTotal = intMeta(session.metadata, 'creditAmount') ?? (plan.creditAmount ?? 0) * quantity;
  }

  return {
    stripeSessionId: session.id,
    userId,
    planKey,
    amountTotal: session.amount_total ?? 0,
    currency: (session.currency ?? 'usd').toLowerCase(),
    createdAt: now,
    metadata: { ...(session.metadata ?? {}) },
    status: 'paid',
    paymentIntentId: paymentIntentIdOf(session),
    quantity,
    creditsTotal,
    creditsUsed: 0,
  };
}

/** 比这更晚才处理到的 Checkout 会话,先回查支付结果(退款 / 争议可能早于入库发生) */
const LATE_PROCESSING_SECONDS = 5 * 60;

/**
 * 迟到处理时回查 PaymentIntent 的最新状态,避免「退款 / 争议事件先于购买入库」导致已退款的购买被记成 paid。
 * 正常流程(会话刚完成)不额外调用 Stripe;回查失败(例如 Restricted Key 无 PaymentIntents 读权限)按 paid 处理。
 */
async function initialPurchaseStatus(ctx: BillingContext, session: Session): Promise<PurchaseStatus> {
  const pi = paymentIntentIdOf(session);
  const created = typeof session.created === 'number' ? session.created : null;
  if (!pi || created === null || Date.now() / 1000 - created < LATE_PROCESSING_SECONDS) return 'paid';
  try {
    const intent = await ctx.stripe.paymentIntents.retrieve(pi, { expand: ['latest_charge'] });
    const charge = intent.latest_charge && typeof intent.latest_charge !== 'string' ? intent.latest_charge : null;
    if (!charge) return 'paid';
    if (charge.refunded) return 'refunded';
    if (charge.disputed) {
      const dispute = (await ctx.stripe.disputes.list({ payment_intent: pi, limit: 1 })).data[0];
      if (!dispute || dispute.status === 'won') return 'paid';
      return dispute.status === 'lost' ? 'refunded' : 'disputed';
    }
    return 'paid';
  } catch (err) {
    ctx.logger.warn('billing.purchase.status_lookup_failed', { sessionId: session.id, paymentIntentId: pi, err: String(err) });
    return 'paid';
  }
}

/**
 * 记录一次性购买(幂等)。仅当 mode=payment 且资金已到账才会入库。
 * @returns recorded=本次是否新插入;null=不是需要入库的会话
 */
export async function recordPurchaseFromSession(
  ctx: BillingContext,
  session: Session,
): Promise<{ recorded: boolean } | null> {
  if (session.mode !== 'payment') return null;
  if (!isSessionPaid(session)) {
    ctx.logger.info('billing.purchase.awaiting_payment', { sessionId: session.id, paymentStatus: session.payment_status });
    return null;
  }
  const row = buildPurchaseRow(ctx, session);
  if (!row) {
    ctx.logger.warn('billing.purchase.missing_metadata', { sessionId: session.id });
    return null;
  }
  row.status = await initialPurchaseStatus(ctx, session);
  const inserted = await ctx.storage.insertPurchase(row);
  return { recorded: inserted !== false };
}

/**
 * 投递 onCheckoutCompleted 钩子,按会话只投递一次(webhook / reconcile 共用同一个投递标记)。
 * 钩子抛错 → 释放标记并抛出,调用方(webhook 重试 / 下次 reconcile)会再投递。
 * 返回 false 表示没有可投递的钩子 / 已投递过。
 */
export async function deliverCheckoutCompletedHook(ctx: BillingContext, session: Session): Promise<boolean> {
  const hook = ctx.config.hooks?.onCheckoutCompleted;
  const hookCtx = hook ? checkoutCompletedContext(ctx, session) : null;
  if (!hook || !hookCtx) return false;
  const outcome = await runOnce(ctx, `hook:checkout:${session.id}`, 'hook.checkout_completed', async () => {
    await hook(hookCtx);
  });
  return outcome === 'done';
}

/** onCheckoutCompleted 钩子上下文(无 userId/planKey 元数据的会话返回 null) */
export function checkoutCompletedContext(ctx: BillingContext, session: Session): CheckoutCompletedContext | null {
  const { userId, planKey } = sessionUserAndPlan(session);
  if (!userId || !planKey) return null;
  const plan = ctx.plansByKey.get(planKey);
  return {
    userId,
    planKey,
    planType: plan?.type ?? 'unknown',
    mode: session.mode === 'payment' ? 'payment' : 'subscription',
    sessionId: session.id,
    amountTotal: session.amount_total,
    currency: session.currency,
    quantity: intMeta(session.metadata, 'quantity'),
    creditAmount: intMeta(session.metadata, 'creditAmount'),
    amountCents: intMeta(session.metadata, 'amountCents'),
  };
}
