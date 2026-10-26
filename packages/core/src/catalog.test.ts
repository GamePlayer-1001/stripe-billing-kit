import { describe, expect, it, vi } from 'vitest';
import { createBillingContext } from './config.js';
import type { PlanDef } from './config.js';
import { getCatalog, invalidateCatalogCache, resolvePrice, resolvePriceId } from './catalog.js';
import { BillingError } from './errors.js';
import { testConfig } from './testing.js';

const product = {
  name: 'Pro',
  description: 'Pro plan',
  marketing_features: [{ name: 'Feature A' }, { name: 'Feature B' }],
  images: [],
  deleted: undefined,
};

function stubPrices(ctx: ReturnType<typeof createBillingContext>) {
  const list = vi.fn().mockResolvedValue({
    data: [
      {
        id: 'price_pro_m',
        lookup_key: 'pro_monthly',
        active: true,
        currency: 'usd',
        unit_amount: 1900,
        recurring: { interval: 'month', interval_count: 1, trial_period_days: null },
        product,
      },
    ],
  });
  const retrieve = vi.fn().mockResolvedValue({
    id: 'price_life_1',
    lookup_key: null,
    active: true,
    currency: 'usd',
    unit_amount: 39900,
    recurring: null,
    product,
  });
  ctx.stripe.prices.list = list as never;
  ctx.stripe.prices.retrieve = retrieve as never;
  return { list, retrieve };
}

