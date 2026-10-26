import { describe, expect, it } from 'vitest';
import * as api from './index.js';
import { BillingError } from './errors.js';
import { testConfig } from './testing.js';

/**
 * 公开 API 统一接受 BillingConfig(README / docs 的写法)。以前 reportUsage / getCreditBalance 等
 * 直接导出的是吃 BillingContext 的内部函数:按文档调用会 TypeError。
 */
describe('公开 API 接受 BillingConfig(与文档一致)', () => {
  const config = testConfig({
    plans: [
      { key: 'pro_monthly', type: 'subscription', ref: { priceId: 'price_pm' }, features: ['pro'] },
      { key: 'credits_100', type: 'credit_package', ref: { priceId: 'price_c' }, creditAmount: 100 },
      { key: 'day_pass', type: 'daily', ref: { priceId: 'price_d' }, features: ['pro'] },
    ],
  });

  it('额度 / 订阅 / 通行证 / 试用查询', async () => {
    expect(await api.getCreditBalance(config, 'u1')).toBe(0);
    await expect(api.consumeUserCredit(config, 'u1', 1)).rejects.toMatchObject({ code: 'insufficient_credits' });
    expect(await api.isDailyPassActive(config, 'u1', 'day_pass')).toBe(false);
    expect(await api.hasSubscribedPlan(config, 'u1', 'pro_monthly')).toBe(false);
    expect(await api.hasUsedFirstTrial(config, 'u1', 'pro_monthly')).toBe(false);
    expect(api.subscriptionGrantsAccess(config, { status: 'active', currentPeriodEnd: null })).toBe(true);
    expect(api.subscriptionGrantsAccess(config, { status: 'canceled', currentPeriodEnd: null })).toBe(false);
  });

  it('按量计费:参数校验走到业务逻辑(BillingError),而不是 TypeError', async () => {
    const usage = api.reportUsage(config, { userId: 'u1', planKey: 'nope', value: 1 });
    await expect(usage).rejects.toBeInstanceOf(BillingError);
    await expect(api.getMeterUsage(config, { userId: 'u1', planKey: 'nope' })).rejects.toMatchObject({ code: 'invalid_plan' });
  });
});
