import { describe, expect, it, vi } from 'vitest';
import { createBillingContext } from './config.js';
import type { BillingConfig, PlanDef } from './config.js';
import { handleWebhookRequest } from './webhook.js';
import { handleBillingRequest } from './http.js';
import { getEntitlements } from './entitlements.js';
import { BillingError } from './errors.js';
import { testConfig } from './testing.js';
import { CommissionEngine } from './commission/engine.js';
import { InMemoryCommissionStorage } from './commission/storage-memory.js';

function stubEvent(ctx: ReturnType<typeof createBillingContext>, event: object) {
  ctx.stripe.webhooks.constructEventAsync = vi.fn().mockResolvedValue(event) as never;
}

const deliver = (ctx: ReturnType<typeof createBillingContext>, event: object) => {
  stubEvent(ctx, event);
  return handleWebhookRequest(ctx, '{}', 'sig');
};

const paidSession = (over: Record<string, unknown> = {}) => ({
  id: 'cs_1',
  mode: 'payment',
  payment_status: 'paid',
  customer: 'cus_1',
  client_reference_id: 'u1',
  metadata: { userId: 'u1', planKey: 'lifetime', quantity: '1' },
  amount_total: 39900,
  currency: 'usd',
  payment_intent: 'pi_1',
  ...over,
});

const subEvent = (id: string, type: string, sub: Record<string, unknown>) => ({
  id,
  type,
  data: { object: sub },
});

const proSub = (over: Record<string, unknown> = {}) => ({
  id: 'sub_1',
  customer: 'cus_3',
  status: 'active',
  cancel_at_period_end: false,
  metadata: { userId: 'u3', planKey: 'pro_monthly' },
  items: {
    data: [{ current_period_end: Math.floor(Date.now() / 1000) + 86400 * 30, price: { id: 'price_pro_m', lookup_key: 'pro_monthly' } }],
  },
  ...over,
});

