import { describe, expect, it } from 'vitest';
import type { PlanDef } from './config.js';
import { planMatchesPrice, pricePlanOf, resolvePlanKey } from './plans.js';

const PLANS: PlanDef[] = [
  { key: 'trial_auto', type: 'trial_then_subscribe', trialDays: 7, ref: { lookupKey: 'pro_monthly' }, features: ['pro_trial'] }, // 与 pro_monthly 共享价格
  { key: 'pro_monthly', type: 'subscription', ref: { lookupKey: 'pro_monthly' }, features: ['pro'] },
  { key: 'pro_yearly', type: 'subscription', ref: { priceId: 'price_year' }, features: ['pro'] },
  { key: 'first_7d', type: 'first_trial', trialDays: 7, trialConvertsTo: 'pro_yearly', features: ['pro_trial'] },
  { key: 'free_taste', type: 'trial_no_convert', trialDays: 3, ref: { lookupKey: 'taste' }, features: ['pro_trial'] },
];
const ctx = { plansByKey: new Map(PLANS.map((p) => [p.key, p])) };

const price = (id: string, lookup_key: string | null = null) => ({ id, lookup_key });

describe('planMatchesPrice / pricePlanOf', () => {
  it('lookup_key 与 price id 两种引用;无 ref 不匹配', () => {
    expect(planMatchesPrice(PLANS[1]!, price('price_x', 'pro_monthly'))).toBe(true);
    expect(planMatchesPrice(PLANS[1]!, price('price_x', 'other'))).toBe(false);
    expect(planMatchesPrice(PLANS[2]!, price('price_year'))).toBe(true);
    expect(planMatchesPrice(PLANS[3]!, price('price_year'))).toBe(false); // first_7d 没有自己的 ref
  });

  it('带 trialConvertsTo 的套餐,计费价格归属转正套餐;其余归属自身', () => {
    expect(pricePlanOf(ctx, PLANS[3]!).key).toBe('pro_yearly');
    expect(pricePlanOf(ctx, PLANS[1]!).key).toBe('pro_monthly');
  });
});

