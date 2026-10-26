import type Stripe from 'stripe';
import type { BillingContext } from './config.js';
import { BillingError } from './errors.js';
import { runOnce } from './once.js';
import { invalidateCatalogCache } from './catalog.js';
import { syncStripeToDb } from './sync.js';
import { resolveUserByCustomerId } from './customers.js';
import { subscriptionPlanKey } from './plans.js';
import { deliverCheckoutCompletedHook, isSessionPaid, recordPurchaseFromSession, sessionUserAndPlan } from './purchases.js';
import { COMMISSION_EVENT_TYPES, handleCommissionEvent } from './commission/events.js';

export interface WebhookResult {
  received: true;
  duplicate?: boolean;
  ignored?: boolean;
}

/** 主管线(权益 / 目录 / 购买)处理的事件 */
const CORE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.resumed',
  'invoice.paid',
  'invoice.payment_failed',
  'price.created',
  'price.updated',
  'product.updated',
  'charge.refunded',
  'charge.dispute.created',
  'charge.dispute.closed',
]);

/** 事件创建时间距今超过它,视为迟到投递(重试 / 故障恢复) */
const LATE_EVENT_SECONDS = 5 * 60;

function customerIdOf(obj: { customer?: string | Stripe.Customer | Stripe.DeletedCustomer | null }): string | null {
  if (!obj.customer) return null;
  return typeof obj.customer === 'string' ? obj.customer : obj.customer.id;
}

function paymentIntentIdOf(pi: string | { id: string } | null | undefined): string | null {
  if (!pi) return null;
  return typeof pi === 'string' ? pi : pi.id;
}

async function handleCheckoutCompleted(
  ctx: BillingContext,
  event: Stripe.CheckoutSessionCompletedEvent | Stripe.CheckoutSessionAsyncPaymentSucceededEvent,
): Promise<void> {
  const session = event.data.object;

  if (session.mode === 'setup') {
    ctx.logger.info('billing.webhook.setup_session_ignored', { sessionId: session.id });
    return;
  }

  const paid = isSessionPaid(session);
  if (session.mode === 'payment') {
    // 延迟支付方式:此时资金未到账,不授予权益;等 async_payment_succeeded 再入库
    if (!paid) {
      ctx.logger.info('billing.webhook.awaiting_async_payment', { sessionId: session.id });
      return;
    }
    await recordPurchaseFromSession(ctx, session);
  } else {
    const customerId = customerIdOf(session);
    if (customerId) await syncStripeToDb(ctx, customerId);
  }

  if (!paid) return;
  await deliverCheckoutCompletedHook(ctx, session);
}

async function handleAsyncPaymentFailed(
  ctx: BillingContext,
  event: Stripe.CheckoutSessionAsyncPaymentFailedEvent,
): Promise<void> {
  const session = event.data.object;
  const { userId, planKey } = sessionUserAndPlan(session);
  ctx.logger.warn('billing.webhook.async_payment_failed', { sessionId: session.id, userId, planKey });
  await ctx.config.hooks?.onCheckoutFailed?.({ userId, planKey, sessionId: session.id });
}

async function handleSubscriptionEvent(
  ctx: BillingContext,
  event:
    | Stripe.CustomerSubscriptionCreatedEvent
    | Stripe.CustomerSubscriptionUpdatedEvent
    | Stripe.CustomerSubscriptionDeletedEvent
    | Stripe.CustomerSubscriptionPausedEvent
    | Stripe.CustomerSubscriptionResumedEvent,
): Promise<void> {
  const sub = event.data.object;
  const customerId = customerIdOf(sub);
  if (!customerId) return;

  await syncStripeToDb(ctx, customerId);

  const userId = await resolveUserByCustomerId(ctx, customerId);
  if (!userId) return;

  const hookCtx = {
    userId,
    // 与 syncStripeToDb 同一解析口径(按实际价格,Portal 换套餐后 metadata 过期也不会误报)
    planKey: subscriptionPlanKey(ctx, sub),
    status: sub.status,
    cancelAtPeriodEnd: sub.cancel_at_period_end,
    stripeSubscriptionId: sub.id,
  };
  if (event.type === 'customer.subscription.deleted') {
    await ctx.config.hooks?.onSubscriptionCanceled?.(hookCtx);
  } else {
    await ctx.config.hooks?.onSubscriptionChanged?.(hookCtx);
  }
}

async function handleInvoiceEvent(
  ctx: BillingContext,
  event: Stripe.InvoicePaidEvent | Stripe.InvoicePaymentFailedEvent,
): Promise<void> {
  const invoice = event.data.object;
  const customerId = customerIdOf(invoice);
  if (!customerId) return;

  await syncStripeToDb(ctx, customerId);

  if (event.type === 'invoice.payment_failed') {
    const userId = await resolveUserByCustomerId(ctx, customerId);
    await ctx.config.hooks?.onPaymentFailed?.({
      userId,
      stripeCustomerId: customerId,
      invoiceId: invoice.id ?? '',
    });
  }
}

/** 全额退款 → 撤销对应一次性购买的权益(部分退款不撤销,由业务自行裁量) */
async function handleChargeRefunded(ctx: BillingContext, event: Stripe.ChargeRefundedEvent): Promise<void> {
  const charge = event.data.object;
  if (!charge.refunded) {
    ctx.logger.info('billing.webhook.partial_refund_ignored', { chargeId: charge.id });
    return;
  }
  const pi = paymentIntentIdOf(charge.payment_intent);
  if (!pi) return;
  await setPurchaseStatus(ctx, pi, 'refunded', ['paid', 'disputed']);
}

