/**
 * Webhook 事件接入层(events.ts)回归测试:
 * - 订阅类计佣统一走 invoice.paid(orderId = Invoice ID),账期序号按已付款周期账单数
 * - 试用转正后的第一笔实付是 FIRST_PAYMENT;0 元账单 / proration / 按量的口径
 * - 退款 / 争议 → 通过 charge 回查 Invoice 或 Session,与计佣时的 orderId 对得上
 */
import { describe, expect, it, vi } from 'vitest';
import { createBillingContext } from '../config.js';
import type { BillingConfig, PlanDef } from '../config.js';
import { testConfig } from '../testing.js';
import { InMemoryCommissionStorage } from './storage-memory.js';
import { ReferralService } from './referrals.js';
import { CommissionEngine } from './engine.js';
import {
  handleCommissionEvent,
  processChargeRefunded,
  processCheckoutCompleted,
  processDisputeCreated,
  processInvoicePaid,
} from './events.js';
import type { CommissionRuleRow } from './types.js';

const PLANS: PlanDef[] = [
  { key: 'pro_monthly', type: 'subscription', ref: { lookupKey: 'pro_monthly' }, features: ['pro'] },
  { key: 'metered_tokens', type: 'metered', ref: { lookupKey: 'metered_tokens' }, features: ['api'], meterEventName: 'tokens' },
  { key: 'lifetime', type: 'one_time', ref: { priceId: 'price_life' }, features: ['pro'] },
];

const rule = (over: Partial<CommissionRuleRow>): CommissionRuleRow => ({
  id: `rule_${Math.random().toString(36).slice(2, 8)}`,
  programId: 'default',
  planKey: null,
  triggerScope: 'FIRST_PAYMENT',
  tierLevel: null,
  components: [],
  commissionBase: 'GROSS_BASED',
  platformFeeHandlingMode: 'CONSUMED_BY_PLATFORM',
  holdPeriodDays: 30,
  autoApproveUnderCents: null,
  requireReviewOverCents: null,
  isActive: true,
  priority: 0,
  ...over,
});

async function setup(config?: Partial<BillingConfig>) {
  const storage = new InMemoryCommissionStorage();
  const referrals = new ReferralService({ storage });
  const engine = new CommissionEngine({ config: { programId: 'default', storage } });

  storage.addRule(rule({ triggerScope: 'FIRST_PAYMENT', components: [{ componentType: 'CASH_PERCENT', valueMode: 'FIXED', fixedValue: 0.2 }] }));
  storage.addRule(
    rule({
      triggerScope: 'RECURRING_PAYMENT',
      components: [
        {
          componentType: 'CASH_PERCENT',
          valueMode: 'DYNAMIC',
          dynamicConfig: {
            driverVariable: 'PERIOD_INDEX',
            ladder: [
              { from: 1, to: 13, value: 0.15 },
              { from: 13, to: null, value: 0 },
            ],
          },
        },
      ],
    }),
  );
  storage.addRule(rule({ triggerScope: 'USAGE_INVOICE', components: [{ componentType: 'CASH_PERCENT', valueMode: 'FIXED', fixedValue: 0.1 }] }));

  const ctx = createBillingContext(testConfig({ plans: PLANS, ...config }));
  await ctx.storage.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_1' });
  const code = (await referrals.getOrCreateCode('referrer')).code;
  await referrals.bindReferee('u1', code);

  // 订阅 → 套餐:sub_pm = 包月,sub_meter = 按量
  const subs: Record<string, { lookup: string }> = { sub_pm: { lookup: 'pro_monthly' }, sub_meter: { lookup: 'metered_tokens' } };
  ctx.stripe.subscriptions.retrieve = vi.fn(async (id: string) => ({
    id,
    status: 'active',
    metadata: {},
    items: { data: [{ price: { id: `price_${id}`, lookup_key: subs[id]?.lookup ?? 'mystery' } }] },
  })) as never;

  const paid: Array<Record<string, unknown>> = [];
  const invoicesList = vi.fn(async () => ({ data: paid, has_more: false }));
  ctx.stripe.invoices.list = invoicesList as never;

  return { ctx, storage, engine, referrals, paid, invoicesList };
}

const invoice = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  customer: 'cus_1',
  amount_paid: 1000,
  currency: 'usd',
  billing_reason: 'subscription_cycle',
  created: 1000,
  parent: { subscription_details: { subscription: 'sub_pm' } },
  ...over,
});