describe('resolvePlanKey: 订阅 → planKey 的唯一口径', () => {
  it('普通订阅:metadata 声明的套餐与实际价格一致 → 采用', () => {
    expect(
      resolvePlanKey(ctx, { items: [{ price: price('p', 'pro_monthly') }], metadata: { planKey: 'pro_monthly' }, status: 'active' }),
    ).toBe('pro_monthly');
  });

  it('Portal 换套餐:metadata 过期(价格已不是声明的套餐)→ 忽略 metadata,按实际价格', () => {
    expect(
      resolvePlanKey(ctx, { items: [{ price: price('price_year') }], metadata: { planKey: 'pro_monthly' }, status: 'active' }),
    ).toBe('pro_yearly');
  });

  it('与试用套餐共享价格:无 metadata 时以正式套餐为准(非试用类优先)', () => {
    expect(resolvePlanKey(ctx, { items: [{ price: price('p', 'pro_monthly') }], metadata: {}, status: 'active' })).toBe('pro_monthly');
  });

  it('trial_then_subscribe(无 trialConvertsTo):声明了试用套餐且价格匹配 → 返回试用套餐自身', () => {
    expect(
      resolvePlanKey(ctx, { items: [{ price: price('p', 'pro_monthly') }], metadata: { planKey: 'trial_auto', trialPlanKey: 'trial_auto' }, status: 'trialing' }),
    ).toBe('trial_auto');
    expect(
      resolvePlanKey(ctx, { items: [{ price: price('p', 'pro_monthly') }], metadata: { planKey: 'trial_auto', trialPlanKey: 'trial_auto' }, status: 'active' }),
    ).toBe('trial_auto');
  });

  it('first_trial(trialConvertsTo):试用期返回试用套餐(用其 features),转正后自动切换为转正套餐', () => {
    const meta = { planKey: 'first_7d', trialPlanKey: 'first_7d', isFirstTrial: 'true' };
    const items = [{ price: price('price_year') }];
    expect(resolvePlanKey(ctx, { items, metadata: meta, status: 'trialing' })).toBe('first_7d');
    expect(resolvePlanKey(ctx, { items, metadata: meta, status: 'active' })).toBe('pro_yearly');
    expect(resolvePlanKey(ctx, { items, metadata: meta, status: 'canceled' })).toBe('pro_yearly');
  });

  it('first_trial 但用户在试用期内通过 Portal 换了别的价格 → 不再认为是该试用,按实际价格', () => {
    expect(
      resolvePlanKey(ctx, { items: [{ price: price('p', 'pro_monthly') }], metadata: { planKey: 'first_7d', trialPlanKey: 'first_7d' }, status: 'trialing' }),
    ).toBe('pro_monthly');
  });

  it('多个 item(按量 + 基础费):命中任意一个即可;items 里 price 为字符串 id 也能处理', () => {
    expect(
      resolvePlanKey(ctx, { items: [{ price: price('unrelated') }, { price: price('price_year') }], metadata: null, status: 'active' }),
    ).toBe('pro_yearly');
    expect(resolvePlanKey(ctx, { items: [{ price: 'price_year' }], status: 'active' })).toBe('pro_yearly');
  });

  it('旧数据兼容:旧版 first_trial 以自己的 $0 试用价订阅(套餐保留自己的 ref)→ 按价格仍可解析', () => {
    const legacy: PlanDef[] = [
      ...PLANS,
      { key: 'legacy_trial', type: 'first_trial', trialDays: 7, ref: { priceId: 'price_old_trial' }, trialConvertsTo: 'pro_yearly', features: ['pro_trial'] },
    ];
    const legacyCtx = { plansByKey: new Map(legacy.map((p) => [p.key, p])) };
    expect(
      resolvePlanKey(legacyCtx, { items: [{ price: price('price_old_trial') }], metadata: { planKey: 'legacy_trial' }, status: 'active' }),
    ).toBe('legacy_trial');
  });

  it('无法解析 → null;metadata 声明了不存在的套餐 → 忽略', () => {
    expect(resolvePlanKey(ctx, { items: [{ price: price('mystery') }], metadata: { planKey: 'ghost' }, status: 'active' })).toBeNull();
    expect(resolvePlanKey(ctx, { items: [], metadata: {}, status: 'active' })).toBeNull();
  });
});

describe('resolvePlanKey: 改价(Price 轮换)不能让存量订阅丢权益', () => {
  it('订阅挂的价格已不属于任何套餐(新建 Price / lookup_key 被转移 / ref.priceId 改了)→ 回退到 metadata 声明的套餐', () => {
    expect(
      resolvePlanKey(ctx, { items: [{ price: price('price_new_after_rotation', null) }], metadata: { planKey: 'pro_monthly' }, status: 'active' }),
    ).toBe('pro_monthly');
  });

  it('试用套餐同样:试用中保持试用套餐,转正后取转正套餐', () => {
    const meta = { trialPlanKey: 'first_7d', planKey: 'first_7d' };
    const items = [{ price: price('price_rotated') }];
    expect(resolvePlanKey(ctx, { items, metadata: meta, status: 'trialing' })).toBe('first_7d');
    expect(resolvePlanKey(ctx, { items, metadata: meta, status: 'active' })).toBe('pro_yearly');
  });

  it('价格不认识、metadata 也没有(或指向不存在的套餐)→ 仍然无法判定,返回 null', () => {
    expect(resolvePlanKey(ctx, { items: [{ price: price('price_unknown') }], metadata: {}, status: 'active' })).toBeNull();
    expect(resolvePlanKey(ctx, { items: [{ price: price('price_unknown') }], metadata: { planKey: 'deleted_plan' }, status: 'active' })).toBeNull();
  });

  it('价格属于另一个已配置套餐(Portal 换套餐)时仍以实际价格为准,不被过期 metadata 覆盖', () => {
    expect(
      resolvePlanKey(ctx, { items: [{ price: price('price_year') }], metadata: { planKey: 'pro_monthly' }, status: 'active' }),
    ).toBe('pro_yearly');
  });
});
