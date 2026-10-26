import { describe, expect, it, vi } from 'vitest';
import { createBillingContext } from './config.js';
import {
  getEntitlements,
  hasAccess,
  getCreditBalance,
  consumeUserCredit,
  isDailyPassActive,
  hasSubscribedPlan,
  hasUsedFirstTrial,
} from './entitlements.js';
import { BillingError } from './errors.js';
import { testConfig } from './testing.js';
import type { PlanDef } from './config.js';
import type { PurchaseRow, SubscriptionRow } from './storage/types.js';

const HOUR = 3600 * 1000;

const sub = (userId: string, planKey: string, status: string, endsInMs: number | null, raw: unknown = {}): SubscriptionRow => ({
  stripeSubscriptionId: `sub_${userId}_${planKey}_${status}`,
  userId,
  planKey,
  status,
  currentPeriodEnd: endsInMs === null ? null : new Date(Date.now() + endsInMs),
  cancelAtPeriodEnd: false,
  raw,
});

describe('entitlements', () => {
  it('活跃订阅授予 features;canceled 不授予', async () => {
    const config = testConfig();
    const ctx = createBillingContext(config);

    await ctx.storage.upsertSubscription(sub('u1', 'pro_monthly', 'active', 30 * 24 * HOUR));
    await ctx.storage.upsertSubscription(sub('u2', 'pro_monthly', 'canceled', 30 * 24 * HOUR));

    expect(await hasAccess(ctx, 'u1', 'pro')).toBe(true);
    expect(await hasAccess(ctx, 'u2', 'pro')).toBe(false);

    const status = await getEntitlements(ctx, 'u1');
    expect(status.entitlements).toHaveLength(1);
    expect(status.hasAccess).toEqual({ pro: true, lifetime: false });
  });

  it('未配置 features 的套餐:订阅 / 额度包照常工作,只是不产生功能开关', async () => {
    const config = testConfig({
      plans: [
        { key: 'plain_sub', type: 'subscription', ref: { priceId: 'price_a' } },
        { key: 'plain_credits', type: 'credit_package', ref: { priceId: 'price_b' }, creditAmount: 10 },
      ],
    });
    const ctx = createBillingContext(config);
    await ctx.storage.upsertSubscription(sub('u1', 'plain_sub', 'active', 30 * 24 * HOUR));

    const status = await getEntitlements(ctx, 'u1');
    expect(status.entitlements).toMatchObject([{ planKey: 'plain_sub', features: [], source: 'subscription' }]);
    expect(status.hasAccess).toEqual({});
    expect(await hasAccess(ctx, 'u1', 'anything')).toBe(false);
  });

  it('买断记录授予永久权益', async () => {
    const ctx = createBillingContext(testConfig());
    await ctx.storage.insertPurchase({
      stripeSessionId: 'cs_1',
      userId: 'u3',
      planKey: 'lifetime',
      amountTotal: 39900,
      currency: 'usd',
    });

    const status = await getEntitlements(ctx, 'u3');
    expect(status.hasAccess).toEqual({ pro: true, lifetime: true });
    expect(status.entitlements[0]?.currentPeriodEnd).toBeNull();
    expect(status.entitlements[0]?.source).toBe('purchase');
  });

  it('已退款 / 争议中的买断不授予权益', async () => {
    const ctx = createBillingContext(testConfig());
    for (const [id, status] of [['cs_r', 'refunded'], ['cs_d', 'disputed']] as const) {
      await ctx.storage.insertPurchase({
        stripeSessionId: id, userId: `u_${id}`, planKey: 'lifetime', amountTotal: 1, currency: 'usd', status,
      });
      expect((await getEntitlements(ctx, `u_${id}`)).hasAccess.lifetime).toBe(false);
    }
  });

  it('过期超过宽限期的 active 订阅行不授予权益(webhook 迟到保护);宽限期可配置', async () => {
    const ctx = createBillingContext(testConfig());
    await ctx.storage.upsertSubscription(sub('u4', 'pro_monthly', 'active', -3 * 24 * HOUR));
    expect(await hasAccess(ctx, 'u4', 'pro')).toBe(false);

    // 过期 3 小时:默认宽限 24h 内仍有效;宽限设 1h 则无效
    await ctx.storage.upsertSubscription(sub('u4b', 'pro_monthly', 'trialing', -3 * HOUR));
    expect(await hasAccess(ctx, 'u4b', 'pro')).toBe(true);
    const strict = createBillingContext(testConfig({ entitlementGraceHours: 1 }));
    await strict.storage.upsertSubscription(sub('u4c', 'pro_monthly', 'active', -3 * HOUR));
    expect(await hasAccess(strict, 'u4c', 'pro')).toBe(false);
  });

  it('past_due 在扣款重试期内保留访问,不受 period_end 24h 截止影响;可关闭', async () => {
    const ctx = createBillingContext(testConfig());
    await ctx.storage.upsertSubscription(sub('u5', 'pro_monthly', 'past_due', 5 * 24 * HOUR));
    expect(await hasAccess(ctx, 'u5', 'pro')).toBe(true);

    // 重试期持续数周,period_end 早已过去 10 天,状态仍是 past_due → 仍保留(状态才是权威)
    await ctx.storage.upsertSubscription(sub('u5b', 'pro_monthly', 'past_due', -10 * 24 * HOUR));
    expect(await hasAccess(ctx, 'u5b', 'pro')).toBe(true);

    const strict = createBillingContext(testConfig({ pastDueKeepsAccess: false }));
    await strict.storage.upsertSubscription(sub('u5c', 'pro_monthly', 'past_due', 5 * 24 * HOUR));
    expect(await hasAccess(strict, 'u5c', 'pro')).toBe(false);
  });

  it('unpaid / incomplete / paused 状态不授予', async () => {
    const ctx = createBillingContext(testConfig());
    for (const status of ['unpaid', 'incomplete', 'incomplete_expired', 'paused']) {
      await ctx.storage.upsertSubscription(sub(`u_${status}`, 'pro_monthly', status, 5 * 24 * HOUR));
      expect(await hasAccess(ctx, `u_${status}`, 'pro')).toBe(false);
    }
  });

  it('未知 planKey 的行被忽略', async () => {
    const ctx = createBillingContext(testConfig());
    await ctx.storage.upsertSubscription(sub('u6', 'unknown', 'active', null));
    expect(await hasAccess(ctx, 'u6', 'pro')).toBe(false);
  });
});