/** 在 paid 列表里登记「已付款周期账单」 */
const paidInvoice = (id: string, created: number, reason = 'subscription_cycle', amount = 1000) =>
  ({ id, amount_paid: amount, billing_reason: reason, created }) as Record<string, unknown>;

describe('processInvoicePaid: 订阅类计佣(orderId = Invoice ID)', () => {
  it('订阅首付(subscription_create)→ FIRST_PAYMENT 20%,并激活推荐关系', async () => {
    const s = await setup();
    s.paid.push(paidInvoice('in_1', 100, 'subscription_create'));
    const result = await processInvoicePaid(s.ctx, s.engine, invoice('in_1', { billing_reason: 'subscription_create', created: 100 }) as never);

    expect(result?.tiers[0]).toMatchObject({ amount: 200, inserted: true });
    expect(s.storage.allCommissions()[0]).toMatchObject({ orderId: 'in_1', planKey: 'pro_monthly', currency: 'USD' });
    expect((await s.storage.getActiveReferrer('u1'))?.status).toBe('ACTIVE');
  });

  it('续费按账期序号阶梯:第 3 期 / 第 12 期 15%;第 13 期起 0%(PERIOD_INDEX 真实生效)', async () => {
    const s = await setup();
    for (let i = 1; i <= 13; i += 1) s.paid.push(paidInvoice(`in_${i}`, i * 100, i === 1 ? 'subscription_create' : 'subscription_cycle'));
    const at = (n: number) => processInvoicePaid(s.ctx, s.engine, invoice(`in_${n}`, { created: n * 100 }) as never);

    expect((await at(3))?.tiers[0]).toMatchObject({ amount: 150, rateBreakdown: [expect.objectContaining({ driverValue: 3, computedValue: 0.15 })] });
    expect((await at(12))?.tiers[0]?.amount).toBe(150);
    expect((await at(13))?.tiers[0]?.amount).toBe(0); // 衰减到 0:不再继续发佣金
  });

  it('只数不晚于本张账单的已付款周期账单;0 元账单与非周期账单不计', async () => {
    const s = await setup();
    s.paid.push(
      paidInvoice('in_1', 100, 'subscription_create'),
      paidInvoice('in_2', 200),
      paidInvoice('in_zero', 250, 'subscription_cycle', 0), // 0 元
      paidInvoice('in_upd', 260, 'subscription_update'), // proration
      paidInvoice('in_3', 300), // 本张
      paidInvoice('in_4', 400), // 之后的账单(重放旧事件时不应被计入)
    );
    const result = await processInvoicePaid(s.ctx, s.engine, invoice('in_3', { created: 300 }) as never);
    expect(result?.tiers[0]?.rateBreakdown[0]).toMatchObject({ driverValue: 3 });
  });

  it('列表读取有延迟、本张还没出现在 paid 列表里 → 补上本张', async () => {
    const s = await setup();
    s.paid.push(paidInvoice('in_1', 100, 'subscription_create'));
    const result = await processInvoicePaid(s.ctx, s.engine, invoice('in_2', { created: 200 }) as never);
    expect(result?.tiers[0]?.rateBreakdown[0]).toMatchObject({ driverValue: 2 });
  });

  it('试用转正后的第一笔实付(subscription_cycle,序号 1)是 FIRST_PAYMENT,且会激活转化', async () => {
    const s = await setup();
    s.paid.push(paidInvoice('in_trial', 100, 'subscription_create', 0)); // 试用开始的 0 元账单
    s.paid.push(paidInvoice('in_conv', 200)); // 试用结束的首张实付
    const result = await processInvoicePaid(s.ctx, s.engine, invoice('in_conv', { created: 200 }) as never);

    expect(result?.tiers[0]?.amount).toBe(200); // 20% FIRST_PAYMENT,而不是 RECURRING 阶梯的 15%
    expect(s.storage.allCommissions()[0]?.orderId).toBe('in_conv');
    expect((await s.storage.getActiveReferrer('u1'))?.status).toBe('ACTIVE');
  });

  it('0 元账单(试用开始)不计佣,且不产生任何 Stripe 调用', async () => {
    const s = await setup();
    const result = await processInvoicePaid(s.ctx, s.engine, invoice('in_zero', { amount_paid: 0 }) as never);
    expect(result).toBeNull();
    expect(s.ctx.stripe.subscriptions.retrieve).not.toHaveBeenCalled();
    expect(s.invoicesList).not.toHaveBeenCalled();
  });

  it('proration(subscription_update)→ RECURRING,账期序号 = 已付款周期账单数(不含 proration 自身)', async () => {
    const s = await setup();
    s.paid.push(paidInvoice('in_1', 100, 'subscription_create'), paidInvoice('in_2', 200), paidInvoice('in_upd', 250, 'subscription_update', 300));
    const result = await processInvoicePaid(
      s.ctx, s.engine, invoice('in_upd', { billing_reason: 'subscription_update', amount_paid: 300, created: 250 }) as never,
    );
    expect(result?.tiers[0]).toMatchObject({ amount: 45 }); // 15% × 300
    expect(result?.tiers[0]?.rateBreakdown[0]).toMatchObject({ driverValue: 2 });
  });

  it('按量计费账单 → USAGE_INVOICE,同样数账期序号(PERIOD_INDEX 阶梯对用量账单也适用)', async () => {
    const s = await setup();
    const result = await processInvoicePaid(
      s.ctx, s.engine, invoice('in_use', { amount_paid: 5000, parent: { subscription_details: { subscription: 'sub_meter' } } }) as never,
    );
    expect(result?.tiers[0]?.amount).toBe(500);
    expect(s.invoicesList).toHaveBeenCalledTimes(1);
  });

  it('同一张账单重复投递不重复计佣', async () => {
    const s = await setup();
    s.paid.push(paidInvoice('in_1', 100, 'subscription_create'));
    const ev = invoice('in_1', { billing_reason: 'subscription_create', created: 100 }) as never;
    await processInvoicePaid(s.ctx, s.engine, ev);
    const again = await processInvoicePaid(s.ctx, s.engine, ev);
    expect(again?.tiers[0]?.inserted).toBe(false);
    expect(s.storage.allCommissions()).toHaveLength(1);
  });

  it('查询账单失败 → 抛 stripe 错误让 webhook 重试(而不是猜一个账期序号)', async () => {
    const s = await setup();
    s.ctx.stripe.invoices.list = vi.fn().mockRejectedValue(new Error('no Invoices read permission')) as never;
    await expect(processInvoicePaid(s.ctx, s.engine, invoice('in_9') as never)).rejects.toMatchObject({ code: 'stripe' });
    expect(s.storage.allCommissions()).toHaveLength(0);
  });

  it('套餐无法解析 / 不是订阅账单 / customer 找不到用户 → 不计佣', async () => {
    const s = await setup();
    expect(await processInvoicePaid(s.ctx, s.engine, invoice('in_a', { parent: { subscription_details: { subscription: 'sub_mystery' } } }) as never)).toBeNull();
    expect(await processInvoicePaid(s.ctx, s.engine, invoice('in_b', { parent: null }) as never)).toBeNull();

    s.ctx.stripe.customers.retrieve = vi.fn().mockResolvedValue({ id: 'cus_x', metadata: {} }) as never;
    expect(await processInvoicePaid(s.ctx, s.engine, invoice('in_c', { customer: 'cus_x' }) as never)).toBeNull();
    expect(s.storage.allCommissions()).toHaveLength(0);
  });
});

