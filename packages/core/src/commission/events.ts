/**
 * Webhook 事件接入层（对应 docs/COMMISSION-SYSTEM-SPEC.md 2.3.2 / 5.3）
 *
 * 把 Stripe 事件归一到 TriggerScope 并触发佣金计算。**订单 ID 规则(保证退款能对上号)**:
 * - 一次性支付(one_time / credit_package / credit_variable / daily)→ orderId = Checkout Session ID
 *   (checkout.session.completed / async_payment_succeeded,资金到账后)
 * - 订阅类(含首付、试用转正后的第一笔、续费、按量账单)→ orderId = Invoice ID(invoice.paid)
 *   - 账期序号 = 该订阅已付款的周期账单数;第 1 个付款账期 → FIRST_PAYMENT,之后 → RECURRING_PAYMENT
 *     (试用转正后的第一笔实付同样是 FIRST_PAYMENT)
 *   - metered → USAGE_INVOICE
 * - 试用期内的 0 元账单 / 0 元订单不计佣
 *
 * 退款 / 争议 → 通过 charge 回查 Invoice ID 或 Session ID 追回。
 * 幂等由引擎层 insertCommission 的唯一键 [orderId, referrerUserId, tierLevel] 保证。
 */
import type Stripe from 'stripe';
import type { BillingContext, PlanType } from '../config.js';
import { SUBSCRIPTION_MODE_TYPES } from '../config.js';
import { resolveUserByCustomerId } from '../customers.js';
import { wrapStripeError } from '../errors.js';
import { listAll } from '../paging.js';
import { subscriptionPlanKey } from '../plans.js';
import { isSessionPaid } from '../purchases.js';
import type { CommissionEngine } from './engine.js';
import type { ClawbackResult, CommissionCalculationResult, TriggerScope } from './types.js';

type CheckoutSession = Stripe.CheckoutSessionCompletedEvent['data']['object'];
type Invoice = Stripe.InvoicePaidEvent['data']['object'];
type Charge = Stripe.ChargeRefundedEvent['data']['object'];
type Dispute = Stripe.ChargeDisputeCreatedEvent['data']['object'];

/** 佣金阶段处理的事件类型(webhook 主管线据此决定是否进入佣金阶段) */
export const COMMISSION_EVENT_TYPES: ReadonlySet<string> = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'invoice.paid',
  'charge.refunded',
  'charge.dispute.created',
  'transfer.reversed',
]);

/** Checkout Session 直接计佣的 payment 模式套餐;订阅类走 invoice.paid */
const PAYMENT_MODE_TYPES: ReadonlySet<PlanType> = new Set<PlanType>([
  'one_time',
  'credit_package',
  'credit_variable',
  'daily',
]);

/** 计入「账期序号」的账单原因(proration / 手动账单不计) */
const CYCLE_BILLING_REASONS: ReadonlySet<string> = new Set([
  'subscription_create',
  'subscription_cycle',
  'subscription_threshold',
]);

/**
 * 归一触发场景。
 * @param planType      套餐计费模式
 * @param source        事件来源：checkout=结账完成，invoice=账单支付
 * @param billingReason invoice 的 billing_reason（仅 source=invoice 时有意义）
 * @param periodIndex   该订阅已付款账期序号(1 = 第一笔实付);未提供时按 billing_reason 判断是否首期
 * @returns null 表示不计佣
 */
export function resolveTriggerScope(
  planType: PlanType,
  source: 'checkout' | 'invoice',
  billingReason?: string | null,
  periodIndex?: number,
): TriggerScope | null {
  if (source === 'checkout') {
    // 订阅 / 试用 / 按量的首付都由 invoice.paid 处理(订单 ID 统一为 invoice),避免同一笔钱按两个 ID 重复计佣
    return PAYMENT_MODE_TYPES.has(planType) ? 'FIRST_PAYMENT' : null;
  }
  if (planType === 'metered') return 'USAGE_INVOICE';
  if (!SUBSCRIPTION_MODE_TYPES.has(planType)) return null;
  const isFirst = periodIndex !== undefined ? periodIndex <= 1 : billingReason === 'subscription_create';
  // proration(subscription_update)等非常规账期的账单不算首付
  if (isFirst && billingReason && !CYCLE_BILLING_REASONS.has(billingReason)) return 'RECURRING_PAYMENT';
  return isFirst ? 'FIRST_PAYMENT' : 'RECURRING_PAYMENT';
}