const EXT_PLANS: PlanDef[] = [
  { key: 'pro_monthly', type: 'subscription', ref: { priceId: 'price_sub' }, features: ['pro'] },
  { key: 'credits_100', type: 'credit_package', ref: { priceId: 'price_credit' }, features: ['credits'], creditAmount: 100 },
  { key: 'topup', type: 'credit_variable', variableProductId: 'prod_v', features: ['never_granted'] },
  { key: 'day_pass', type: 'daily', ref: { priceId: 'price_day' }, features: ['pro'] },
  { key: 'first_taste', type: 'first_trial', trialDays: 14, trialConvertsTo: 'pro_monthly', features: ['pro'] },
  { key: 'trial_free', type: 'trial_no_convert', ref: { priceId: 'price_t' }, trialDays: 3, features: ['pro'] },
  { key: 'trial_repeat', type: 'trial_then_subscribe', ref: { priceId: 'price_tr' }, trialDays: 3, features: ['pro'], allowRepeatTrial: true },
];

function extCtx() {
  return createBillingContext(testConfig({ plans: EXT_PLANS }));
}

const credit = (id: string, userId: string, total: number, used = 0, extra: Partial<PurchaseRow> = {}): PurchaseRow => ({
  stripeSessionId: id,
  userId,
  planKey: 'credits_100',
  amountTotal: 990,
  currency: 'usd',
  creditsTotal: total,
  creditsUsed: used,
  ...extra,
});

