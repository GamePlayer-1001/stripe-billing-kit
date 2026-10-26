import { describe, expect, it, vi } from 'vitest';
import { createBillingContext } from './config.js';
import { reportUsage, getMeterUsage } from './metered.js';
import { BillingError } from './errors.js';
import { testConfig } from './testing.js';
import type { PlanDef } from './config.js';

const METERED_PLANS: PlanDef[] = [
  { key: 'pro_monthly', type: 'subscription', ref: { priceId: 'price_sub' }, features: ['pro'] },
  { key: 'metered_tokens', type: 'metered', ref: { priceId: 'price_meter' }, features: ['api'], meterEventName: 'tokens', meterId: 'mtr_1' },
  { key: 'metered_no_id', type: 'metered', ref: { priceId: 'price_meter2' }, features: ['api'], meterEventName: 'calls' },
  {
    key: 'metered_custom', type: 'metered', ref: { priceId: 'price_meter3' }, features: ['api'],
    meterEventName: 'bytes', meterCustomerKey: 'customer_id', meterValueKey: 'amount',
  },
];

const nowSec = () => Math.floor(Date.now() / 1000);

function setup() {
  const ctx = createBillingContext(testConfig({ plans: METERED_PLANS }));
  const meterCreate = vi.fn().mockResolvedValue({ identifier: 'me_1' });
  ctx.stripe.v2.billing.meterEvents.create = meterCreate as never;
  return { ctx, meterCreate };
}

