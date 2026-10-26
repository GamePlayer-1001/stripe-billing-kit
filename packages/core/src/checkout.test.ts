import { describe, expect, it, vi } from 'vitest';
import { createBillingContext } from './config.js';
import { createCheckoutSession } from './checkout.js';
import { BillingError } from './errors.js';
import { testConfig } from './testing.js';
import type { BillingConfig, PlanDef } from './config.js';

/** 覆盖全部 9 种模式的套餐表(全部用 priceId,避免 mock prices.list) */
const ALL_MODE_PLANS: PlanDef[] = [
  { key: 'pro_monthly', type: 'subscription', ref: { priceId: 'price_sub' }, features: ['pro'] },
  { key: 'pro_yearly', type: 'subscription', ref: { priceId: 'price_sub_y' }, features: ['pro'] },
  { key: 'lifetime', type: 'one_time', ref: { priceId: 'price_life' }, features: ['pro', 'lifetime'] },
  { key: 'trial_card', type: 'trial_then_subscribe', ref: { priceId: 'price_trial' }, features: ['pro'], trialDays: 7 },
  { key: 'trial_free', type: 'trial_no_convert', ref: { priceId: 'price_trial2' }, features: ['pro'], trialDays: 3 },
  { key: 'metered_tokens', type: 'metered', ref: { priceId: 'price_meter' }, features: ['api'], meterEventName: 'tokens' },
  { key: 'credits_100', type: 'credit_package', ref: { priceId: 'price_credit' }, features: ['credits'], creditAmount: 100 },
  { key: 'credits_any', type: 'credit_variable', variableProductId: 'prod_var', features: [] },
  { key: 'credits_cny', type: 'credit_variable', variableProductId: 'prod_var2', variableCurrency: 'cny', variableMinAmount: 1000, variableMaxAmount: 50000, features: [] },
  { key: 'day_pass', type: 'daily', ref: { priceId: 'price_day' }, features: ['pro'] },
  // first_trial:价格取自转正套餐 pro_monthly(price_sub),自身不需要 ref
  { key: 'first_taste', type: 'first_trial', features: ['pro'], trialDays: 14, trialConvertsTo: 'pro_monthly' },
];

function setup(overrides?: Partial<BillingConfig>) {
  const config = testConfig({ plans: ALL_MODE_PLANS, ...overrides });
  const ctx = createBillingContext(config);
  const sessionsCreate = vi.fn().mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/cs_test_1' });
  ctx.stripe.checkout.sessions.create = sessionsCreate as never;
  const customersCreate = vi.fn().mockResolvedValue({ id: 'cus_new' });
  ctx.stripe.customers.create = customersCreate as never;
  // 试用类套餐会取完整 Price 做配置校验:默认返回正常收费的周期价格
  const pricesRetrieve = vi.fn().mockImplementation(async (id: string) => ({
    id, active: true, unit_amount: 1900, recurring: { interval: 'month', interval_count: 1 },
  }));
  ctx.stripe.prices.retrieve = pricesRetrieve as never;
  const subsList = vi.fn().mockResolvedValue({ data: [], has_more: false });
  ctx.stripe.subscriptions.list = subsList as never;
  return { ctx, sessionsCreate, customersCreate, pricesRetrieve, subsList };
}

/** 取 sessions.create 第 n 次调用的(params, options) */
function callOf(fn: ReturnType<typeof vi.fn>, n = 0) {
  return { params: fn.mock.calls[n]?.[0], options: fn.mock.calls[n]?.[1] };
}

const activeSub = (userId: string, planKey: string, status = 'active') => ({
  stripeSubscriptionId: `sub_${userId}_${planKey}`,
  userId,
  planKey,
  status,
  currentPeriodEnd: new Date(Date.now() + 15 * 24 * 3600 * 1000),
  cancelAtPeriodEnd: false,
  raw: {},
});