function customerIdOf(obj: {
  customer?: string | Stripe.Customer | Stripe.DeletedCustomer | null;
}): string | null {
  if (!obj.customer) return null;
  return typeof obj.customer === 'string' ? obj.customer : obj.customer.id;
}

/** 从 invoice 提取订阅 ID（兼容新版 parent.subscription_details 与旧版 subscription 字段） */
function subscriptionIdOf(invoice: Invoice): string | null {
  const fromParent = invoice.parent?.subscription_details?.subscription;
  if (fromParent) return typeof fromParent === 'string' ? fromParent : fromParent.id;
  const legacy = (invoice as unknown as { subscription?: string | { id: string } | null }).subscription;
  if (legacy) return typeof legacy === 'string' ? legacy : legacy.id;
  return null;
}

/**
 * 处理 checkout.session.completed / async_payment_succeeded（payment 模式 → FIRST_PAYMENT）。
 * 需要 session.metadata 含 userId 与 planKey（core checkout 已注入）。资金未到账(延迟支付方式 unpaid)不计佣。
 */
export async function processCheckoutCompleted(
  ctx: BillingContext,
  engine: CommissionEngine,
  session: CheckoutSession,
): Promise<CommissionCalculationResult | null> {
  if (session.mode !== 'payment') return null; // 订阅首付走 invoice.paid
  if (!isSessionPaid(session)) return null; // 等 async_payment_succeeded
  const userId = session.metadata?.userId ?? session.client_reference_id ?? null;
  const planKey = session.metadata?.planKey ?? null;
  if (!userId || !planKey) {
    ctx.logger.warn('commission.checkout.missing_metadata', { sessionId: session.id });
    return null;
  }
  const plan = ctx.plansByKey.get(planKey);
  if (!plan) {
    ctx.logger.warn('commission.checkout.unknown_plan', { planKey, sessionId: session.id });
    return null;
  }
  const scope = resolveTriggerScope(plan.type, 'checkout');
  if (!scope) return null;

  const amount = session.amount_total ?? 0;
  if (amount <= 0) return null;

  return engine.calculateCommissions({
    userId,
    orderId: session.id,
    planKey,
    planType: plan.type,
    triggerScope: scope,
    amountTotal: amount,
    currency: (session.currency ?? 'usd').toUpperCase(),
    periodIndex: 1,
  });
}

