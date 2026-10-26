import { describe, expect, it } from 'vitest';
import { createBillingContext } from './config.js';
import type { PlanDef } from './config.js';
import { BillingError } from './errors.js';
import { testConfig } from './testing.js';

describe('BillingConfig 校验', () => {
  it('合法配置通过并可重复取得同一 context', () => {
    const config = testConfig();
    const a = createBillingContext(config);
    const b = createBillingContext(config);
    expect(a).toBe(b);
    expect(a.plansByKey.size).toBe(2);
    expect(a.livemode).toBe(false);
  });

  it('拒绝非法 secret key 前缀', () => {
    const config = testConfig({ stripe: { secretKey: 'bad', webhookSecret: 'whsec_1', publishableKey: 'pk_test_1' } });
    expect(() => createBillingContext(config)).toThrow(BillingError);
    expect(() => createBillingContext(config)).toThrow(/sk_/);
  });

  it('拒绝 test/live 密钥混用', () => {
    const config = testConfig({
      stripe: { secretKey: 'sk_live_1', webhookSecret: 'whsec_1', publishableKey: 'pk_test_1' },
    });
    expect(() => createBillingContext(config)).toThrow(/环境不一致/);
  });

  it('拒绝重复 planKey', () => {
    const config = testConfig({
      plans: [
        { key: 'a', type: 'subscription', ref: { lookupKey: 'a' }, features: ['x'] },
        { key: 'a', type: 'one_time', ref: { priceId: 'price_1' }, features: ['x'] },
      ],
    });
    expect(() => createBillingContext(config)).toThrow(/重复/);
  });

  it('features 可省略 / 为空(只按额度计数的套餐);给了就必须是字符串数组', () => {
    expect(() =>
      createBillingContext(
        testConfig({
          plans: [
            { key: 'a', type: 'subscription', ref: { lookupKey: 'a' } },
            { key: 'b', type: 'one_time', ref: { priceId: 'price_1' }, features: [] },
          ],
        }),
      ),
    ).not.toThrow();
    expect(() =>
      createBillingContext(
        testConfig({ plans: [{ key: 'a', type: 'subscription', ref: { lookupKey: 'a' }, features: 'pro' as never }] }),
      ),
    ).toThrow(/features/);
  });

  it('urls.portalReturn 可省略(不用 Customer Portal 时)', () => {
    const base = testConfig();
    const urls = { checkoutSuccess: base.urls.checkoutSuccess, checkoutCancel: base.urls.checkoutCancel };
    expect(() => createBillingContext(testConfig({ urls }))).not.toThrow();
  });

  it('拒绝缺少 ref 的 plan', () => {
    const config = testConfig({
      plans: [{ key: 'a', type: 'subscription', ref: {} as never, features: ['x'] }],
    });
    expect(() => createBillingContext(config)).toThrow(/lookupKey 或 ref.priceId/);
  });
});

describe('Restricted Key(rk_)与 publishableKey 可选', () => {
  it('接受 rk_test_ / rk_live_ 作为 secretKey', () => {
    const test = createBillingContext(
      testConfig({ stripe: { secretKey: 'rk_test_abc123', webhookSecret: 'whsec_1', publishableKey: 'pk_test_1' } }),
    );
    expect(test.livemode).toBe(false);

    const live = createBillingContext(
      testConfig({ stripe: { secretKey: 'rk_live_abc123', webhookSecret: 'whsec_1', publishableKey: 'pk_live_1' } }),
    );
    expect(live.livemode).toBe(true);
  });

  it('publishableKey 可省略(纯后端 / Electron 主进程)', () => {
    expect(() =>
      createBillingContext(testConfig({ stripe: { secretKey: 'rk_test_abc123', webhookSecret: 'whsec_1' } })),
    ).not.toThrow();
    expect(() =>
      createBillingContext(testConfig({ stripe: { secretKey: 'sk_test_abc', webhookSecret: 'whsec_1', publishableKey: '' } })),
    ).not.toThrow();
  });

  it('提供了 publishableKey 时仍校验前缀与环境一致', () => {
    expect(() =>
      createBillingContext(testConfig({ stripe: { secretKey: 'rk_test_abc', webhookSecret: 'whsec_1', publishableKey: 'pk_live_1' } })),
    ).toThrow(/环境不一致/);
    expect(() =>
      createBillingContext(testConfig({ stripe: { secretKey: 'rk_test_abc', webhookSecret: 'whsec_1', publishableKey: 'oops' } })),
    ).toThrow(/pk_/);
  });

  it('拒绝缺少环境段的密钥(如 sk_123 / rk_xxx)与 pk_ 当 secretKey', () => {
    for (const secretKey of ['sk_123', 'rk_xxx', 'pk_test_1', '']) {
      expect(() =>
        createBillingContext(testConfig({ stripe: { secretKey, webhookSecret: 'whsec_1' } })),
      ).toThrow(/sk_test_\/sk_live_ 或 Restricted Key/);
    }
  });
});

