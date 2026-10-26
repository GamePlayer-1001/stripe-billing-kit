import { describe, expect, it, vi } from 'vitest';
import { createBillingContext } from './config.js';
import type { PlanDef } from './config.js';
import { syncCheckoutSession, syncStripeToDb } from './sync.js';
import { testConfig } from './testing.js';

const PLANS: PlanDef[] = [
  { key: 'pro_monthly', type: 'subscription', ref: { lookupKey: 'pro_monthly' }, features: ['pro'] },
  { key: 'first_7d', type: 'first_trial', trialDays: 7, trialConvertsTo: 'pro_monthly', features: ['pro_trial'] },
  { key: 'lifetime', type: 'one_time', ref: { priceId: 'price_life' }, features: ['pro', 'lifetime'] },
];

const sub = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  status: 'active',
  cancel_at_period_end: false,
  metadata: { planKey: 'pro_monthly' },
  items: { data: [{ current_period_end: Math.floor(Date.now() / 1000) + 86400, price: { id: 'price_pm', lookup_key: 'pro_monthly' } }] },
  ...over,
});

async function setup() {
  const ctx = createBillingContext(testConfig({ plans: PLANS }));
  await ctx.storage.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_1' });
  return ctx;
}

describe('syncStripeToDb', () => {
  it('翻页读取全部订阅(has_more),全部落库', async () => {
    const ctx = await setup();
    const list = vi
      .fn()
      .mockResolvedValueOnce({ data: [sub('sub_1'), sub('sub_2')], has_more: true })
      .mockResolvedValueOnce({ data: [sub('sub_3', { status: 'canceled' })], has_more: false });
    ctx.stripe.subscriptions.list = list as never;

    await syncStripeToDb(ctx, 'cus_1');
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[1]![0]).toMatchObject({ starting_after: 'sub_2', status: 'all' });
    const { subs } = await ctx.storage.getEntitlementRows('u1');
    expect(subs.map((s) => s.stripeSubscriptionId).sort()).toEqual(['sub_1', 'sub_2', 'sub_3']);
  });

  it('first_trial:试用期落试用套餐,转正后同一订阅自动变成转正套餐(权益随之切换)', async () => {
    const ctx = await setup();
    const trialSub = (status: string) =>
      sub('sub_t', { status, metadata: { planKey: 'first_7d', trialPlanKey: 'first_7d', isFirstTrial: 'true' } });

    ctx.stripe.subscriptions.list = vi.fn().mockResolvedValue({ data: [trialSub('trialing')], has_more: false }) as never;
    await syncStripeToDb(ctx, 'cus_1');
    expect((await ctx.storage.getEntitlementRows('u1')).subs[0]?.planKey).toBe('first_7d');

    ctx.stripe.subscriptions.list = vi.fn().mockResolvedValue({ data: [trialSub('active')], has_more: false }) as never;
    await syncStripeToDb(ctx, 'cus_1');
    expect((await ctx.storage.getEntitlementRows('u1')).subs[0]?.planKey).toBe('pro_monthly');
  });

  it('无法解析 planKey 的订阅记为 unknown(不授予权益),但仍落库', async () => {
    const ctx = await setup();
    ctx.stripe.subscriptions.list = vi.fn().mockResolvedValue({
      data: [sub('sub_x', { metadata: {}, items: { data: [{ price: { id: 'mystery' } }] } })],
      has_more: false,
    }) as never;
    await syncStripeToDb(ctx, 'cus_1');
    const { subs } = await ctx.storage.getEntitlementRows('u1');
    expect(subs[0]).toMatchObject({ planKey: 'unknown', currentPeriodEnd: null });
  });

  it('customer 找不到对应用户 → 直接返回,不调 subscriptions.list', async () => {
    const ctx = await setup();
    ctx.stripe.customers.retrieve = vi.fn().mockResolvedValue({ id: 'cus_ghost', metadata: {} }) as never;
    const list = vi.fn();
    ctx.stripe.subscriptions.list = list as never;
    await syncStripeToDb(ctx, 'cus_ghost');
    expect(list).not.toHaveBeenCalled();
  });
});