describe('webhook 管线', () => {
  it('缺签名/验签失败 → webhook_verification 错误', async () => {
    const ctx = createBillingContext(testConfig());
    await expect(handleWebhookRequest(ctx, '{}', null)).rejects.toThrow(BillingError);

    ctx.stripe.webhooks.constructEventAsync = vi.fn().mockRejectedValue(new Error('bad sig')) as never;
    await expect(handleWebhookRequest(ctx, '{}', 't=1,v1=x')).rejects.toThrow(/验签失败/);
  });

  it('同一 event.id 只处理一次(幂等)', async () => {
    const config = testConfig();
    const hook = vi.fn();
    config.hooks = { onCheckoutCompleted: hook };
    const ctx = createBillingContext(config);

    const event = { id: 'evt_1', type: 'checkout.session.completed', data: { object: paidSession() } };
    stubEvent(ctx, event);

    const first = await handleWebhookRequest(ctx, '{}', 'sig');
    expect(first).toEqual({ received: true });

    const second = await handleWebhookRequest(ctx, '{}', 'sig');
    expect(second).toEqual({ received: true, duplicate: true });

    // 业务只执行了一次
    expect(hook).toHaveBeenCalledTimes(1);
    const rows = await ctx.storage.getEntitlementRows('u1');
    expect(rows.purchases).toHaveLength(1);
  });

  it('买断 checkout.session.completed 落 purchase(含 PaymentIntent / 时间 / metadata)并触发钩子', async () => {
    const config = testConfig();
    const hook = vi.fn();
    config.hooks = { onCheckoutCompleted: hook };
    const ctx = createBillingContext(config);

    await deliver(ctx, {
      id: 'evt_2',
      type: 'checkout.session.completed',
      data: {
        object: paidSession({
          id: 'cs_2',
          client_reference_id: 'u2',
          metadata: { userId: 'u2', planKey: 'lifetime', quantity: '1' },
          payment_intent: { id: 'pi_2' },
        }),
      },
    });

    expect(hook).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u2', planKey: 'lifetime', mode: 'payment', quantity: 1 }),
    );
    const row = (await ctx.storage.getEntitlementRows('u2')).purchases[0]!;
    expect(row.amountTotal).toBe(39900);
    expect(row.paymentIntentId).toBe('pi_2');
    expect(row.status).toBe('paid');
    expect(row.createdAt).toBeInstanceOf(Date);
    expect(row.metadata).toMatchObject({ planKey: 'lifetime' });
  });

  it('额度包 / 日通行证:购买记录带上额度账本与天数,权益按类型派生', async () => {
    const plans: PlanDef[] = [
      { key: 'credits_100', type: 'credit_package', ref: { priceId: 'p1' }, features: ['api'], creditAmount: 100 },
      { key: 'day_pass', type: 'daily', ref: { priceId: 'p2' }, features: ['pro'] },
    ];
    const config = testConfig({ plans });
    const ctx = createBillingContext(config);

    await deliver(ctx, {
      id: 'evt_c', type: 'checkout.session.completed',
      data: { object: paidSession({ id: 'cs_c', metadata: { userId: 'u1', planKey: 'credits_100', quantity: '3', creditAmount: '300' } }) },
    });
    await deliver(ctx, {
      id: 'evt_d', type: 'checkout.session.completed',
      data: { object: paidSession({ id: 'cs_d', payment_intent: 'pi_d', metadata: { userId: 'u1', planKey: 'day_pass', quantity: '2', dailyDays: '2' } }) },
    });

    const { purchases } = await ctx.storage.getEntitlementRows('u1');
    expect(purchases.find((p) => p.stripeSessionId === 'cs_c')).toMatchObject({ creditsTotal: 300, creditsUsed: 0, quantity: 3 });
    expect(purchases.find((p) => p.stripeSessionId === 'cs_d')?.metadata?.['dailyDays']).toBe('2');

    const status = await getEntitlements(ctx, 'u1');
    expect(status.hasAccess).toEqual({ api: true, pro: true });
    const daily = status.entitlements.find((e) => e.planKey === 'day_pass')!;
    expect(new Date(daily.currentPeriodEnd!).getTime()).toBeGreaterThan(Date.now() + 47 * 3600 * 1000);
  });

  it('订阅事件走 syncStripeToDb 并触发 changed/canceled 钩子(钩子 planKey 与权益同口径)', async () => {
    const config = testConfig();
    const changed = vi.fn();
    const canceled = vi.fn();
    config.hooks = { onSubscriptionChanged: changed, onSubscriptionCanceled: canceled };
    const ctx = createBillingContext(config);

    await ctx.storage.upsertCustomer({ userId: 'u3', stripeCustomerId: 'cus_3' });
    ctx.stripe.subscriptions.list = vi.fn().mockResolvedValue({ data: [proSub()], has_more: false }) as never;

    await deliver(ctx, subEvent('evt_3', 'customer.subscription.updated', proSub()));
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u3', planKey: 'pro_monthly', status: 'active' }));

    const rows = await ctx.storage.getEntitlementRows('u3');
    expect(rows.subs[0]).toMatchObject({ planKey: 'pro_monthly', status: 'active' });

    await deliver(ctx, subEvent('evt_4', 'customer.subscription.deleted', proSub({ status: 'canceled' })));
    expect(canceled).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('Customer Portal 换套餐后 metadata 过期:钩子与 sync 都按实际价格解析', async () => {
    const plans: PlanDef[] = [
      { key: 'pro_monthly', type: 'subscription', ref: { lookupKey: 'pro_monthly' }, features: ['pro'] },
      { key: 'pro_yearly', type: 'subscription', ref: { lookupKey: 'pro_yearly' }, features: ['pro_plus'] },
    ];
    const config = testConfig({ plans });
    const changed = vi.fn();
    config.hooks = { onSubscriptionChanged: changed };
    const ctx = createBillingContext(config);
    await ctx.storage.upsertCustomer({ userId: 'u3', stripeCustomerId: 'cus_3' });

    // metadata 仍写着下单时的 pro_monthly,但订阅实际价格已被 Portal 换成年付
    const switched = proSub({
      items: { data: [{ current_period_end: Math.floor(Date.now() / 1000) + 86400 * 300, price: { id: 'price_y', lookup_key: 'pro_yearly' } }] },
    });
    ctx.stripe.subscriptions.list = vi.fn().mockResolvedValue({ data: [switched], has_more: false }) as never;

    await deliver(ctx, subEvent('evt_sw', 'customer.subscription.updated', switched));
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ planKey: 'pro_yearly' }));
    expect((await ctx.storage.getEntitlementRows('u3')).subs[0]?.planKey).toBe('pro_yearly');
    expect((await getEntitlements(ctx, 'u3')).hasAccess).toEqual({ pro: false, pro_plus: true });
  });

  it('price.updated 使 catalog 缓存失效', async () => {
    const ctx = createBillingContext(testConfig());
    const list = vi.fn().mockResolvedValue({ data: [] });
    ctx.stripe.prices.list = list as never;
    ctx.stripe.prices.retrieve = vi.fn().mockRejectedValue(new Error('nope')) as never;

    const { getCatalog } = await import('./catalog.js');
    await getCatalog(ctx);
    await getCatalog(ctx);
    expect(list).toHaveBeenCalledTimes(1);

    await deliver(ctx, { id: 'evt_5', type: 'price.updated', data: { object: {} } });

    await getCatalog(ctx);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('未知事件 ignored 但仍 200,且不入幂等表', async () => {
    const ctx = createBillingContext(testConfig());
    const claim = vi.spyOn(ctx.storage, 'claimEvent');
    const result = await deliver(ctx, { id: 'evt_6', type: 'customer.created', data: { object: {} } });
    expect(result).toEqual({ received: true, ignored: true });
    expect(claim).not.toHaveBeenCalled();
  });
});