describe('processCheckoutCompleted: 只处理资金已到账的 payment 模式', () => {
  const session = (over: Record<string, unknown> = {}) => ({
    id: 'cs_1', mode: 'payment', payment_status: 'paid', client_reference_id: 'u1',
    metadata: { userId: 'u1', planKey: 'lifetime' }, amount_total: 10000, currency: 'usd', ...over,
  });

  it('payment 模式已付款 → FIRST_PAYMENT,orderId = Session ID', async () => {
    const s = await setup();
    const result = await processCheckoutCompleted(s.ctx, s.engine, session() as never);
    expect(result?.tiers[0]?.amount).toBe(2000);
    expect(s.storage.allCommissions()[0]?.orderId).toBe('cs_1');
  });

  it('订阅模式(由 invoice.paid 处理)/ 延迟支付未到账 / 0 元 / 缺 metadata / 未知套餐 → 不计佣', async () => {
    const s = await setup();
    expect(await processCheckoutCompleted(s.ctx, s.engine, session({ mode: 'subscription' }) as never)).toBeNull();
    expect(await processCheckoutCompleted(s.ctx, s.engine, session({ payment_status: 'unpaid' }) as never)).toBeNull();
    expect(await processCheckoutCompleted(s.ctx, s.engine, session({ amount_total: 0, payment_status: 'no_payment_required' }) as never)).toBeNull();
    expect(await processCheckoutCompleted(s.ctx, s.engine, session({ metadata: {}, client_reference_id: null }) as never)).toBeNull();
    expect(await processCheckoutCompleted(s.ctx, s.engine, session({ metadata: { userId: 'u1', planKey: 'ghost' } }) as never)).toBeNull();
    expect(s.storage.allCommissions()).toHaveLength(0);
  });
});