describe('syncCheckoutSession', () => {
  const session = (over: Record<string, unknown> = {}) => ({
    id: 'cs_1', status: 'complete', mode: 'payment', payment_status: 'paid', customer: null,
    client_reference_id: 'u1', metadata: { userId: 'u1', planKey: 'lifetime' }, amount_total: 100, currency: 'usd', payment_intent: 'pi_1',
    ...over,
  });

  it('拒绝非法 session id 形状', async () => {
    const ctx = await setup();
    await expect(syncCheckoutSession(ctx, 'sub_123')).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(syncCheckoutSession(ctx, 'cs_ok; DROP TABLE')).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('传入 userId 时校验会话归属(client_reference_id 兜底)', async () => {
    const ctx = await setup();
    ctx.stripe.checkout.sessions.retrieve = vi.fn().mockResolvedValue(session({ metadata: {} })) as never;
    await expect(syncCheckoutSession(ctx, 'cs_1', { userId: 'intruder' })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    await expect(syncCheckoutSession(ctx, 'cs_1', { userId: 'u1' })).resolves.toEqual({ recorded: false }); // 缺 planKey → 不入库
  });

  it('未完成的会话不处理;已完成 payment 会话入库并返回 recorded,第二次幂等', async () => {
    const ctx = await setup();
    const retrieve = vi.fn().mockResolvedValue(session({ status: 'open' }));
    ctx.stripe.checkout.sessions.retrieve = retrieve as never;
    expect(await syncCheckoutSession(ctx, 'cs_1', { userId: 'u1' })).toEqual({ recorded: false });
    expect((await ctx.storage.getEntitlementRows('u1')).purchases).toHaveLength(0);

    retrieve.mockResolvedValue(session());
    expect(await syncCheckoutSession(ctx, 'cs_1', { userId: 'u1' })).toEqual({ recorded: true });
    expect(await syncCheckoutSession(ctx, 'cs_1', { userId: 'u1' })).toEqual({ recorded: false });
    expect((await ctx.storage.getEntitlementRows('u1')).purchases).toHaveLength(1);
  });

  it('订阅类会话:同步该 customer 的订阅', async () => {
    const ctx = await setup();
    ctx.stripe.checkout.sessions.retrieve = vi.fn().mockResolvedValue(
      session({ mode: 'subscription', payment_status: 'paid', customer: 'cus_1', metadata: { userId: 'u1', planKey: 'pro_monthly' } }),
    ) as never;
    ctx.stripe.subscriptions.list = vi.fn().mockResolvedValue({ data: [sub('sub_s')], has_more: false }) as never;
    await syncCheckoutSession(ctx, 'cs_1', { userId: 'u1' });
    expect((await ctx.storage.getEntitlementRows('u1')).subs).toHaveLength(1);
  });
});

describe('syncCheckoutSession: 会话不存在', () => {
  it('格式合法但 Stripe 查无此会话 → 404 not_found,而不是 502', async () => {
    const ctx = await setup();
    ctx.stripe.checkout.sessions.retrieve = vi.fn().mockRejectedValue(
      Object.assign(new Error('No such checkout.session'), { type: 'StripeInvalidRequestError', code: 'resource_missing' }),
    ) as never;
    await expect(syncCheckoutSession(ctx, 'cs_test_nope', { userId: 'u1' })).rejects.toMatchObject({ code: 'not_found', status: 404 });
  });

  it('其它 Stripe 错误仍按 stripe 错误处理', async () => {
    const ctx = await setup();
    ctx.stripe.checkout.sessions.retrieve = vi.fn().mockRejectedValue(
      Object.assign(new Error('boom'), { type: 'StripeAPIError' }),
    ) as never;
    await expect(syncCheckoutSession(ctx, 'cs_test_x', { userId: 'u1' })).rejects.toMatchObject({ code: 'stripe' });
  });
});