describe('套餐模式校验', () => {
  const base: PlanDef = { key: 'pro_monthly', type: 'subscription', ref: { lookupKey: 'pro_monthly' }, features: ['pro'] };
  const make = (...plans: PlanDef[]) => testConfig({ plans: [base, ...plans] });

  it('first_trial 必须设置 trialConvertsTo,且指向存在的 subscription 套餐', () => {
    expect(() => createBillingContext(make({ key: 't', type: 'first_trial', trialDays: 7, ref: { lookupKey: 't' }, features: ['pro'] }))).toThrow(
      /trialConvertsTo 必填/,
    );
    expect(() =>
      createBillingContext(make({ key: 't', type: 'first_trial', trialDays: 7, trialConvertsTo: 'ghost', features: ['pro'] })),
    ).toThrow(/不存在的 plan/);
    expect(() =>
      createBillingContext(
        make(
          { key: 'life', type: 'one_time', ref: { lookupKey: 'life' }, features: ['pro'] },
          { key: 't', type: 'first_trial', trialDays: 7, trialConvertsTo: 'life', features: ['pro'] },
        ),
      ),
    ).toThrow(/必须是 subscription 类型/);
    expect(() =>
      createBillingContext(make({ key: 't', type: 'first_trial', trialDays: 7, trialConvertsTo: 't', features: ['pro'] })),
    ).toThrow(/不能指向自身/);
  });

  it('带 trialConvertsTo 的试用套餐可省略 ref;不带则必须有 ref', () => {
    expect(() =>
      createBillingContext(make({ key: 't', type: 'first_trial', trialDays: 7, trialConvertsTo: 'pro_monthly', features: ['pro'] })),
    ).not.toThrow();
    expect(() =>
      createBillingContext(make({ key: 't2', type: 'trial_then_subscribe', trialDays: 7, features: ['pro'] })),
    ).toThrow(/ref.lookupKey 或 ref.priceId/);
  });

  it('trial_no_convert 不允许 trialConvertsTo;试用类 trialDays 必须是正整数', () => {
    expect(() =>
      createBillingContext(
        make({ key: 't', type: 'trial_no_convert', trialDays: 3, trialConvertsTo: 'pro_monthly', ref: { lookupKey: 'x' }, features: ['pro'] }),
      ),
    ).toThrow(/只适用于 trial_then_subscribe/);
    expect(() =>
      createBillingContext(make({ key: 't', type: 'trial_no_convert', trialDays: 0, ref: { lookupKey: 'x' }, features: ['pro'] })),
    ).toThrow(/trialDays 必须是正整数/);
  });

  it('credit_variable:无需 ref / 可空 features;币种仅 usd/cny;金额范围合法', () => {
    const ok: PlanDef = {
      key: 'topup', type: 'credit_variable', variableProductId: 'prod_1', variableCurrency: 'cny',
      variableMinAmount: 1000, variableMaxAmount: 500000, features: [],
    };
    expect(() => createBillingContext(make(ok))).not.toThrow();

    expect(() => createBillingContext(make({ ...ok, variableCurrency: 'jpy' as never }))).toThrow(/仅支持 usd/);
    expect(() => createBillingContext(make({ ...ok, variableMinAmount: 9000, variableMaxAmount: 100 }))).toThrow(/min ≤ max/);
    expect(() => createBillingContext(make({ ...ok, variableProductId: undefined }))).toThrow(/variableProductId 必填/);
  });

  it('credit_package 需要正整数 creditAmount;metered 需要 meterEventName', () => {
    expect(() =>
      createBillingContext(make({ key: 'c', type: 'credit_package', ref: { lookupKey: 'c' }, features: ['x'], creditAmount: 0 })),
    ).toThrow(/creditAmount/);
    expect(() =>
      createBillingContext(make({ key: 'm', type: 'metered', ref: { lookupKey: 'm' }, features: ['x'] })),
    ).toThrow(/meterEventName/);
  });

  it('ref 不能同时给 lookupKey 与 priceId', () => {
    expect(() =>
      createBillingContext(make({ key: 'x', type: 'one_time', ref: { lookupKey: 'a', priceId: 'p' } as never, features: ['x'] })),
    ).toThrow(/只能二选一/);
  });

  it('可选数值配置的合法性', () => {
    expect(() => createBillingContext(testConfig({ maxQuantity: 0 }))).toThrow(/maxQuantity/);
    expect(() => createBillingContext(testConfig({ entitlementGraceHours: -1 }))).toThrow(/entitlementGraceHours/);
    expect(() => createBillingContext(testConfig({ webhookLeaseSeconds: 0 }))).toThrow(/webhookLeaseSeconds/);
  });
});