describe('退款 / 争议追回:charge → Invoice 或 Session', () => {
  const charge = (over: Record<string, unknown> = {}) => ({
    id: 'ch_1', refunded: true, amount_refunded: 1000, payment_intent: 'pi_1', ...over,
  });

  async function withSubscriptionCommission() {
    const s = await setup();
    s.paid.push(paidInvoice('in_1', 100, 'subscription_create'));
    await processInvoicePaid(s.ctx, s.engine, invoice('in_1', { billing_reason: 'subscription_create', created: 100 }) as never);
    expect(s.storage.allCommissions()[0]?.status).toBe('APPROVED');
    return s;
  }

  it('订阅首付退款:新版 API 经 InvoicePayment 反查 Invoice → 佣金被追回(订单 ID 对得上)', async () => {
    const s = await withSubscriptionCommission();
    s.ctx.stripe.invoicePayments.list = vi.fn().mockResolvedValue({ data: [{ invoice: 'in_1' }] }) as never;

    const result = await processChargeRefunded(s.ctx, s.engine, charge() as never);
    expect(result).toMatchObject({ orderId: 'in_1', refundedCount: 1 });
    expect(s.storage.allCommissions()[0]?.status).toBe('REFUNDED');
    expect(s.ctx.stripe.invoicePayments.list).toHaveBeenCalledWith(
      expect.objectContaining({ payment: { type: 'payment_intent', payment_intent: 'pi_1' } }),
    );
  });

  it('旧版 API:charge.invoice 直接可用,不再额外查询', async () => {
    const s = await withSubscriptionCommission();
    const invoicePayments = vi.fn();
    s.ctx.stripe.invoicePayments.list = invoicePayments as never;
    const result = await processChargeRefunded(s.ctx, s.engine, charge({ invoice: { id: 'in_1' } }) as never);
    expect(result?.refundedCount).toBe(1);
    expect(invoicePayments).not.toHaveBeenCalled();
  });

  it('一次性 Checkout 退款:InvoicePayment 查不到 → 回退到 payment_intent 反查 Session', async () => {
    const s = await setup();
    await processCheckoutCompleted(s.ctx, s.engine, {
      id: 'cs_9', mode: 'payment', payment_status: 'paid', metadata: { userId: 'u1', planKey: 'lifetime' }, amount_total: 10000, currency: 'usd',
    } as never);
    s.ctx.stripe.invoicePayments.list = vi.fn().mockResolvedValue({ data: [] }) as never;
    s.ctx.stripe.checkout.sessions.list = vi.fn().mockResolvedValue({ data: [{ id: 'cs_9' }] }) as never;

    const result = await processChargeRefunded(s.ctx, s.engine, charge() as never);
    expect(result).toMatchObject({ orderId: 'cs_9', refundedCount: 1 });
  });

  it('InvoicePayment 没有对应账单 → 回退到 Session 反查;都查不到 → null', async () => {
    const s = await setup();
    s.ctx.stripe.invoicePayments.list = vi.fn().mockResolvedValue({ data: [] }) as never;
    s.ctx.stripe.checkout.sessions.list = vi.fn().mockResolvedValue({ data: [] }) as never;
    expect(await processChargeRefunded(s.ctx, s.engine, charge() as never)).toBeNull();
    expect(await processChargeRefunded(s.ctx, s.engine, charge({ payment_intent: null }) as never)).toBeNull();
  });

  it('反查订单时 Stripe 报错(限流 / 5xx / Key 缺权限)→ 抛错让 webhook 重试,而不是当作「没有订单」放过', async () => {
    const s = await withSubscriptionCommission();
    s.ctx.stripe.invoicePayments.list = vi.fn().mockRejectedValue(new Error('rate limited')) as never;
    await expect(processChargeRefunded(s.ctx, s.engine, charge() as never)).rejects.toMatchObject({ code: 'stripe' });
    // 佣金没有被误放过:重试成功后仍可追回
    expect(s.storage.allCommissions()[0]?.status).toBe('APPROVED');

    s.ctx.stripe.invoicePayments.list = vi.fn().mockResolvedValue({ data: [] }) as never;
    s.ctx.stripe.checkout.sessions.list = vi.fn().mockRejectedValue(new Error('503')) as never;
    await expect(processChargeRefunded(s.ctx, s.engine, charge() as never)).rejects.toMatchObject({ code: 'stripe' });
  });

  it('部分退款只告警,不自动追回,也不发起任何查询', async () => {
    const s = await withSubscriptionCommission();
    const list = vi.fn();
    s.ctx.stripe.invoicePayments.list = list as never;
    expect(await processChargeRefunded(s.ctx, s.engine, charge({ refunded: false }) as never)).toBeNull();
    expect(list).not.toHaveBeenCalled();
    expect(s.storage.allCommissions()[0]?.status).toBe('APPROVED');
  });

  it('争议发起即追回(charge 为 id 时先取回 charge);已打款(PAID)的不自动回转', async () => {
    const s = await withSubscriptionCommission();
    s.ctx.stripe.charges.retrieve = vi.fn().mockResolvedValue(charge({ invoice: 'in_1' })) as never;
    const result = await processDisputeCreated(s.ctx, s.engine, { id: 'dp_1', charge: 'ch_1' } as never);
    expect(s.ctx.stripe.charges.retrieve).toHaveBeenCalledWith('ch_1');
    expect(result?.refundedCount).toBe(1);

    const paid = await withSubscriptionCommission();
    paid.storage.allCommissions()[0]!.status = 'PAID';
    const manual = await processDisputeCreated(paid.ctx, paid.engine, { id: 'dp_2', charge: charge({ invoice: 'in_1' }) } as never);
    expect(manual?.refundedCount).toBe(0);
    expect(manual?.paidRequiresManual).toHaveLength(1);
  });

  it('取回争议 charge 失败 → 抛错让 webhook 重试', async () => {
    const s = await setup();
    s.ctx.stripe.charges.retrieve = vi.fn().mockRejectedValue(new Error('network')) as never;
    await expect(processDisputeCreated(s.ctx, s.engine, { id: 'dp_3', charge: 'ch_x' } as never)).rejects.toMatchObject({ code: 'stripe' });
  });
});