describe('checkout: 通用行为', () => {
  it('未知 planKey → invalid_plan(服务端白名单)', async () => {
    const { ctx } = setup();
    await expect(createCheckoutSession(ctx, { userId: 'u1', planKey: 'price_直传' })).rejects.toThrow(BillingError);
    await expect(createCheckoutSession(ctx, { userId: 'u1', planKey: 'nope' })).rejects.toThrow(/未知 planKey/);
  });

  it('复用已有 customer,不重复创建;返回 url + sessionId', async () => {
    const { ctx, sessionsCreate } = setup();
    await ctx.storage.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_exist' });

    const result = await createCheckoutSession(ctx, { userId: 'u1', planKey: 'pro_monthly' });
    expect(result).toEqual({ url: 'https://checkout.stripe.com/c/cs_test_1', sessionId: 'cs_test_1' });
    expect(ctx.stripe.customers.create).not.toHaveBeenCalled();
    expect(callOf(sessionsCreate).params.customer).toBe('cus_exist');
  });

  it('首次建 customer 时写入邮箱 / 姓名(收据与 Portal 需要)', async () => {
    const { ctx, customersCreate } = setup();
    await createCheckoutSession(ctx, { userId: 'u1', planKey: 'pro_monthly', customerEmail: 'a@b.com', customerName: 'Alice' });
    expect(customersCreate.mock.calls[0]![0]).toEqual({ metadata: { userId: 'u1' }, email: 'a@b.com', name: 'Alice' });
  });

  it('携带分钟级幂等 key(含 userId + planKey + 参数指纹)', async () => {
    const { ctx, sessionsCreate } = setup();
    await createCheckoutSession(ctx, { userId: 'u1', planKey: 'pro_monthly' });
    const { options } = callOf(sessionsCreate);
    expect(options.idempotencyKey).toMatch(/^bk:checkout:u1:pro_monthly:[0-9a-f]{12}:\d+$/);
  });

  it('参数不同 → 幂等 key 不同(避免 Stripe「同 key 不同参数」报错);参数相同 → key 相同', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); // 固定在分钟中间,避免测试跨分钟边界
    vi.setSystemTime(new Date('2026-01-01T00:00:10Z'));
    try {
      const { ctx, sessionsCreate } = setup();
      await createCheckoutSession(ctx, { userId: 'u1', planKey: 'credits_100', quantity: 1 });
      await createCheckoutSession(ctx, { userId: 'u1', planKey: 'credits_100', quantity: 2 });
      await createCheckoutSession(ctx, { userId: 'u1', planKey: 'credits_100', quantity: 2 });
      const k = (n: number) => callOf(sessionsCreate, n).options.idempotencyKey as string;
      expect(k(0)).not.toBe(k(1));
      expect(k(1)).toBe(k(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it('超长 userId 的幂等 key(checkout / customer)退化为哈希,不超过 Stripe 255 字符上限', async () => {
    const { ctx, sessionsCreate } = setup();
    await createCheckoutSession(ctx, { userId: 'u'.repeat(300), planKey: 'pro_monthly' });
    expect((callOf(sessionsCreate).options.idempotencyKey as string).length).toBeLessThan(255);
    // customer 的幂等 key 同样不能超过上限
    const customerKey = (ctx.stripe.customers.create as ReturnType<typeof vi.fn>).mock.calls[0]![1].idempotencyKey as string;
    expect(customerKey.length).toBeLessThan(255);
  });

  it('successUrl/cancelUrl 支持 per-request 覆盖,默认取 config.urls', async () => {
    const { ctx, sessionsCreate } = setup();
    await createCheckoutSession(ctx, { userId: 'u1', planKey: 'pro_monthly' });
    expect(callOf(sessionsCreate, 0).params.success_url).toBe('https://app.test/billing/success?session_id={CHECKOUT_SESSION_ID}');

    await createCheckoutSession(ctx, { userId: 'u1', planKey: 'pro_monthly', successUrl: 'https://x.test/ok', cancelUrl: 'https://x.test/no' });
    expect(callOf(sessionsCreate, 1).params.success_url).toBe('https://x.test/ok');
    expect(callOf(sessionsCreate, 1).params.cancel_url).toBe('https://x.test/no');
  });

  it('Stripe 未返回 url → stripe 错误;创建会话失败 → 转成 stripe 错误并带上下文', async () => {
    const { ctx } = setup();
    ctx.stripe.checkout.sessions.create = vi.fn().mockResolvedValue({ id: 'cs_x', url: null }) as never;
    await expect(createCheckoutSession(ctx, { userId: 'u1', planKey: 'pro_monthly' })).rejects.toThrow(/未返回 checkout url/);

    ctx.stripe.checkout.sessions.create = vi.fn().mockRejectedValue(new Error('api down')) as never;
    await expect(createCheckoutSession(ctx, { userId: 'u2', planKey: 'pro_monthly' })).rejects.toMatchObject({
      code: 'stripe',
      message: expect.stringContaining('创建 Checkout 会话失败'),
    });
  });

  it('Restricted Key 缺权限:StripePermissionError 被转成可读的 stripe 错误', async () => {
    const { ctx } = setup();
    const permErr = Object.assign(new Error("The provided key 'rk_test_***' does not have the required permissions"), {
      type: 'StripePermissionError',
    });
    ctx.stripe.checkout.sessions.create = vi.fn().mockRejectedValue(permErr) as never;
    const err = await createCheckoutSession(ctx, { userId: 'u1', planKey: 'pro_monthly' }).catch((e) => e);
    expect(err.code).toBe('stripe');
    expect(err.message).toContain('Restricted Key');
    expect(err.message).toContain('required permissions');
  });

  it('config.checkoutParams 可扩展参数,但 mode/customer/line_items 不可覆盖', async () => {
    const { ctx, sessionsCreate } = setup({
      checkoutParams: () => ({
        locale: 'zh',
        mode: 'payment',
        customer: 'cus_evil',
        line_items: [],
        metadata: { campaign: 'spring' },
        subscription_data: { description: 'hi' },
      }) as never,
    });
    await createCheckoutSession(ctx, { userId: 'u1', planKey: 'pro_monthly' });
    const { params } = callOf(sessionsCreate);
    expect(params.locale).toBe('zh');
    expect(params.mode).toBe('subscription');
    expect(params.customer).toBe('cus_new');
    expect(params.line_items).toEqual([{ price: 'price_sub', quantity: 1 }]);
    expect(params.metadata).toEqual({ userId: 'u1', planKey: 'pro_monthly', campaign: 'spring' });
    expect(params.subscription_data).toEqual({ description: 'hi', metadata: { userId: 'u1', planKey: 'pro_monthly' } });
  });
});

describe('checkout: 数量与金额校验', () => {
  it('quantity 仅对 credit_package / daily 有效,且必须是 1~maxQuantity 的整数', async () => {
    const { ctx, sessionsCreate } = setup({ maxQuantity: 10 });
    for (const bad of [0, -1, 1.5, 11, Number.NaN]) {
      await expect(createCheckoutSession(ctx, { userId: 'u1', planKey: 'credits_100', quantity: bad })).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
    expect(sessionsCreate).not.toHaveBeenCalled();

    // 其它模式忽略 quantity(买断恒为 1 份)
    await createCheckoutSession(ctx, { userId: 'u1', planKey: 'lifetime', quantity: 5 });
    expect(callOf(sessionsCreate).params.line_items).toEqual([{ price: 'price_life', quantity: 1 }]);
  });

  it('quantity 默认上限是 Stripe 的单 line item 上限(999,999),不再卡在 100', async () => {
    const { ctx, sessionsCreate } = setup();
    await createCheckoutSession(ctx, { userId: 'u1', planKey: 'day_pass', quantity: 365 });
    expect(callOf(sessionsCreate).params.line_items).toEqual([{ price: 'price_day', quantity: 365 }]);
    await expect(createCheckoutSession(ctx, { userId: 'u1', planKey: 'day_pass', quantity: 1_000_000 })).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });

  it('额度总量超出存储列(32 位整数)→ 下单前拒绝,而不是等 webhook 入账失败', async () => {
    const { ctx, sessionsCreate } = setup({
      plans: [...ALL_MODE_PLANS, { key: 'big_credits', type: 'credit_package', ref: { priceId: 'price_big' }, creditAmount: 5000 }],
    });
    // 5,000 点 × 500,000 份 = 2,500,000,000 > 2^31-1
    await expect(createCheckoutSession(ctx, { userId: 'u1', planKey: 'big_credits', quantity: 500_000 })).rejects.toMatchObject({
      code: 'invalid_request',
      message: expect.stringContaining('额度上限'),
    });
    expect(sessionsCreate).not.toHaveBeenCalled();
    await expect(createCheckoutSession(ctx, { userId: 'u1', planKey: 'big_credits', quantity: 400_000 })).resolves.toBeTruthy();
  });

  it('credit_variable:金额必须是整数且在 [min,max] 内;未配置时套件不设最低收款额(交给 Stripe),上限取 Stripe 单笔上限', async () => {
    const { ctx, sessionsCreate } = setup();
    // 默认范围 [1, 99,999,999]:只拒绝非正整数和超出 Stripe 上限的值
    for (const bad of [undefined, -5, 0, 1.5, 100_000_000]) {
      await expect(createCheckoutSession(ctx, { userId: 'u1', planKey: 'credits_any', amount: bad as never })).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
    expect(sessionsCreate).not.toHaveBeenCalled();
    // 以前被套件拦掉的小额(49 美分)和大额($20,000)现在直接放行
    for (const ok of [49, 500, 2_000_000, 99_999_999]) {
      await createCheckoutSession(ctx, { userId: 'u1', planKey: 'credits_any', amount: ok });
    }
    expect(callOf(sessionsCreate, 1).params.line_items[0].price_data).toEqual({ product: 'prod_var', unit_amount: 500, currency: 'usd' });

    // CNY:显式配置的范围 1000~50000 分仍然生效
    sessionsCreate.mockClear();
    await expect(createCheckoutSession(ctx, { userId: 'u1', planKey: 'credits_cny', amount: 999 })).rejects.toMatchObject({ code: 'invalid_request' });
    await createCheckoutSession(ctx, { userId: 'u1', planKey: 'credits_cny', amount: 5000 });
    const cny = callOf(sessionsCreate, 0).params;
    expect(cny.line_items[0].price_data).toEqual({ product: 'prod_var2', unit_amount: 5000, currency: 'cny' });
    expect(cny.metadata).toMatchObject({ amountCents: '5000', currency: 'cny' });
  });

  it('金额低于 Stripe 最低收款额:Stripe 的 amount_too_small 被转成 400 invalid_request 并保留原话', async () => {
    const { ctx, sessionsCreate } = setup();
    sessionsCreate.mockRejectedValueOnce(
      Object.assign(new Error('The Checkout Session\'s total amount due must add up to at least ¥3.00'), {
        type: 'StripeInvalidRequestError',
        code: 'amount_too_small',
      }),
    );
    const err = await createCheckoutSession(ctx, { userId: 'u1', planKey: 'credits_cny', amount: 1000 }).catch((e) => e);
    expect(err).toBeInstanceOf(BillingError);
    expect(err.code).toBe('invalid_request');
    expect(err.status).toBe(400);
    expect(err.message).toContain('at least ¥3.00');
  });

  it('credit_variable 不查询 Price(没有固定价格)', async () => {
    const { ctx, pricesRetrieve } = setup();
    await createCheckoutSession(ctx, { userId: 'u1', planKey: 'credits_any', amount: 500 });
    expect(pricesRetrieve).not.toHaveBeenCalled();
  });
});

describe('checkout: 9 种模式参数构建', () => {
  it('subscription → mode=subscription,metadata 带 userId/planKey', async () => {
    const { ctx, sessionsCreate } = setup();
    await createCheckoutSession(ctx, { userId: 'u1', planKey: 'pro_monthly' });
    const { params } = callOf(sessionsCreate);
    expect(params.mode).toBe('subscription');
    expect(params.line_items).toEqual([{ price: 'price_sub', quantity: 1 }]);
    expect(params.client_reference_id).toBe('u1');
    expect(params.subscription_data.metadata).toEqual({ userId: 'u1', planKey: 'pro_monthly' });
  });

  it('one_time → mode=payment,恒 1 份,metadata 记录 quantity', async () => {
    const { ctx, sessionsCreate } = setup();
    await createCheckoutSession(ctx, { userId: 'u1', planKey: 'lifetime', quantity: 2 });
    const { params } = callOf(sessionsCreate);
    expect(params.mode).toBe('payment');
    expect(params.line_items).toEqual([{ price: 'price_life', quantity: 1 }]);
    expect(params.payment_intent_data.metadata).toEqual({ userId: 'u1', planKey: 'lifetime' });
    expect(params.metadata.quantity).toBe('1');
  });

  it('trial_then_subscribe → 强制绑卡 + trial_period_days + 试用标记', async () => {
    const { ctx, sessionsCreate } = setup();
    await createCheckoutSession(ctx, { userId: 'u1', planKey: 'trial_card' });
    const { params } = callOf(sessionsCreate);
    expect(params.payment_method_collection).toBe('always');
    expect(params.subscription_data.trial_period_days).toBe(7);
    expect(params.subscription_data.metadata).toEqual({ userId: 'u1', planKey: 'trial_card', trialPlanKey: 'trial_card' });
    expect(params.line_items).toEqual([{ price: 'price_trial', quantity: 1 }]);
  });

  it('trial_no_convert → 不强制绑卡,试用结束自动 cancel', async () => {
    const { ctx, sessionsCreate } = setup();
    await createCheckoutSession(ctx, { userId: 'u1', planKey: 'trial_free' });
    const { params } = callOf(sessionsCreate);
    expect(params.payment_method_collection).toBe('if_required');
    expect(params.subscription_data.trial_settings).toEqual({ end_behavior: { missing_payment_method: 'cancel' } });
    expect(params.allow_promotion_codes).toBe(false);
  });

  it('试用套餐的 Price 不是周期价格 → config 错误(Stripe 也无法用它建订阅)', async () => {
    const oneOff = setup();
    oneOff.pricesRetrieve.mockResolvedValue({ id: 'price_trial', active: true, unit_amount: 900, recurring: null });
    await expect(createCheckoutSession(oneOff.ctx, { userId: 'u1', planKey: 'trial_card' })).rejects.toMatchObject({ code: 'config' });
    expect(oneOff.sessionsCreate).not.toHaveBeenCalled();
  });

  it('$0 的试用 Price 不再被拒绝:trial_no_convert 照常建会话;转订阅的试用只告警(几乎必是配置失误,但不拦截)', async () => {
    const warn = vi.fn();
    const zero = setup({ logger: { info() {}, warn, error() {} } });
    zero.pricesRetrieve.mockResolvedValue({ id: 'price_zero', active: true, unit_amount: 0, recurring: { interval: 'month' } });

    await expect(createCheckoutSession(zero.ctx, { userId: 'u1', planKey: 'trial_free' })).resolves.toBeTruthy();
    expect(warn).not.toHaveBeenCalledWith('billing.checkout.zero_price_trial', expect.anything());

    await expect(createCheckoutSession(zero.ctx, { userId: 'u2', planKey: 'trial_card' })).resolves.toBeTruthy();
    expect(warn).toHaveBeenCalledWith('billing.checkout.zero_price_trial', expect.objectContaining({ planKey: 'trial_card' }));
    expect(zero.sessionsCreate).toHaveBeenCalledTimes(2);
  });

  it('metered → line_items 不带 quantity(由 Meter 汇总)', async () => {
    const { ctx, sessionsCreate } = setup();
    await createCheckoutSession(ctx, { userId: 'u1', planKey: 'metered_tokens' });
    const { params } = callOf(sessionsCreate);
    expect(params.mode).toBe('subscription');
    expect(params.line_items).toEqual([{ price: 'price_meter' }]);
  });

  it('credit_package → metadata.creditAmount = 点数 × quantity,并记录 quantity', async () => {
    const { ctx, sessionsCreate } = setup();
    await createCheckoutSession(ctx, { userId: 'u1', planKey: 'credits_100', quantity: 3 });
    const { params } = callOf(sessionsCreate);
    expect(params.mode).toBe('payment');
    expect(params.line_items).toEqual([{ price: 'price_credit', quantity: 3 }]);
    expect(params.metadata.creditAmount).toBe('300');
    expect(params.metadata.quantity).toBe('3');
    expect(params.payment_intent_data.metadata.creditAmount).toBe('300');
  });

  it('daily → mode=payment,metadata.dailyDays / quantity = 天数', async () => {
    const { ctx, sessionsCreate } = setup();
    await createCheckoutSession(ctx, { userId: 'u1', planKey: 'day_pass', quantity: 2 });
    const { params } = callOf(sessionsCreate);
    expect(params.mode).toBe('payment');
    expect(params.metadata.dailyDays).toBe('2');
    expect(params.metadata.quantity).toBe('2');
  });

  it('first_trial → 价格取自转正套餐 + 试用标记 + 必须绑卡', async () => {
    const { ctx, sessionsCreate } = setup();
    await createCheckoutSession(ctx, { userId: 'u1', planKey: 'first_taste' });
    const { params } = callOf(sessionsCreate);
    expect(params.line_items).toEqual([{ price: 'price_sub', quantity: 1 }]); // pro_monthly 的 Price
    expect(params.subscription_data.trial_period_days).toBe(14);
    expect(params.subscription_data.metadata).toMatchObject({ trialPlanKey: 'first_taste', isFirstTrial: 'true' });
    expect(params.metadata).toMatchObject({ planKey: 'first_taste', trialPlanKey: 'first_taste', isFirstTrial: 'true' });
    expect(params.payment_method_collection).toBe('always');
  });
});

describe('checkout: 重复订阅保护', () => {
  it('已有有效订阅:再订阅同一套餐 / 另一个非 metered 订阅 → 409 already_subscribed', async () => {
    const { ctx, sessionsCreate } = setup();
    await ctx.storage.upsertSubscription(activeSub('u1', 'pro_monthly'));

    for (const planKey of ['pro_monthly', 'pro_yearly', 'trial_card']) {
      const err = await createCheckoutSession(ctx, { userId: 'u1', planKey }).catch((e) => e);
      expect(err).toBeInstanceOf(BillingError);
      expect(err.code).toBe('already_subscribed');
      expect(err.status).toBe(409);
    }
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it('不阻止:一次性类套餐、metered 叠加、已取消的旧订阅、其他用户', async () => {
    const { ctx } = setup();
    await ctx.storage.upsertSubscription(activeSub('u1', 'pro_monthly'));
    await ctx.storage.upsertSubscription(activeSub('u2', 'pro_monthly', 'canceled'));

    await expect(createCheckoutSession(ctx, { userId: 'u1', planKey: 'lifetime' })).resolves.toBeTruthy();
    await expect(createCheckoutSession(ctx, { userId: 'u1', planKey: 'credits_100' })).resolves.toBeTruthy();
    await expect(createCheckoutSession(ctx, { userId: 'u1', planKey: 'metered_tokens' })).resolves.toBeTruthy();
    await expect(createCheckoutSession(ctx, { userId: 'u2', planKey: 'pro_yearly' })).resolves.toBeTruthy();
    await expect(createCheckoutSession(ctx, { userId: 'u3', planKey: 'pro_monthly' })).resolves.toBeTruthy();
  });

  it('allowMultipleSubscriptions=true:完全放开(不同套餐并存,同一套餐也可再订)', async () => {
    const { ctx } = setup({ allowMultipleSubscriptions: true });
    await ctx.storage.upsertSubscription(activeSub('u1', 'pro_monthly'));
    await expect(createCheckoutSession(ctx, { userId: 'u1', planKey: 'pro_yearly' })).resolves.toBeTruthy();
    await expect(createCheckoutSession(ctx, { userId: 'u1', planKey: 'pro_monthly' })).resolves.toBeTruthy();
  });
});

describe('checkout: 试用一次性', () => {
  it('用过一次的试用(含转正后)再发起 → 409 trial_used;其他用户不受影响', async () => {
    const { ctx } = setup();
    // 试用转正后 planKey 已是 pro_monthly,但订阅 metadata 仍记着 trialPlanKey → 识别为用过
    await ctx.storage.upsertSubscription({
      ...activeSub('u2', 'pro_monthly', 'canceled'),
      raw: { metadata: { planKey: 'first_taste', trialPlanKey: 'first_taste', isFirstTrial: 'true' } },
    });
    const err = await createCheckoutSession(ctx, { userId: 'u2', planKey: 'first_taste' }).catch((e) => e);
    expect(err.code).toBe('trial_used');
    expect(err.status).toBe(409);

    await expect(createCheckoutSession(ctx, { userId: 'u3', planKey: 'first_taste' })).resolves.toBeTruthy();
  });

  it('本地库落后时以 Stripe 为准(webhook 延迟 / 丢失)', async () => {
    const { ctx, subsList, sessionsCreate } = setup();
    await ctx.storage.upsertCustomer({ userId: 'u4', stripeCustomerId: 'cus_4' });
    subsList.mockResolvedValue({
      data: [{ id: 'sub_remote', status: 'canceled', metadata: { trialPlanKey: 'trial_card', planKey: 'trial_card' } }],
      has_more: false,
    });
    await expect(createCheckoutSession(ctx, { userId: 'u4', planKey: 'trial_card' })).rejects.toMatchObject({ code: 'trial_used' });
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it('trial_no_convert 同样每用户一次;allowRepeatTrial 可放开', async () => {
    const { ctx } = setup();
    await ctx.storage.upsertSubscription({ ...activeSub('u5', 'trial_free', 'canceled') });
    await expect(createCheckoutSession(ctx, { userId: 'u5', planKey: 'trial_free' })).rejects.toMatchObject({ code: 'trial_used' });

    const plans = ALL_MODE_PLANS.map((p) => (p.key === 'trial_free' ? { ...p, allowRepeatTrial: true } : p));
    const open = setup({ plans });
    await open.ctx.storage.upsertSubscription({ ...activeSub('u5', 'trial_free', 'canceled') });
    await expect(createCheckoutSession(open.ctx, { userId: 'u5', planKey: 'trial_free' })).resolves.toBeTruthy();
  });
});