describe('catalog', () => {
  it('lookup_key 与 price_id 两种引用都能组装,且缓存生效', async () => {
    const ctx = createBillingContext(testConfig());
    const { list, retrieve } = stubPrices(ctx);

    const catalog = await getCatalog(ctx);
    expect(catalog.plans).toHaveLength(2);

    const pro = catalog.plans.find((p) => p.key === 'pro_monthly')!;
    expect(pro.price.unitAmount).toBe(1900);
    expect(pro.price.interval).toBe('month');
    expect(pro.product.marketingFeatures).toEqual(['Feature A', 'Feature B']);

    const life = catalog.plans.find((p) => p.key === 'lifetime')!;
    expect(life.price.unitAmount).toBe(39900);
    expect(life.price.interval).toBeNull();

    // 第二次调用命中缓存,不再打 Stripe
    await getCatalog(ctx);
    expect(list).toHaveBeenCalledTimes(1);
    expect(retrieve).toHaveBeenCalledTimes(1);
  });

  it('invalidateCatalogCache 强制回源', async () => {
    const ctx = createBillingContext(testConfig());
    const { list } = stubPrices(ctx);

    await getCatalog(ctx);
    invalidateCatalogCache(ctx);
    await getCatalog(ctx);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('缺失价格的 plan 被跳过而不是让目录挂掉', async () => {
    const ctx = createBillingContext(
      testConfig({
        plans: [
          { key: 'pro_monthly', type: 'subscription', ref: { lookupKey: 'pro_monthly' }, features: ['pro'] },
          { key: 'ghost', type: 'subscription', ref: { lookupKey: 'ghost_key' }, features: ['ghost'] },
        ],
      }),
    );
    stubPrices(ctx);

    const catalog = await getCatalog(ctx);
    expect(catalog.plans.map((p) => p.key)).toEqual(['pro_monthly']);
  });

  it('lookup_key 超过 10 个时按每 10 个一批请求(Stripe 单次上限)', async () => {
    const plans: PlanDef[] = Array.from({ length: 23 }, (_, i) => ({
      key: `p${i}`,
      type: 'subscription' as const,
      ref: { lookupKey: `lk_${i}` },
      features: ['f'],
    }));
    const ctx = createBillingContext(testConfig({ plans }));
    const list = vi.fn().mockImplementation(async (params: { lookup_keys: string[] }) => ({
      data: params.lookup_keys.map((lk) => ({
        id: `price_${lk}`, lookup_key: lk, active: true, currency: 'usd', unit_amount: 100,
        recurring: { interval: 'month', interval_count: 1 }, product,
      })),
    }));
    ctx.stripe.prices.list = list as never;

    const catalog = await getCatalog(ctx);
    expect(list).toHaveBeenCalledTimes(3); // 10 + 10 + 3
    for (const call of list.mock.calls) expect(call[0].lookup_keys.length).toBeLessThanOrEqual(10);
    expect(catalog.plans).toHaveLength(23);
  });

  it('single-flight:缓存过期瞬间的并发请求共用一次回源', async () => {
    const ctx = createBillingContext(testConfig());
    const { list } = stubPrices(ctx);
    const [a, b, c] = await Promise.all([getCatalog(ctx), getCatalog(ctx), getCatalog(ctx)]);
    expect(list).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it('回源失败:有旧缓存则返回旧数据(且短间隔后重试);无缓存则抛 stripe 错误', async () => {
    vi.useFakeTimers();
    try {
      const ctx = createBillingContext(testConfig({ catalogTtlSeconds: 60 }));
      const { list } = stubPrices(ctx);

      await getCatalog(ctx); // 预热缓存
      vi.advanceTimersByTime(61_000); // TTL 过期
      list.mockRejectedValue(new Error('stripe down'));

      const stale = await getCatalog(ctx);
      expect(stale.plans).toHaveLength(2); // 降级返回旧数据
      const calls = list.mock.calls.length;

      // 30 秒内不再回源(而不是又缓存一整个 TTL 或每次都打 Stripe)
      await getCatalog(ctx);
      expect(list.mock.calls.length).toBe(calls);

      // 30 秒后再次尝试回源
      vi.advanceTimersByTime(31_000);
      await getCatalog(ctx);
      expect(list.mock.calls.length).toBe(calls + 1);

      // 无旧缓存 → 抛错
      const fresh = createBillingContext(testConfig());
      fresh.stripe.prices.list = vi.fn().mockRejectedValue(new Error('stripe down')) as never;
      fresh.stripe.prices.retrieve = vi.fn().mockRejectedValue(new Error('stripe down')) as never;
      // retrieve 失败只会让 lifetime 缺价被跳过;list 失败才是整体失败
      await expect(getCatalog(fresh)).rejects.toMatchObject({ code: 'stripe' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('解析不出任何套餐只缓存很短时间(15 秒),不会把空目录缓存一整个 TTL', async () => {
    vi.useFakeTimers();
    try {
      const ctx = createBillingContext(testConfig({ catalogTtlSeconds: 600 }));
      const list = vi.fn().mockResolvedValue({ data: [] });
      ctx.stripe.prices.list = list as never;
      ctx.stripe.prices.retrieve = vi.fn().mockRejectedValue(new Error('nope')) as never;

      expect((await getCatalog(ctx)).plans).toHaveLength(0);
      vi.advanceTimersByTime(16_000);
      await getCatalog(ctx);
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidate 作废进行中的回源:不会把失效前发起的旧结果写回缓存', async () => {
    const ctx = createBillingContext(testConfig());
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const list = vi.fn().mockImplementationOnce(async () => {
      await gate;
      return { data: [] };
    }).mockResolvedValue({
      data: [{
        id: 'price_new', lookup_key: 'pro_monthly', active: true, currency: 'usd', unit_amount: 2900,
        recurring: { interval: 'month', interval_count: 1 }, product,
      }],
    });
    ctx.stripe.prices.list = list as never;
    ctx.stripe.prices.retrieve = vi.fn().mockRejectedValue(new Error('nope')) as never;

    const inflight = getCatalog(ctx); // 旧价格回源进行中
    invalidateCatalogCache(ctx); // 期间价格变更
    release();
    await inflight;

    const next = await getCatalog(ctx); // 旧结果不在缓存里 → 重新回源拿到新价
    expect(next.plans.find((p) => p.key === 'pro_monthly')?.price.unitAmount).toBe(2900);
  });

  it('试用套餐的目录价格取自转正套餐,并带 trialDays', async () => {
    const plans: PlanDef[] = [
      { key: 'pro_monthly', type: 'subscription', ref: { lookupKey: 'pro_monthly' }, features: ['pro'] },
      { key: 'first_7d', type: 'first_trial', trialDays: 7, trialConvertsTo: 'pro_monthly', features: ['pro'] },
    ];
    const ctx = createBillingContext(testConfig({ plans }));
    stubPrices(ctx);
    const catalog = await getCatalog(ctx);
    const trial = catalog.plans.find((p) => p.key === 'first_7d')!;
    expect(trial.price.unitAmount).toBe(1900); // 转正后实际扣款的价格
    expect(trial.trialDays).toBe(7);
    expect(trial.price.trialPeriodDays).toBe(7);
  });

  it('credit_variable 进入目录:价格为空、带币种与金额范围、取 Product 展示信息', async () => {
    const plans: PlanDef[] = [
      { key: 'pro_monthly', type: 'subscription', ref: { lookupKey: 'pro_monthly' }, features: ['pro'] },
      {
        key: 'topup', type: 'credit_variable', variableProductId: 'prod_topup', variableCurrency: 'cny',
        variableMinAmount: 1000, variableMaxAmount: 200000, features: [],
      },
    ];
    const ctx = createBillingContext(testConfig({ plans }));
    stubPrices(ctx);
    ctx.stripe.products.retrieve = vi.fn().mockResolvedValue({
      id: 'prod_topup', active: true, name: '充值', description: null, marketing_features: [], images: [],
    }) as never;

    const catalog = await getCatalog(ctx);
    const topup = catalog.plans.find((p) => p.key === 'topup')!;
    expect(topup.product.name).toBe('充值');
    expect(topup.price.unitAmount).toBeNull();
    expect(topup.price.currency).toBe('cny');
    expect(topup.variable).toEqual({ currency: 'cny', min: 1000, max: 200000 });
  });
});

describe('resolvePrice / resolvePriceId', () => {
  it('resolvePriceId:priceId 直返不打 Stripe,lookupKey 经 Stripe,未知 planKey 抛错', async () => {
    const ctx = createBillingContext(testConfig());
    const { retrieve } = stubPrices(ctx);

    expect(await resolvePriceId(ctx, 'lifetime')).toBe('price_life_1');
    expect(retrieve).not.toHaveBeenCalled();
    expect(await resolvePriceId(ctx, 'pro_monthly')).toBe('price_pro_m');
    await expect(resolvePriceId(ctx, 'nope')).rejects.toThrow(/未知 planKey/);
  });

  it('lookup_key 无有效价格 → invalid_plan(400),而不是被包成 stripe(502)', async () => {
    const ctx = createBillingContext(testConfig());
    ctx.stripe.prices.list = vi.fn().mockResolvedValue({ data: [] }) as never;
    const err = await resolvePrice(ctx, 'pro_monthly').catch((e) => e);
    expect(err).toBeInstanceOf(BillingError);
    expect(err.code).toBe('invalid_plan');
    expect(err.status).toBe(400);

    // 只查 active 的价格
    expect((ctx.stripe.prices.list as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ active: true });
  });

  it('Stripe 调用本身失败 → stripe 错误;credit_variable 没有固定价格', async () => {
    const ctx = createBillingContext(
      testConfig({
        plans: [
          { key: 'pro_monthly', type: 'subscription', ref: { lookupKey: 'pro_monthly' }, features: ['pro'] },
          { key: 'topup', type: 'credit_variable', variableProductId: 'prod_1', features: [] },
        ],
      }),
    );
    ctx.stripe.prices.list = vi.fn().mockRejectedValue(new Error('boom')) as never;
    await expect(resolvePrice(ctx, 'pro_monthly')).rejects.toMatchObject({ code: 'stripe' });
    await expect(resolvePrice(ctx, 'topup')).rejects.toMatchObject({ code: 'invalid_plan' });
  });
});