describe('handleCommissionEvent: 分发', () => {
  it('按事件类型分发;无关事件返回 null', async () => {
    const s = await setup();
    expect(await handleCommissionEvent(s.ctx, s.engine, { type: 'customer.created', data: { object: {} } } as never)).toBeNull();

    s.paid.push(paidInvoice('in_1', 100, 'subscription_create'));
    const viaInvoice = await handleCommissionEvent(
      s.ctx, s.engine,
      { type: 'invoice.paid', data: { object: invoice('in_1', { billing_reason: 'subscription_create', created: 100 }) } } as never,
    );
    expect(viaInvoice && 'tiers' in viaInvoice && viaInvoice.tiers[0]?.amount).toBe(200);

    const viaAsync = await handleCommissionEvent(
      s.ctx, s.engine,
      { type: 'checkout.session.async_payment_succeeded', data: { object: { id: 'cs_a', mode: 'payment', payment_status: 'paid', metadata: { userId: 'u1', planKey: 'lifetime' }, amount_total: 5000, currency: 'usd' } } } as never,
    );
    expect(viaAsync && 'tiers' in viaAsync && viaAsync.tiers[0]?.amount).toBe(1000);
  });

  it('transfer.reversed → 仅当启用 Stripe Connect 打款时交给 PayoutService', async () => {
    const handleProviderEvent = vi.fn().mockResolvedValue({ payoutId: 'po_1', status: 'RETURNED' });
    const storage = new InMemoryCommissionStorage();
    const engine = new CommissionEngine({ config: { programId: 'default', storage } });
    const connect = createBillingContext(
      testConfig({ plans: PLANS, commission: { engine, payouts: { providerName: 'STRIPE_CONNECT', handleProviderEvent } as never } }),
    );
    const event = { type: 'transfer.reversed', data: { object: { id: 'tr_1' } } } as never;
    expect(await handleCommissionEvent(connect, engine, event)).toEqual({ payoutId: 'po_1', status: 'RETURNED' });
    expect(handleProviderEvent).toHaveBeenCalledWith(event);

    const paypal = createBillingContext(
      testConfig({ plans: PLANS, commission: { engine, payouts: { providerName: 'PAYPAL', handleProviderEvent } as never } }),
    );
    handleProviderEvent.mockClear();
    expect(await handleCommissionEvent(paypal, engine, event)).toBeNull();
    expect(handleProviderEvent).not.toHaveBeenCalled();

    const none = createBillingContext(testConfig({ plans: PLANS, commission: { engine } }));
    expect(await handleCommissionEvent(none, engine, event)).toBeNull();
  });
});