describe('额度包(credit_package)', () => {
  it('余额 = Σ(creditsTotal − creditsUsed);仅统计已付款的额度包', async () => {
    const ctx = extCtx();
    await ctx.storage.insertPurchase(credit('cs_c1', 'u1', 100, 30));
    await ctx.storage.insertPurchase(credit('cs_c2', 'u1', 100));
    await ctx.storage.insertPurchase(credit('cs_c3', 'u1', 100, 0, { status: 'refunded' })); // 退款的不计
    await ctx.storage.insertPurchase({ stripeSessionId: 'cs_d1', userId: 'u1', planKey: 'day_pass', amountTotal: 500, currency: 'usd', metadata: { dailyDays: '1' } }); // 日通行证不计

    expect(await getCreditBalance(ctx, 'u1')).toBe(170);
    expect(await getCreditBalance(ctx, 'u_none')).toBe(0);
  });

  it('consumeUserCredit 先买先扣、跨多笔购买、持久化;余额不足抛 insufficient_credits 且不部分扣减', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const ctx = extCtx();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      await ctx.storage.insertPurchase(credit('cs_c4', 'u3', 100, 90)); // 剩 10(更早)
      vi.setSystemTime(new Date('2026-01-02T00:00:00Z'));
      await ctx.storage.insertPurchase(credit('cs_c5', 'u3', 100)); // 剩 100

      // 110 = 10 + 100;先扣更早的那笔
      expect(await consumeUserCredit(ctx, 'u3', 30)).toBe(80);
      const { purchases } = await ctx.storage.getEntitlementRows('u3');
      expect(purchases.find((p) => p.stripeSessionId === 'cs_c4')?.creditsUsed).toBe(100);
      expect(purchases.find((p) => p.stripeSessionId === 'cs_c5')?.creditsUsed).toBe(20);
      expect(await getCreditBalance(ctx, 'u3')).toBe(80);

      const err = await consumeUserCredit(ctx, 'u3', 81).catch((e) => e);
      expect(err).toBeInstanceOf(BillingError);
      expect(err.code).toBe('insufficient_credits');
      expect(err.status).toBe(402);
      expect(await getCreditBalance(ctx, 'u3')).toBe(80); // 失败不扣减

      for (const bad of [0, -1, 1.5, Number.NaN]) {
        await expect(consumeUserCredit(ctx, 'u3', bad)).rejects.toMatchObject({ code: 'invalid_request' });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('并发扣减不会超扣', async () => {
    const ctx = extCtx();
    await ctx.storage.insertPurchase(credit('cs_c6', 'u4', 100));
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => consumeUserCredit(ctx, 'u4', 30)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3); // 100 / 30 = 3 次成功
    expect(await getCreditBalance(ctx, 'u4')).toBe(10);
  });

  it('storage 实现了原子接口时走 storage(参数原样透传)', async () => {
    const config = testConfig({ plans: EXT_PLANS });
    config.storage.getCreditBalance = vi.fn().mockResolvedValue(42);
    config.storage.consumeCredit = vi.fn().mockResolvedValue(40);
    const ctx = createBillingContext(config);

    expect(await getCreditBalance(ctx, 'u4')).toBe(42);
    expect(await consumeUserCredit(ctx, 'u4', 2)).toBe(40);
    expect(config.storage.consumeCredit).toHaveBeenCalledWith('u4', 2);
  });

  it('自定义存储没实现 consumeCredit:报 config 错误,而不是降级成非原子扣减', async () => {
    const config = testConfig({ plans: EXT_PLANS });
    delete (config.storage as { consumeCredit?: unknown }).consumeCredit;
    const ctx = createBillingContext(config);
    await expect(consumeUserCredit(ctx, 'u5', 1)).rejects.toMatchObject({ code: 'config' });
  });

  it('没实现 getCreditBalance 的自定义存储:按购买记录的额度账本汇总', async () => {
    const config = testConfig({ plans: EXT_PLANS });
    delete (config.storage as { getCreditBalance?: unknown }).getCreditBalance;
    const ctx = createBillingContext(config);
    await ctx.storage.insertPurchase(credit('cs_x1', 'u6', 100, 25));
    await ctx.storage.insertPurchase(credit('cs_x2', 'u6', 50, 0, { status: 'disputed' }));
    expect(await getCreditBalance(ctx, 'u6')).toBe(75);
  });

  it('额度包仅在还有剩余额度时授予 features,并给出 creditsRemaining;credit_variable 不授予', async () => {
    const ctx = extCtx();
    await ctx.storage.insertPurchase(credit('cs_e1', 'u7', 100, 40));
    await ctx.storage.insertPurchase({
      stripeSessionId: 'cs_v1', userId: 'u7', planKey: 'topup', amountTotal: 5000, currency: 'usd', metadata: { amountCents: '5000' },
    });
    const status = await getEntitlements(ctx, 'u7');
    expect(status.hasAccess.credits).toBe(true);
    expect(status.hasAccess.never_granted).toBe(false);
    expect(status.entitlements.find((e) => e.planKey === 'credits_100')?.creditsRemaining).toBe(60);

    await consumeUserCredit(ctx, 'u7', 60);
    expect((await getEntitlements(ctx, 'u7')).hasAccess.credits).toBe(false); // 用完即失去权益
  });
});

describe('日付通行证(daily)', () => {
  const daily = (id: string, userId: string, agoMs: number, days?: string, extra: Partial<PurchaseRow> = {}): PurchaseRow => ({
    stripeSessionId: id, userId, planKey: 'day_pass', amountTotal: 500, currency: 'usd',
    createdAt: new Date(Date.now() - agoMs),
    ...(days ? { metadata: { dailyDays: days } } : {}),
    ...extra,
  });

  it('有效期内 true;过期 false;非 daily planKey 直接 false', async () => {
    const ctx = extCtx();
    await ctx.storage.insertPurchase(daily('cs_d2', 'u5', 2 * HOUR, '1'));
    expect(await isDailyPassActive(ctx, 'u5', 'day_pass')).toBe(true);
    expect(await isDailyPassActive(ctx, 'u5', 'pro_monthly')).toBe(false);

    const ctx2 = extCtx();
    await ctx2.storage.insertPurchase(daily('cs_d3', 'u6', 26 * HOUR, '1'));
    expect(await isDailyPassActive(ctx2, 'u6', 'day_pass')).toBe(false);
  });

  it('多日通行证按 dailyDays 计算有效期(缺 dailyDays 回退 quantity,再回退 1 天)', async () => {
    const ctx = extCtx();
    await ctx.storage.insertPurchase(daily('cs_d4', 'u7', 2 * 24 * HOUR, '3'));
    expect(await isDailyPassActive(ctx, 'u7', 'day_pass')).toBe(true);

    await ctx.storage.insertPurchase(daily('cs_d5', 'u8', 30 * HOUR, undefined, { quantity: 2 }));
    expect(await isDailyPassActive(ctx, 'u8', 'day_pass')).toBe(true);
    await ctx.storage.insertPurchase(daily('cs_d6', 'u9', 30 * HOUR));
    expect(await isDailyPassActive(ctx, 'u9', 'day_pass')).toBe(false);
  });

  it('存储层丢了入账时间(旧适配器)→ 无法判定有效期,不授予', async () => {
    const ctx = extCtx();
    ctx.storage.getEntitlementRows = vi.fn().mockResolvedValue({
      subs: [],
      purchases: [{ stripeSessionId: 'cs_x', userId: 'u10', planKey: 'day_pass', amountTotal: 1, currency: 'usd', metadata: { dailyDays: '1' } }],
    });
    expect(await isDailyPassActive(ctx, 'u10', 'day_pass')).toBe(false);
    expect((await getEntitlements(ctx, 'u10')).hasAccess.pro).toBe(false);
  });

  it('通过 hasAccess 统一鉴权:有效期内有权益(currentPeriodEnd=到期时间),过期 / 退款后失效', async () => {
    const ctx = extCtx();
    await ctx.storage.insertPurchase(daily('cs_d7', 'u11', 1 * HOUR, '1'));
    await ctx.storage.insertPurchase(daily('cs_d8', 'u12', 2 * HOUR, '1', { status: 'refunded' }));
    await ctx.storage.insertPurchase(daily('cs_d9', 'u13', 25 * HOUR, '1'));

    const live = await getEntitlements(ctx, 'u11');
    expect(live.hasAccess.pro).toBe(true);
    const end = new Date(live.entitlements[0]!.currentPeriodEnd!).getTime();
    expect(end).toBeGreaterThan(Date.now() + 22 * HOUR);
    expect(end).toBeLessThan(Date.now() + 24 * HOUR);

    expect((await getEntitlements(ctx, 'u12')).hasAccess.pro).toBe(false);
    expect((await getEntitlements(ctx, 'u13')).hasAccess.pro).toBe(false);
    expect(await isDailyPassActive(ctx, 'u12', 'day_pass')).toBe(false);
  });
});

describe('试用套餐', () => {
  it('hasSubscribedPlan:当前套餐 / metadata 声明的购买套餐 / 试用标记都算「订阅过」', async () => {
    const ctx = extCtx();
    await ctx.storage.upsertSubscription(sub('u9', 'first_taste', 'canceled', null));
    // 试用转正后 planKey 已变成 pro_monthly,但 metadata 仍记着当初的试用套餐
    await ctx.storage.upsertSubscription(
      sub('u9b', 'pro_monthly', 'active', 5 * 24 * HOUR, { metadata: { planKey: 'first_taste', trialPlanKey: 'first_taste' } }),
    );

    expect(await hasSubscribedPlan(ctx, 'u9', 'first_taste')).toBe(true);
    expect(await hasSubscribedPlan(ctx, 'u9', 'pro_monthly')).toBe(false);
    expect(await hasSubscribedPlan(ctx, 'u9b', 'first_taste')).toBe(true);
    expect(await hasSubscribedPlan(ctx, 'u9b', 'pro_monthly')).toBe(true);
    expect(await hasSubscribedPlan(ctx, 'u_other', 'first_taste')).toBe(false);
  });

  it('hasUsedFirstTrial 识别 sync 落库的完整 subscription(标记在 raw.metadata),转正后依然识别', async () => {
    const ctx = extCtx();
    await ctx.storage.upsertSubscription(
      sub('u10', 'first_taste', 'trialing', 14 * 24 * HOUR, { id: 'sub_ft2', metadata: { isFirstTrial: 'true', planKey: 'first_taste' } }),
    );
    expect(await hasUsedFirstTrial(ctx, 'u10', 'first_taste')).toBe(true);

    await ctx.storage.upsertSubscription(
      sub('u10b', 'pro_monthly', 'active', 5 * 24 * HOUR, { metadata: { trialPlanKey: 'first_taste', isFirstTrial: 'true' } }),
    );
    expect(await hasUsedFirstTrial(ctx, 'u10b', 'first_taste')).toBe(true);

    // 普通订阅无标记 → false
    await ctx.storage.upsertSubscription(sub('u11', 'first_taste', 'active', null, { metadata: {} }));
    expect(await hasUsedFirstTrial(ctx, 'u11', 'first_taste')).toBe(false);
  });

  it('unavailablePlans:用过的试用套餐(allowRepeatTrial 的除外)', async () => {
    const ctx = extCtx();
    await ctx.storage.upsertSubscription(sub('u20', 'pro_monthly', 'active', 5 * 24 * HOUR, { metadata: { trialPlanKey: 'first_taste' } }));
    await ctx.storage.upsertSubscription(sub('u20', 'trial_free', 'canceled', null, { metadata: { trialPlanKey: 'trial_free' } }));
    await ctx.storage.upsertSubscription(sub('u20', 'trial_repeat', 'canceled', null, { metadata: { trialPlanKey: 'trial_repeat' } }));

    const status = await getEntitlements(ctx, 'u20');
    expect(status.unavailablePlans.sort()).toEqual(['first_taste', 'trial_free']);
    expect((await getEntitlements(ctx, 'someone_else')).unavailablePlans).toEqual([]);
  });
});