/** 该订阅截止本张账单(含)已付款的周期账单数 = 账期序号 */
async function paidCycleInvoiceCount(ctx: BillingContext, subId: string, invoice: Invoice): Promise<number> {
  let count = 0;
  let sawSelf = false;
  try {
    const invoices = await listAll((startingAfter) =>
      ctx.stripe.invoices.list({
        subscription: subId,
        status: 'paid',
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
    for (const inv of invoices) {
      if (inv.id === invoice.id) sawSelf = true;
      if ((inv.amount_paid ?? 0) <= 0) continue; // 试用期 0 元账单不计
      if (!CYCLE_BILLING_REASONS.has(inv.billing_reason ?? '')) continue;
      // 只数不晚于本张的账单(同秒按 id 稳定排序)
      if (inv.created > invoice.created || (inv.created === invoice.created && (inv.id ?? '') > (invoice.id ?? ''))) continue;
      count += 1;
    }
  } catch (err) {
    // 无法确认账期序号时宁可让 webhook 重试,也不要猜(猜错会让「前 N 期」阶梯计错佣金)
    throw wrapStripeError(err, '查询订阅账单以计算账期序号失败(Restricted Key 需 Invoices 读权限)');
  }
  const selfCounts = (invoice.amount_paid ?? 0) > 0 && CYCLE_BILLING_REASONS.has(invoice.billing_reason ?? '');
  if (!sawSelf && selfCounts) count += 1; // 列表读取延迟时补上本张
  return count;
}

/**
 * 处理 invoice.paid（订阅首付 / 续费 / 按量账单）。
 * planKey 与权益同口径(按实际价格解析);userId 由 customer 反查;orderId = invoice.id。
 */
export async function processInvoicePaid(
  ctx: BillingContext,
  engine: CommissionEngine,
  invoice: Invoice,
): Promise<CommissionCalculationResult | null> {
  // 按实付金额计佣（amount_paid），自然消化试用期 0 元账单 / 小额 proration
  const amount = invoice.amount_paid ?? 0;
  if (amount <= 0) return null;

  const customerId = customerIdOf(invoice);
  if (!customerId) return null;
  const userId = await resolveUserByCustomerId(ctx, customerId);
  if (!userId) {
    ctx.logger.warn('commission.invoice.user_unresolved', { invoiceId: invoice.id });
    return null;
  }

  const subId = subscriptionIdOf(invoice);
  if (!subId) return null; // 非订阅账单(手动 invoice)不计佣
  let sub: Stripe.Subscription;
  try {
    sub = await ctx.stripe.subscriptions.retrieve(subId);
  } catch (err) {
    throw wrapStripeError(err, `查询订阅 ${subId} 失败`);
  }
  const planKey = subscriptionPlanKey(ctx, sub);
  const plan = planKey ? ctx.plansByKey.get(planKey) : undefined;
  if (!planKey || !plan) {
    ctx.logger.warn('commission.invoice.missing_plan', { invoiceId: invoice.id, subId });
    return null;
  }

  const billingReason = invoice.billing_reason ?? null;
  const cycleInvoice = CYCLE_BILLING_REASONS.has(billingReason ?? '');
  // 所有订阅账单(含按量计费)都数账期序号:PERIOD_INDEX 阶梯对「前 N 个月」的用量账单同样适用
  const cycleCount = await paidCycleInvoiceCount(ctx, subId, invoice);
  const periodIndex = cycleInvoice ? cycleCount : Math.max(1, cycleCount);

  const scope = resolveTriggerScope(plan.type, 'invoice', billingReason, cycleInvoice ? periodIndex : undefined);
  if (!scope) return null;

  return engine.calculateCommissions({
    userId,
    orderId: invoice.id ?? `inv_${subId}`,
    planKey,
    planType: plan.type,
    triggerScope: scope,
    amountTotal: amount,
    currency: (invoice.currency ?? 'usd').toUpperCase(),
    periodIndex,
  });
}

function paymentIntentIdOfCharge(charge: Charge): string | null {
  const pi = charge.payment_intent;
  return typeof pi === 'string' ? pi : (pi?.id ?? null);
}

/**
 * charge → 佣金侧 orderId:订阅账单 → Invoice ID;一次性 Checkout → Session ID。
 * 返回候选列表(通常 1 个);引擎对每个都幂等追回。
 */
async function resolveOrderIdsOfCharge(ctx: BillingContext, charge: Charge): Promise<string[]> {
  // 旧版 API:charge 直接挂 invoice
  const invoiceRef = (charge as unknown as { invoice?: string | { id: string } | null }).invoice;
  if (invoiceRef) return [typeof invoiceRef === 'string' ? invoiceRef : invoiceRef.id];

  const paymentIntentId = paymentIntentIdOfCharge(charge);
  if (!paymentIntentId) return [];

  // 新版 API(basil+):通过 InvoicePayment 反查 PaymentIntent 对应的账单
  try {
    const payments = await ctx.stripe.invoicePayments.list({
      payment: { type: 'payment_intent', payment_intent: paymentIntentId },
      limit: 1,
    });
    const inv = payments.data[0]?.invoice;
    if (inv) return [typeof inv === 'string' ? inv : inv.id];
  } catch (err) {
    // 查不到(限流 / 5xx / Key 缺权限)不等于「这笔不是订阅账单」:吞掉会让已退款订单的佣金继续被结算。
    // 抛出让 webhook 返回 500，Stripe 会重发
    throw wrapStripeError(err, `反查 PaymentIntent ${paymentIntentId} 对应的账单失败(Restricted Key 需 Invoices 读权限)`);
  }

  // 一次性 Checkout:经 payment_intent 反查 session
  try {
    const sessions = await ctx.stripe.checkout.sessions.list({ payment_intent: paymentIntentId, limit: 1 });
    const id = sessions.data[0]?.id;
    return id ? [id] : [];
  } catch (err) {
    throw wrapStripeError(err, `反查 PaymentIntent ${paymentIntentId} 对应的 Checkout 会话失败(Restricted Key 需 Checkout Sessions 读权限)`);
  }
}

async function clawbackCharge(
  ctx: BillingContext,
  engine: CommissionEngine,
  charge: Charge,
): Promise<ClawbackResult | null> {
  const orderIds = await resolveOrderIdsOfCharge(ctx, charge);
  if (!orderIds.length) {
    ctx.logger.warn('commission.clawback.order_unresolved', { chargeId: charge.id });
    return null;
  }
  const results: ClawbackResult[] = [];
  for (const orderId of orderIds) results.push(await engine.clawbackByOrder(orderId));
  const inFlightReversed = results.flatMap((r) => r.inFlightReversed ?? []);
  return {
    orderId: orderIds.join(','),
    refundedCount: results.reduce((n, r) => n + r.refundedCount, 0),
    paidRequiresManual: results.flatMap((r) => r.paidRequiresManual),
    ...(inFlightReversed.length ? { inFlightReversed } : {}),
  };
}

/**
 * 处理 charge.refunded（5.3 clawback）。
 * 边界原则：仅全额退款（charge.refunded === true）触发自动追回；部分退款只告警，交人工裁量。
 */
export async function processChargeRefunded(
  ctx: BillingContext,
  engine: CommissionEngine,
  charge: Charge,
): Promise<ClawbackResult | null> {
  if (!charge.refunded) {
    ctx.logger.warn('commission.clawback.partial_refund_skipped', {
      chargeId: charge.id,
      amountRefunded: charge.amount_refunded,
    });
    return null;
  }
  return clawbackCharge(ctx, engine, charge);
}

/**
 * 处理 charge.dispute.created:拒付发起即冻结(PENDING/APPROVED → REFUNDED)。
 * 争议胜诉不会自动恢复佣金(人工在后台处理),宁可先保守扣住。
 */
export async function processDisputeCreated(
  ctx: BillingContext,
  engine: CommissionEngine,
  dispute: Dispute,
): Promise<ClawbackResult | null> {
  let charge: Charge;
  try {
    charge =
      typeof dispute.charge === 'string' ? await ctx.stripe.charges.retrieve(dispute.charge) : (dispute.charge as Charge);
  } catch (err) {
    throw wrapStripeError(err, '查询争议关联的 charge 失败');
  }
  return clawbackCharge(ctx, engine, charge);
}

/**
 * 统一入口：在 core webhook 管线的佣金阶段调用（仅当启用佣金模块时）。
 * 返回 null 表示该事件与佣金无关或不计佣。
 */
export async function handleCommissionEvent(
  ctx: BillingContext,
  engine: CommissionEngine,
  event: Stripe.Event,
): Promise<CommissionCalculationResult | ClawbackResult | { payoutId: string; status: string } | null> {
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      return processCheckoutCompleted(ctx, engine, event.data.object);
    case 'invoice.paid':
      return processInvoicePaid(ctx, engine, event.data.object);
    case 'charge.refunded':
      return processChargeRefunded(ctx, engine, event.data.object);
    case 'charge.dispute.created':
      return processDisputeCreated(ctx, engine, event.data.object);
    case 'transfer.reversed': {
      // Stripe Connect 打款被冲回 → PayoutService 回滚关联佣金
      const payouts = ctx.config.commission?.payouts;
      if (!payouts || payouts.providerName !== 'STRIPE_CONNECT') return null;
      return payouts.handleProviderEvent(event);
    }
    default:
      return null;
  }
}