describe('metered: reportUsage', () => {
  it('未知 planKey / 非 metered 类型 / 非法 value → 拒绝', async () => {
    const { ctx } = setup();
    await ctx.storage.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_1' });

    await expect(reportUsage(ctx, { userId: 'u1', planKey: 'nope', value: 1 })).rejects.toThrow(/未知 planKey/);
    await expect(reportUsage(ctx, { userId: 'u1', planKey: 'pro_monthly', value: 1 })).rejects.toThrow(/不是 metered 类型/);
    await expect(reportUsage(ctx, { userId: 'u1', planKey: 'metered_tokens', value: 0 })).rejects.toThrow(BillingError);
    await expect(reportUsage(ctx, { userId: 'u1', planKey: 'metered_tokens', value: 1.5 })).rejects.toThrow(/正整数/);
    await expect(reportUsage(ctx, { userId: 'u1', planKey: 'metered_tokens', value: -3 })).rejects.toThrow(/正整数/);
  });

  it('上报事件:event_name / payload / 时间戳正确;不传 identifier 则每次调用都是独立事件(不带幂等 key)', async () => {
    const { ctx, meterCreate } = setup();
    await ctx.storage.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_1' });

    const ts = nowSec() - 3600;
    const result = await reportUsage(ctx, { userId: 'u1', planKey: 'metered_tokens', value: 42, timestamp: ts });
    expect(result).toEqual({ eventId: 'me_1', timestamp: ts });

    const [params, options] = meterCreate.mock.calls[0]!;
    expect(params.event_name).toBe('tokens');
    expect(params.payload).toEqual({ value: '42', stripe_customer_id: 'cus_1' });
    expect(params.timestamp).toBe(new Date(ts * 1000).toISOString());
    expect(params.identifier).toBeUndefined();
    expect(options).toBeUndefined();
  });

  it('同一秒内两次并发上报(相同数值)都会计入 —— 用量事件是可加的,不能按「用户+套餐+秒」去重', async () => {
    const { ctx, meterCreate } = setup();
    await ctx.storage.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_1' });
    const ts = nowSec() - 60;
    await Promise.all([
      reportUsage(ctx, { userId: 'u1', planKey: 'metered_tokens', value: 1000, timestamp: ts }),
      reportUsage(ctx, { userId: 'u1', planKey: 'metered_tokens', value: 1000, timestamp: ts }),
    ]);
    expect(meterCreate).toHaveBeenCalledTimes(2);
    for (const call of meterCreate.mock.calls) expect(call[1]).toBeUndefined();
  });

  it('传 identifier:作为 Stripe 事件标识与幂等 key(网络重试防重复);超长 identifier 退化为哈希', async () => {
    const { ctx, meterCreate } = setup();
    await ctx.storage.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_1' });

    await reportUsage(ctx, { userId: 'u1', planKey: 'metered_tokens', value: 5, identifier: 'req_123' });
    const [params, options] = meterCreate.mock.calls[0]!;
    expect(params.identifier).toBe('req_123');
    expect(options).toEqual({ idempotencyKey: 'bk:usage:req_123' });

    await reportUsage(ctx, { userId: 'u1', planKey: 'metered_tokens', value: 5, identifier: 'r'.repeat(400) });
    expect(meterCreate.mock.calls[1]![1].idempotencyKey.length).toBeLessThan(255);
  });

  it('附加 dimensions 合并进 payload;无 customer 记录时自动创建', async () => {
    const { ctx, meterCreate } = setup();
    ctx.stripe.customers.create = vi.fn().mockResolvedValue({ id: 'cus_auto' }) as never;

    await reportUsage(ctx, { userId: 'u_new', planKey: 'metered_tokens', value: 7, dimensions: { model: 'gpt' } });
    const [params] = meterCreate.mock.calls[0]!;
    expect(params.payload).toEqual({ value: '7', stripe_customer_id: 'cus_auto', model: 'gpt' });
    expect(ctx.stripe.customers.create).toHaveBeenCalledTimes(1);
  });

  it('dimensions 不能覆盖保留 key(value / 客户映射),Meter 自定义 payload key 同样受保护', async () => {
    const { ctx, meterCreate } = setup();
    await ctx.storage.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_1' });

    for (const key of ['value', 'stripe_customer_id']) {
      await expect(
        reportUsage(ctx, { userId: 'u1', planKey: 'metered_tokens', value: 1, dimensions: { [key]: 'x' } }),
      ).rejects.toMatchObject({ code: 'invalid_request' });
    }
    expect(meterCreate).not.toHaveBeenCalled();

    // 自定义映射:payload 用 customer_id / amount;此时 value 不再是保留 key
    await reportUsage(ctx, { userId: 'u1', planKey: 'metered_custom', value: 9, dimensions: { value: 'region' } });
    expect(meterCreate.mock.calls[0]![0].payload).toEqual({ value: 'region', amount: '9', customer_id: 'cus_1' });
    await expect(
      reportUsage(ctx, { userId: 'u1', planKey: 'metered_custom', value: 9, dimensions: { amount: 'x' } }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('timestamp 只校验是合法 Unix 秒;35 天 / 5 分钟的时间窗交给 Stripe 判定', async () => {
    const { ctx, meterCreate } = setup();
    await ctx.storage.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_1' });
    const base = { userId: 'u1', planKey: 'metered_tokens', value: 1 };

    await expect(reportUsage(ctx, { ...base, timestamp: 1.5 })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(reportUsage(ctx, { ...base, timestamp: -1 })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(meterCreate).not.toHaveBeenCalled();

    // 窗口之外的时间戳不再被套件拦截,而是原样交给 Stripe(Stripe 拒绝时由 wrapStripeError 转成错误)
    await expect(reportUsage(ctx, { ...base, timestamp: nowSec() - 36 * 24 * 3600 })).resolves.toBeTruthy();
    expect(meterCreate).toHaveBeenCalledTimes(1);
    meterCreate.mockRejectedValueOnce(Object.assign(new Error('timestamp too far in the future'), { type: 'StripeInvalidRequestError' }));
    await expect(reportUsage(ctx, { ...base, timestamp: nowSec() + 3600 })).rejects.toMatchObject({
      code: 'stripe',
      message: expect.stringContaining('timestamp too far in the future'),
    });
  });

  it('调用方没传 timestamp 时不发给 Stripe:同一 identifier 的重试参数完全一致,能命中幂等缓存', async () => {
    const { ctx, meterCreate } = setup();
    await ctx.storage.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_1' });
    const input = { userId: 'u1', planKey: 'metered_tokens', value: 3, identifier: 'req-1' };

    vi.useFakeTimers();
    try {
      await reportUsage(ctx, input);
      vi.advanceTimersByTime(2000); // 跨过几秒:以前默认 timestamp=now 会让两次请求参数不同
      await reportUsage(ctx, input);
    } finally {
      vi.useRealTimers();
    }

    const [a, b] = meterCreate.mock.calls;
    expect(a![0].timestamp).toBeUndefined();
    expect(a![0]).toEqual(b![0]);
    expect(a![1]).toEqual(b![1]); // 同一个幂等 key
  });

  it('Stripe 调用失败 → stripe 错误', async () => {
    const { ctx } = setup();
    await ctx.storage.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_1' });
    ctx.stripe.v2.billing.meterEvents.create = vi.fn().mockRejectedValue(new Error('rate limited')) as never;
    await expect(reportUsage(ctx, { userId: 'u1', planKey: 'metered_tokens', value: 1 })).rejects.toMatchObject({
      code: 'stripe',
      message: expect.stringContaining('上报用量失败'),
    });
  });
});

describe('metered: getMeterUsage', () => {
  it('未设置 meterId → config 错误', async () => {
    const { ctx } = setup();
    await ctx.storage.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_1' });
    await expect(getMeterUsage(ctx, { userId: 'u1', planKey: 'metered_no_id' })).rejects.toThrow(/未设置 meterId/);
  });

  it('汇总周期内 aggregated_value,支持 ISO/Unix 两种周期参数', async () => {
    const { ctx } = setup();
    await ctx.storage.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_1' });
    const listSummaries = vi.fn().mockResolvedValue({
      data: [{ aggregated_value: 100 }, { aggregated_value: 23 }],
    });
    ctx.stripe.billing.meters.listEventSummaries = listSummaries as never;

    const result = await getMeterUsage(ctx, {
      userId: 'u1',
      planKey: 'metered_tokens',
      periodStart: '2026-07-01T00:00:00.000Z',
      periodEnd: 1_800_000_000,
    });
    expect(result.totalUsage).toBe(123);
    expect(result.periodStart).toBe('2026-07-01T00:00:00.000Z');
    expect(result.periodEnd).toBe(new Date(1_800_000_000 * 1000).toISOString());

    const [meterId, query] = listSummaries.mock.calls[0]!;
    expect(meterId).toBe('mtr_1');
    expect(query).toMatchObject({ customer: 'cus_1', end_time: 1_800_000_000 });
  });

  it('汇总结果分页:翻完所有页再求和;起止时间对齐到分钟', async () => {
    const { ctx } = setup();
    await ctx.storage.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_1' });
    const listSummaries = vi
      .fn()
      .mockResolvedValueOnce({ data: [{ id: 'mes_1', aggregated_value: 10 }, { id: 'mes_2', aggregated_value: 20 }], has_more: true })
      .mockResolvedValueOnce({ data: [{ id: 'mes_3', aggregated_value: 5 }], has_more: false });
    ctx.stripe.billing.meters.listEventSummaries = listSummaries as never;

    const result = await getMeterUsage(ctx, {
      userId: 'u1', planKey: 'metered_tokens', periodStart: 1_799_990_000 + 17, periodEnd: 1_800_000_000 + 41,
    });
    expect(result.totalUsage).toBe(35);
    expect(listSummaries).toHaveBeenCalledTimes(2);
    expect(listSummaries.mock.calls[1]![1]).toMatchObject({ starting_after: 'mes_2' });
    const q = listSummaries.mock.calls[0]![1];
    expect(q.start_time % 60).toBe(0);
    expect(q.end_time % 60).toBe(0);
  });

  it('默认统计「当前订阅周期」:取本地订阅副本里的 current_period_start', async () => {
    const { ctx } = setup();
    await ctx.storage.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_1' });
    const periodStart = nowSec() - 5 * 24 * 3600;
    await ctx.storage.upsertSubscription({
      stripeSubscriptionId: 'sub_m', userId: 'u1', planKey: 'metered_tokens', status: 'active',
      currentPeriodEnd: new Date(), cancelAtPeriodEnd: false,
      raw: { items: { data: [{ current_period_start: periodStart }] } },
    });
    const listSummaries = vi.fn().mockResolvedValue({ data: [] });
    ctx.stripe.billing.meters.listEventSummaries = listSummaries as never;

    await getMeterUsage(ctx, { userId: 'u1', planKey: 'metered_tokens' });
    expect(listSummaries.mock.calls[0]![1].start_time).toBe(Math.floor(periodStart / 60) * 60);
  });

  it('没有订阅副本时回退最近 30 天', async () => {
    const { ctx } = setup();
    await ctx.storage.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_1' });
    const listSummaries = vi.fn().mockResolvedValue({ data: [] });
    ctx.stripe.billing.meters.listEventSummaries = listSummaries as never;
    await getMeterUsage(ctx, { userId: 'u1', planKey: 'metered_tokens' });
    const start = listSummaries.mock.calls[0]![1].start_time as number;
    expect(Math.abs(nowSec() - 30 * 24 * 3600 - start)).toBeLessThan(120);
  });
});