describe('webhook: 处理失败可被 Stripe 重试(两阶段认领)', () => {
  it('钩子抛错 → 向上抛(HTTP 500)并释放认领;重试时重新进入并成功', async () => {
    const config = testConfig();
    const hook = vi.fn().mockRejectedValueOnce(new Error('downstream 502')).mockResolvedValue(undefined);
    config.hooks = { onCheckoutCompleted: hook };
    const ctx = createBillingContext(config);
    const event = { id: 'evt_retry', type: 'checkout.session.completed', data: { object: paidSession() } };

    await expect(deliver(ctx, event)).rejects.toThrow(/downstream 502/);
    // 认领已被释放,不是「永久去重」
    expect((ctx.storage as ReturnType<typeof testConfig>['storage'] & { dump(): { events: string[] } }).dump().events).not.toContain('evt_retry');

    const retried = await deliver(ctx, event);
    expect(retried).toEqual({ received: true }); // 不是 duplicate
    expect(hook).toHaveBeenCalledTimes(2);
    expect((await ctx.storage.getEntitlementRows('u1')).purchases).toHaveLength(1); // 购买记录幂等,不重复

    // 成功后再来一次才是 duplicate
    expect(await deliver(ctx, event)).toEqual({ received: true, duplicate: true });
    expect(hook).toHaveBeenCalledTimes(2);
  });

  it('sync 失败(Stripe 暂时不可用)同样可重试', async () => {
    const config = testConfig();
    const ctx = createBillingContext(config);
    await ctx.storage.upsertCustomer({ userId: 'u3', stripeCustomerId: 'cus_3' });
    const list = vi.fn().mockRejectedValueOnce(new Error('stripe 503')).mockResolvedValue({ data: [proSub()], has_more: false });
    ctx.stripe.subscriptions.list = list as never;

    const event = subEvent('evt_s', 'customer.subscription.created', proSub());
    await expect(deliver(ctx, event)).rejects.toThrow(/stripe 503/);
    await deliver(ctx, event);
    expect((await ctx.storage.getEntitlementRows('u3')).subs).toHaveLength(1);
  });

  it('「处理中」认领在租约内视为重复;进程崩溃遗留的认领超过租约后可被重新认领', async () => {
    vi.useFakeTimers();
    try {
      const ctx = createBillingContext(testConfig({ webhookLeaseSeconds: 300 }));
      const event = { id: 'evt_lease', type: 'checkout.session.completed', data: { object: paidSession() } };

      // 另一实例已认领(模拟处理中 / 进程崩溃),但没有 complete 也没有 release
      expect(await ctx.storage.claimEvent('evt_lease', 'checkout.session.completed')).toBe(true);

      expect(await deliver(ctx, event)).toEqual({ received: true, duplicate: true });
      expect((await ctx.storage.getEntitlementRows('u1')).purchases).toHaveLength(0);

      vi.advanceTimersByTime(301_000); // 租约过期
      expect(await deliver(ctx, event)).toEqual({ received: true });
      expect((await ctx.storage.getEntitlementRows('u1')).purchases).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('处理成功的事件被标记为已处理:租约过期后 Stripe 再次投递也不会重复执行钩子', async () => {
    vi.useFakeTimers();
    try {
      const hook = vi.fn();
      const ctx = createBillingContext(testConfig({ webhookLeaseSeconds: 300, hooks: { onCheckoutCompleted: hook } }));
      const event = { id: 'evt_done', type: 'checkout.session.completed', data: { object: paidSession() } };

      expect(await deliver(ctx, event)).toEqual({ received: true });
      expect(hook).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(3600_000); // 远超租约:若事件仍是「处理中」就会被重新认领
      expect(await deliver(ctx, event)).toEqual({ received: true, duplicate: true });
      expect(hook).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('webhook: 迟到处理(故障恢复后事件乱序)', () => {
  const hoursAgo = (h: number) => Math.floor(Date.now() / 1000) - h * 3600;

  it('购买入库前就已被全额退款:迟到的 checkout.session.completed 不能把它记成 paid', async () => {
    const hook = vi.fn();
    const ctx = createBillingContext(testConfig({ hooks: { onCheckoutCompleted: hook } }));
    ctx.stripe.paymentIntents.retrieve = vi.fn().mockResolvedValue({ id: 'pi_1', latest_charge: { id: 'ch_1', refunded: true, disputed: false } }) as never;

    await deliver(ctx, { id: 'evt_late', type: 'checkout.session.completed', data: { object: paidSession({ created: hoursAgo(3) }) } });
    const [row] = (await ctx.storage.getEntitlementRows('u1')).purchases;
    expect(row!.status).toBe('refunded');
    expect(((await getEntitlements(ctx, 'u1')).hasAccess)['lifetime']).toBe(false);
  });

  it('正常流程(会话刚完成)不额外调用 Stripe;回查失败按 paid 处理', async () => {
    const ctx = createBillingContext(testConfig());
    const retrieve = vi.fn();
    ctx.stripe.paymentIntents.retrieve = retrieve as never;
    await deliver(ctx, { id: 'evt_fresh', type: 'checkout.session.completed', data: { object: paidSession({ created: Math.floor(Date.now() / 1000) }) } });
    expect(retrieve).not.toHaveBeenCalled();

    const ctx2 = createBillingContext(testConfig());
    ctx2.stripe.paymentIntents.retrieve = vi.fn().mockRejectedValue(new Error('permission')) as never;
    await deliver(ctx2, { id: 'evt_old', type: 'checkout.session.completed', data: { object: paidSession({ created: hoursAgo(5) }) } });
    expect((await ctx2.storage.getEntitlementRows('u1')).purchases[0]!.status).toBe('paid');
  });

  it('迟到的争议:charge 上的争议已胜诉 → 保持 paid;败诉 → 视为退款;仍在处理中 → disputed', async () => {
    const run = async (disputeStatus: string) => {
      const ctx = createBillingContext(testConfig());
      ctx.stripe.paymentIntents.retrieve = vi.fn().mockResolvedValue({ id: 'pi_1', latest_charge: { id: 'ch_1', refunded: false, disputed: true } }) as never;
      ctx.stripe.disputes.list = vi.fn().mockResolvedValue({ data: [{ id: 'dp_1', status: disputeStatus }] }) as never;
      await deliver(ctx, { id: 'evt_x', type: 'checkout.session.completed', data: { object: paidSession({ created: hoursAgo(4) }) } });
      return (await ctx.storage.getEntitlementRows('u1')).purchases[0]!.status;
    };
    expect(await run('won')).toBe('paid');
    expect(await run('lost')).toBe('refunded');
    expect(await run('needs_response')).toBe('disputed');
  });

  it('dispute.created 被重试到结案之后才处理:以 Stripe 上当前状态为准,不把已胜诉的购买重新冻结', async () => {
    const ctx = createBillingContext(testConfig());
    await deliver(ctx, { id: 'evt_buy', type: 'checkout.session.completed', data: { object: paidSession() } });
    ctx.stripe.disputes.retrieve = vi.fn().mockResolvedValue({ id: 'dp_1', status: 'won', payment_intent: 'pi_1' }) as never;

    await deliver(ctx, {
      id: 'evt_dp', type: 'charge.dispute.created', created: hoursAgo(2),
      data: { object: { id: 'dp_1', status: 'needs_response', payment_intent: 'pi_1' } },
    });
    expect((await ctx.storage.getEntitlementRows('u1')).purchases[0]!.status).toBe('paid');

    // 没迟到的 created 事件照常冻结,且不额外查询
    ctx.stripe.disputes.retrieve = vi.fn() as never;
    await deliver(ctx, {
      id: 'evt_dp2', type: 'charge.dispute.created', created: Math.floor(Date.now() / 1000),
      data: { object: { id: 'dp_2', status: 'needs_response', payment_intent: 'pi_1' } },
    });
    expect(ctx.stripe.disputes.retrieve).not.toHaveBeenCalled();
    expect((await ctx.storage.getEntitlementRows('u1')).purchases[0]!.status).toBe('disputed');
  });
});

describe('webhook: 延迟支付 / setup / 退款 / 争议', () => {
  it('延迟支付方式:completed(unpaid)不授予权益也不触发钩子;async_payment_succeeded 才开通', async () => {
    const config = testConfig();
    const hook = vi.fn();
    config.hooks = { onCheckoutCompleted: hook };
    const ctx = createBillingContext(config);

    await deliver(ctx, {
      id: 'evt_u1', type: 'checkout.session.completed',
      data: { object: paidSession({ payment_status: 'unpaid' }) },
    });
    expect(hook).not.toHaveBeenCalled();
    expect((await ctx.storage.getEntitlementRows('u1')).purchases).toHaveLength(0);
    expect((await getEntitlements(ctx, 'u1')).hasAccess).toEqual({ pro: false, lifetime: false });

    await deliver(ctx, {
      id: 'evt_u2', type: 'checkout.session.async_payment_succeeded',
      data: { object: paidSession({ payment_status: 'paid' }) },
    });
    expect(hook).toHaveBeenCalledTimes(1);
    expect((await getEntitlements(ctx, 'u1')).hasAccess).toEqual({ pro: true, lifetime: true });
  });

  it('async_payment_failed → onCheckoutFailed,不入库', async () => {
    const config = testConfig();
    const failed = vi.fn();
    config.hooks = { onCheckoutFailed: failed };
    const ctx = createBillingContext(config);
    await deliver(ctx, {
      id: 'evt_f', type: 'checkout.session.async_payment_failed',
      data: { object: paidSession({ payment_status: 'unpaid' }) },
    });
    expect(failed).toHaveBeenCalledWith({ userId: 'u1', planKey: 'lifetime', sessionId: 'cs_1' });
    expect((await ctx.storage.getEntitlementRows('u1')).purchases).toHaveLength(0);
  });

  it('100% 优惠券(no_payment_required)视为已到账', async () => {
    const ctx = createBillingContext(testConfig());
    await deliver(ctx, {
      id: 'evt_free', type: 'checkout.session.completed',
      data: { object: paidSession({ payment_status: 'no_payment_required', amount_total: 0 }) },
    });
    expect((await ctx.storage.getEntitlementRows('u1')).purchases).toHaveLength(1);
  });

  it('setup 模式的会话被忽略(不会被当成订阅)', async () => {
    const config = testConfig();
    const hook = vi.fn();
    config.hooks = { onCheckoutCompleted: hook };
    const ctx = createBillingContext(config);
    const list = vi.fn();
    ctx.stripe.subscriptions.list = list as never;
    await deliver(ctx, {
      id: 'evt_setup', type: 'checkout.session.completed',
      data: { object: paidSession({ mode: 'setup', payment_status: 'no_payment_required' }) },
    });
    expect(hook).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it('订阅模式 checkout(试用 no_payment_required):同步订阅并触发钩子,mode=subscription', async () => {
    const config = testConfig();
    const hook = vi.fn();
    config.hooks = { onCheckoutCompleted: hook };
    const ctx = createBillingContext(config);
    await ctx.storage.upsertCustomer({ userId: 'u3', stripeCustomerId: 'cus_3' });
    ctx.stripe.subscriptions.list = vi.fn().mockResolvedValue({ data: [proSub()], has_more: false }) as never;

    await deliver(ctx, {
      id: 'evt_subco', type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_sub', mode: 'subscription', payment_status: 'no_payment_required', customer: 'cus_3',
          client_reference_id: 'u3', metadata: { userId: 'u3', planKey: 'pro_monthly' }, amount_total: 0, currency: 'usd',
        },
      },
    });
    expect(hook).toHaveBeenCalledWith(expect.objectContaining({ mode: 'subscription', planKey: 'pro_monthly' }));
    expect((await ctx.storage.getEntitlementRows('u3')).subs).toHaveLength(1);
  });

  it('全额退款撤销买断权益;部分退款不撤销', async () => {
    const ctx = createBillingContext(testConfig());
    await deliver(ctx, { id: 'evt_p', type: 'checkout.session.completed', data: { object: paidSession() } });
    expect((await getEntitlements(ctx, 'u1')).hasAccess.lifetime).toBe(true);

    await deliver(ctx, {
      id: 'evt_r0', type: 'charge.refunded',
      data: { object: { id: 'ch_1', refunded: false, amount_refunded: 1000, payment_intent: 'pi_1' } },
    });
    expect((await getEntitlements(ctx, 'u1')).hasAccess.lifetime).toBe(true);

    await deliver(ctx, {
      id: 'evt_r1', type: 'charge.refunded',
      data: { object: { id: 'ch_1', refunded: true, amount_refunded: 39900, payment_intent: 'pi_1' } },
    });
    expect((await getEntitlements(ctx, 'u1')).hasAccess.lifetime).toBe(false);
    expect((await ctx.storage.getEntitlementRows('u1')).purchases[0]?.status).toBe('refunded');
  });

  it('争议:发起即冻结,胜诉恢复,败诉按退款处理;已退款的不会被胜诉恢复', async () => {
    const ctx = createBillingContext(testConfig());
    const access = async () => (await getEntitlements(ctx, 'u1')).hasAccess.lifetime;
    const dispute = (id: string, type: string, status = 'needs_response') => ({
      id, type, data: { object: { id: 'dp_1', payment_intent: 'pi_1', status } },
    });

    await deliver(ctx, { id: 'evt_p', type: 'checkout.session.completed', data: { object: paidSession() } });
    await deliver(ctx, dispute('evt_d1', 'charge.dispute.created'));
    expect(await access()).toBe(false);

    await deliver(ctx, dispute('evt_d2', 'charge.dispute.closed', 'won'));
    expect(await access()).toBe(true);

    await deliver(ctx, dispute('evt_d3', 'charge.dispute.created'));
    await deliver(ctx, dispute('evt_d4', 'charge.dispute.closed', 'lost'));
    expect(await access()).toBe(false);
    expect((await ctx.storage.getEntitlementRows('u1')).purchases[0]?.status).toBe('refunded');

    // 败诉后(refunded)再来一次胜诉事件不得把权益恢复
    await deliver(ctx, dispute('evt_d5', 'charge.dispute.closed', 'won'));
    expect(await access()).toBe(false);
  });
});

describe('webhook: 佣金阶段独立认领与重试', () => {
  it('佣金阶段失败只重跑佣金,主管线(权益 / 钩子)不会重复执行', async () => {
    const commissionStorage = new InMemoryCommissionStorage();
    const engine = new CommissionEngine({ config: { programId: 'default', storage: commissionStorage } });
    const clawback = vi.spyOn(engine, 'clawbackByOrder').mockRejectedValueOnce(new Error('db blip')).mockResolvedValue({
      orderId: 'in_1', refundedCount: 0, paidRequiresManual: [],
    });
    const config = testConfig({ commission: { engine } });
    const ctx = createBillingContext(config);
    const setStatus = vi.spyOn(ctx.storage, 'setPurchaseStatusByPaymentIntent');

    await deliver(ctx, { id: 'evt_p', type: 'checkout.session.completed', data: { object: paidSession() } });

    const refundEvent = {
      id: 'evt_refund', type: 'charge.refunded',
      data: { object: { id: 'ch_1', refunded: true, amount_refunded: 39900, payment_intent: 'pi_1', invoice: 'in_1' } },
    };
    await expect(deliver(ctx, refundEvent)).rejects.toThrow(/db blip/);
    expect(setStatus).toHaveBeenCalledTimes(1); // 主管线阶段已完成

    const retried = await deliver(ctx, refundEvent);
    expect(retried).toEqual({ received: true }); // 佣金阶段补跑成功
    expect(clawback).toHaveBeenCalledTimes(2);
    expect(setStatus).toHaveBeenCalledTimes(1); // 主管线没有重复执行

    expect(await deliver(ctx, refundEvent)).toEqual({ received: true, duplicate: true });
    expect(clawback).toHaveBeenCalledTimes(2);
  });

  it('只与佣金有关的事件:未启用佣金时忽略;启用后进入佣金阶段', async () => {
    const plain = createBillingContext(testConfig());
    expect(await deliver(plain, { id: 'evt_t', type: 'transfer.reversed', data: { object: {} } })).toEqual({
      received: true,
      ignored: true,
    });

    const engine = new CommissionEngine({ config: { programId: 'default', storage: new InMemoryCommissionStorage() } });
    const withCommission = createBillingContext(testConfig({ commission: { engine } }));
    expect(await deliver(withCommission, { id: 'evt_t', type: 'transfer.reversed', data: { object: {} } })).toEqual({
      received: true,
    });
  });
});

describe('HTTP 契约', () => {
  it('未登录 checkout/me/portal → 401;非法 planKey → 400;未知路径 → 404', async () => {
    const config = testConfig();
    const ctx = createBillingContext(config);
    ctx.stripe.prices.list = vi.fn().mockResolvedValue({ data: [] }) as never;
    ctx.stripe.prices.retrieve = vi.fn().mockRejectedValue(new Error('nope')) as never;

    const base = { headers: {}, userId: null } as const;

    expect((await handleBillingRequest(config, { ...base, method: 'POST', path: 'checkout', jsonBody: { planKey: 'pro_monthly' } })).status).toBe(401);
    expect((await handleBillingRequest(config, { ...base, method: 'GET', path: 'me' })).status).toBe(401);
    expect((await handleBillingRequest(config, { ...base, method: 'POST', path: 'portal' })).status).toBe(401);
    expect((await handleBillingRequest(config, { ...base, method: 'POST', path: 'sync', jsonBody: { sessionId: 'cs_1' } })).status).toBe(401);

    const badPlan = await handleBillingRequest(config, {
      ...base,
      userId: 'u1',
      method: 'POST',
      path: 'checkout',
      jsonBody: { planKey: '' },
    });
    expect(badPlan.status).toBe(400);

    expect((await handleBillingRequest(config, { ...base, method: 'GET', path: 'nope' })).status).toBe(404);
  });

  it('webhook 验签失败经 HTTP 层返回 400,缺 raw body 返回 500', async () => {
    const config = testConfig();
    const ctx = createBillingContext(config);
    ctx.stripe.webhooks.constructEventAsync = vi.fn().mockRejectedValue(new Error('bad')) as never;

    const badSig = await handleBillingRequest(config, {
      method: 'POST',
      path: 'webhook',
      headers: { 'stripe-signature': 'sig' },
      rawBody: '{}',
      userId: null,
    });
    expect(badSig.status).toBe(400);

    const noRaw = await handleBillingRequest(config, {
      method: 'POST',
      path: 'webhook',
      headers: {},
      userId: null,
    });
    expect(noRaw.status).toBe(500);
  });

  it('webhook 内部失败(含 Stripe SDK 错误)一律 500,让 Stripe 重试(不被转成 502)', async () => {
    const config = testConfig();
    const ctx = createBillingContext(config);
    await ctx.storage.upsertCustomer({ userId: 'u3', stripeCustomerId: 'cus_3' });
    const stripeErr = Object.assign(new Error('connection reset'), { type: 'StripeConnectionError' });
    ctx.stripe.subscriptions.list = vi.fn().mockRejectedValue(stripeErr) as never;
    stubEvent(ctx, subEvent('evt_x', 'customer.subscription.updated', proSub()));

    const res = await handleBillingRequest(config, {
      method: 'POST', path: 'webhook', headers: { 'stripe-signature': 'sig' }, rawBody: '{}', userId: null,
    });
    expect(res.status).toBe(500);
  });

  it('登录用户 GET me 返回权益结构(含 unavailablePlans)', async () => {
    const config = testConfig();
    const res = await handleBillingRequest(config, { method: 'GET', path: 'me', headers: {}, userId: 'u9' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ entitlements: [], hasAccess: { pro: false, lifetime: false }, unavailablePlans: [] });
  });

  function checkoutSetup(overrides?: Partial<BillingConfig>) {
    const config = testConfig({ urls: {
      checkoutSuccess: 'https://app.test/billing/success?session_id={CHECKOUT_SESSION_ID}',
      checkoutCancel: 'https://app.test/pricing',
      portalReturn: 'https://app.test/account',
      allowedRedirectOrigins: ['https://desktop.test'],
    }, ...overrides });
    const ctx = createBillingContext(config);
    const create = vi.fn().mockResolvedValue({ id: 'cs_9', url: 'https://checkout.stripe.com/c/cs_9' });
    ctx.stripe.checkout.sessions.create = create as never;
    ctx.stripe.customers.create = vi.fn().mockResolvedValue({ id: 'cus_9' }) as never;
    const post = (jsonBody: unknown, extra: object = {}) =>
      handleBillingRequest(config, { method: 'POST', path: 'checkout', headers: {}, userId: 'u1', jsonBody, ...extra });
    return { config, ctx, create, post };
  }

  it('checkout:successUrl/cancelUrl 必须在来源白名单内(防开放重定向)', async () => {
    const { create, post } = checkoutSetup();

    const evil = await post({ planKey: 'lifetime', successUrl: 'https://evil.test/steal' });
    expect(evil.status).toBe(400);
    expect(evil.body).toMatchObject({ error: 'invalid_request' });
    expect((await post({ planKey: 'lifetime', cancelUrl: 'javascript:alert(1)' })).status).toBe(400);
    expect((await post({ planKey: 'lifetime', successUrl: 'myapp://success' })).status).toBe(400);
    expect((await post({ planKey: 'lifetime', successUrl: 42 })).status).toBe(400);
    expect(create).not.toHaveBeenCalled();

    const same = await post({ planKey: 'lifetime', successUrl: 'https://app.test/ok?s={CHECKOUT_SESSION_ID}' });
    expect(same.status).toBe(200);
    const extra = await post({ planKey: 'lifetime', successUrl: 'https://desktop.test/return', cancelUrl: 'https://desktop.test/c' });
    expect(extra.status).toBe(200);
    expect(create.mock.calls[0]![0].success_url).toBe('https://app.test/ok?s={CHECKOUT_SESSION_ID}');
    expect(create.mock.calls[1]![0].success_url).toBe('https://desktop.test/return');
  });

  it('checkout:test/sandbox 密钥下本机回环地址(任意端口)自动放行;live 密钥下不放行', async () => {
    const { create, post } = checkoutSetup();
    for (const url of ['http://localhost:5173/ok', 'http://127.0.0.1:3000/ok', 'http://[::1]:8080/ok']) {
      expect((await post({ planKey: 'lifetime', successUrl: url })).status).toBe(200);
    }
    expect(create.mock.calls.map((c) => c[0].success_url)).toEqual([
      'http://localhost:5173/ok',
      'http://127.0.0.1:3000/ok',
      'http://[::1]:8080/ok',
    ]);
    // 看起来像回环的其它主机名不算
    expect((await post({ planKey: 'lifetime', successUrl: 'http://localhost.evil.test/ok' })).status).toBe(400);

    const live = checkoutSetup({ stripe: { secretKey: 'sk_live_123', webhookSecret: 'whsec_123', publishableKey: 'pk_live_123' } });
    expect((await live.post({ planKey: 'lifetime', successUrl: 'http://localhost:5173/ok' })).status).toBe(400);
    expect(live.create).not.toHaveBeenCalled();
  });

  it('checkout:Stripe 判定金额过小(amount_too_small)→ 400 invalid_request,保留 Stripe 提示', async () => {
    const { ctx, post } = checkoutSetup({
      plans: [{ key: 'topup', type: 'credit_variable', variableProductId: 'prod_v', variableCurrency: 'cny' }],
    });
    ctx.stripe.checkout.sessions.create = vi.fn().mockRejectedValue(
      Object.assign(new Error('The Checkout Session total amount due must add up to at least ¥3.00'), {
        type: 'StripeInvalidRequestError',
        code: 'amount_too_small',
      }),
    ) as never;
    const res = await post({ planKey: 'topup', amount: 100 });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'invalid_request', message: expect.stringContaining('at least ¥3.00') });
  });

  it('checkout:quantity / amount 必须是整数;邮箱姓名随首次建 customer 传给 Stripe', async () => {
    const { ctx, post } = checkoutSetup();
    expect((await post({ planKey: 'lifetime', quantity: '3' })).status).toBe(400);
    expect((await post({ planKey: 'lifetime', amount: 5.5 })).status).toBe(400);

    const ok = await post({ planKey: 'lifetime' }, { userEmail: 'a@b.com', userName: 'Alice' });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ url: 'https://checkout.stripe.com/c/cs_9' });
    expect((ctx.stripe.customers.create as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toEqual({
      metadata: { userId: 'u1' }, email: 'a@b.com', name: 'Alice',
    });
  });

  it('checkout:已有订阅 → 409 already_subscribed', async () => {
    const { ctx, post } = checkoutSetup();
    await ctx.storage.upsertSubscription({
      stripeSubscriptionId: 'sub_x', userId: 'u1', planKey: 'pro_monthly', status: 'active',
      currentPeriodEnd: new Date(Date.now() + 86400_000), cancelAtPeriodEnd: false, raw: {},
    });
    ctx.stripe.prices.list = vi.fn().mockResolvedValue({ data: [{ id: 'price_pm', active: true }] }) as never;
    const res = await post({ planKey: 'pro_monthly' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'already_subscribed' });
  });

  it('Stripe SDK 错误(含 Restricted Key 缺权限)→ 502 并带上可读提示', async () => {
    const { ctx, post } = checkoutSetup();
    const permErr = Object.assign(new Error("does not have the required permissions"), { type: 'StripePermissionError' });
    ctx.stripe.checkout.sessions.create = vi.fn().mockRejectedValue(permErr) as never;
    const res = await post({ planKey: 'lifetime' });
    expect(res.status).toBe(502);
    expect((res.body as { message: string }).message).toContain('Restricted Key');
  });

  it('live 密钥下 Stripe 报错不原样回给浏览器(完整信息只进日志);test 密钥照常透出', async () => {
    const permErr = Object.assign(new Error("The provided key 'rk_live_****abcd' does not have the required permissions"), {
      type: 'StripePermissionError',
    });
    const live = checkoutSetup({ stripe: { secretKey: 'sk_live_123', webhookSecret: 'whsec_123', publishableKey: 'pk_live_123' } });
    live.ctx.stripe.checkout.sessions.create = vi.fn().mockRejectedValue(permErr) as never;
    const res = await live.post({ planKey: 'lifetime' });
    expect(res.status).toBe(502);
    const message = (res.body as { message: string }).message;
    expect(message).not.toContain('rk_live');
    expect(message).not.toContain('permissions');
  });

  it('POST sync:校验会话归属,幂等补录购买', async () => {
    const config = testConfig();
    const ctx = createBillingContext(config);
    const retrieve = vi.fn().mockResolvedValue({ ...paidSession(), status: 'complete', customer: null });
    ctx.stripe.checkout.sessions.retrieve = retrieve as never;
    const call = (userId: string | null, jsonBody: unknown) =>
      handleBillingRequest(config, { method: 'POST', path: 'sync', headers: {}, userId, jsonBody });

    expect((await call('u1', {})).status).toBe(400);
    expect((await call('u1', { sessionId: 'not-a-session' })).status).toBe(400);
    expect((await call('intruder', { sessionId: 'cs_1' })).status).toBe(403); // 别人的会话

    expect((await call('u1', { sessionId: 'cs_1' })).status).toBe(200);
    expect((await call('u1', { sessionId: 'cs_1' })).status).toBe(200); // 幂等
    expect((await ctx.storage.getEntitlementRows('u1')).purchases).toHaveLength(1);
  });

  it('POST sync:延迟支付尚未到账的会话不入库', async () => {
    const config = testConfig();
    const ctx = createBillingContext(config);
    ctx.stripe.checkout.sessions.retrieve = vi.fn().mockResolvedValue({
      ...paidSession({ payment_status: 'unpaid' }), status: 'complete', customer: null,
    }) as never;
    const res = await handleBillingRequest(config, {
      method: 'POST', path: 'sync', headers: {}, userId: 'u1', jsonBody: { sessionId: 'cs_1' },
    });
    expect(res.status).toBe(200);
    expect((await ctx.storage.getEntitlementRows('u1')).purchases).toHaveLength(0);
  });
});