/** 争议:发起即冻结权益(disputed);结案胜诉恢复,败诉按退款处理 */
async function handleDispute(
  ctx: BillingContext,
  event: Stripe.ChargeDisputeCreatedEvent | Stripe.ChargeDisputeClosedEvent,
): Promise<void> {
  let dispute = event.data.object;
  const pi = paymentIntentIdOf(dispute.payment_intent as string | { id: string } | null | undefined);
  if (!pi) return;
  if (event.type === 'charge.dispute.created') {
    // 事件被重试 / 延迟投递时,dispute 可能早已结案:以 Stripe 上的当前状态为准,别把已胜诉的购买重新冻结
    if (typeof event.created === 'number' && Date.now() / 1000 - event.created > LATE_EVENT_SECONDS) {
      try {
        dispute = await ctx.stripe.disputes.retrieve(dispute.id);
      } catch (err) {
        ctx.logger.warn('billing.webhook.dispute_lookup_failed', { disputeId: dispute.id, err: String(err) });
      }
    }
    if (dispute.status === 'won') return;
    if (dispute.status === 'lost') {
      await setPurchaseStatus(ctx, pi, 'refunded', ['disputed', 'paid']);
      return;
    }
    await setPurchaseStatus(ctx, pi, 'disputed', ['paid']);
  } else if (dispute.status === 'lost') {
    await setPurchaseStatus(ctx, pi, 'refunded', ['disputed', 'paid']);
  } else {
    await setPurchaseStatus(ctx, pi, 'paid', ['disputed']);
  }
}

async function setPurchaseStatus(
  ctx: BillingContext,
  paymentIntentId: string,
  status: 'paid' | 'refunded' | 'disputed',
  from: Array<'paid' | 'refunded' | 'disputed'>,
): Promise<void> {
  if (!ctx.storage.setPurchaseStatusByPaymentIntent) {
    ctx.logger.warn('billing.webhook.storage_missing_setPurchaseStatus', { paymentIntentId, status });
    return;
  }
  const n = await ctx.storage.setPurchaseStatusByPaymentIntent(paymentIntentId, status, from);
  ctx.logger.info('billing.webhook.purchase_status_updated', { paymentIntentId, status, affected: n });
}

async function dispatchCore(ctx: BillingContext, event: Stripe.Event): Promise<void> {
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      await handleCheckoutCompleted(ctx, event);
      break;
    case 'checkout.session.async_payment_failed':
      await handleAsyncPaymentFailed(ctx, event);
      break;
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
    case 'customer.subscription.paused':
    case 'customer.subscription.resumed':
      await handleSubscriptionEvent(ctx, event);
      break;
    case 'invoice.paid':
    case 'invoice.payment_failed':
      await handleInvoiceEvent(ctx, event);
      break;
    case 'price.created':
    case 'price.updated':
    case 'product.updated':
      invalidateCatalogCache(ctx);
      break;
    case 'charge.refunded':
      await handleChargeRefunded(ctx, event);
      break;
    case 'charge.dispute.created':
    case 'charge.dispute.closed':
      await handleDispute(ctx, event);
      break;
    default:
      break;
  }
}

/**
 * Webhook 处理管线(见 ARCHITECTURE.md 4.5):
 *
 *   verify(raw body) → [主管线阶段] claim → dispatch → complete
 *                    → [佣金阶段(可选)] claim(`<event.id>#commission`) → 计佣/追回 → complete
 *
 * - 任一阶段抛错:释放该阶段的认领并向上抛,适配器返回 500,Stripe 会重发整个事件;
 *   已完成的阶段重发时被识别为 duplicate 跳过,只重跑失败的阶段(主管线钩子不会因佣金失败而重复触发)。
 * - 钩子为 at-least-once:主管线阶段内部某一步失败重试时,已执行过的钩子可能再次触发,需实现幂等。
 * - 抛 BillingError('webhook_verification') 时适配器应返回 400。
 */
export async function handleWebhookRequest(
  ctx: BillingContext,
  rawBody: string | Buffer,
  signature: string | null,
): Promise<WebhookResult> {
  if (!signature) throw new BillingError('webhook_verification', '缺少 stripe-signature 请求头');

  let event: Stripe.Event;
  try {
    event = await ctx.stripe.webhooks.constructEventAsync(rawBody, signature, ctx.config.stripe.webhookSecret);
  } catch (err) {
    throw new BillingError('webhook_verification', `webhook 验签失败:${String(err)}`);
  }

  const engine = ctx.config.commission?.engine;
  const runCore = CORE_EVENT_TYPES.has(event.type);
  const runCommission = !!engine && COMMISSION_EVENT_TYPES.has(event.type);

  if (!runCore && !runCommission) {
    ctx.logger.info('billing.webhook.ignored', { type: event.type });
    return { received: true, ignored: true };
  }

  ctx.logger.info('billing.webhook.received', { eventId: event.id, type: event.type });

  const outcomes: Array<'done' | 'duplicate'> = [];
  if (runCore) {
    outcomes.push(await runOnce(ctx, event.id, event.type, () => dispatchCore(ctx, event)));
  }
  if (runCommission && engine) {
    outcomes.push(
      await runOnce(ctx, `${event.id}#commission`, event.type, async () => {
        await handleCommissionEvent(ctx, engine, event);
      }),
    );
  }

  return outcomes.every((o) => o === 'duplicate') ? { received: true, duplicate: true } : { received: true };
}
