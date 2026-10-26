/**
 * checkout.ts
 * 创建 Stripe Checkout 会话——支持全部 9 种付款模式：
 *   subscription         : 自动包月/包年
 *   one_time             : 买断/终身
 *   trial_then_subscribe : 试用期须绑卡，到期自动转订阅
 *   trial_no_convert     : 试用期无需绑卡，到期即止
 *   metered              : 按量计费订阅（Stripe Meter）
 *   credit_package       : 一次性购买额度包（固定价格）
 *   credit_variable      : 可变价格额度包（用户自选金额充值，仅支持 USD / CNY）
 *   daily                : 单日通行证（非自动续费）
 *   first_trial          : 单次试用套餐（每用户仅一次，试用结束自动转 trialConvertsTo 套餐）
 *
 * 安全：planKey 必须在 config.plans 白名单内，由服务端解析为 price_id。
 * 绝不接受客户端直传 price_id。
 */
import { createHash } from 'node:crypto';
import type { BillingContext, CheckoutSessionParams, PlanDef } from './config.js';
import {
  DEFAULT_MAX_QUANTITY,
  DEFAULT_MAX_VARIABLE_AMOUNT,
  DEFAULT_MIN_VARIABLE_AMOUNT,
  MAX_STORED_CREDITS,
  SUBSCRIPTION_MODE_TYPES,
  TRIAL_TYPES,
} from './config.js';
import { BillingError, wrapStripeError } from './errors.js';
import { resolvePrice, resolvePriceId } from './catalog.js';
import { getOrCreateCustomer } from './customers.js';
import { subscriptionGrantsAccess, subscriptionMentionsPlan } from './entitlements.js';
import { listAll } from './paging.js';

export interface CreateCheckoutInput {
  userId: string;
  planKey: string;
  /** 数量:仅 credit_package(份数)/ daily(天数)有效;其余模式忽略 */
  quantity?: number;
  /** 可变价格额度包（credit_variable）的充值金额，单位为最小货币单位（美分 / 分） */
  amount?: number;
  /** 覆盖全局 config.urls.checkoutSuccess（per-request 场景；来自客户端时 HTTP 层已做来源白名单校验） */
  successUrl?: string;
  /** 覆盖全局 config.urls.checkoutCancel（per-request 场景） */
  cancelUrl?: string;
  /** 首次创建 Stripe customer 时写入的邮箱 / 姓名(收据、发票、Portal 需要) */
  customerEmail?: string;
  customerName?: string;
}

export interface CreateCheckoutResult {
  url: string;
  sessionId: string;
}

/** 不允许被 config.checkoutParams 覆盖的关键参数 */
const PROTECTED_KEYS = ['mode', 'customer', 'line_items', 'client_reference_id'] as const;

function resolveQuantity(ctx: BillingContext, plan: PlanDef, requested: number | undefined): number {
  if (plan.type !== 'credit_package' && plan.type !== 'daily') return 1;
  const quantity = requested ?? 1;
  const max = ctx.config.maxQuantity ?? DEFAULT_MAX_QUANTITY;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > max) {
    throw new BillingError('invalid_request', `quantity 必须是 1~${max} 的整数`);
  }
  // 额度总量要放进 32 位整数列;超出会让 webhook 入账永远失败,所以在下单前拦住
  if (plan.type === 'credit_package' && plan.creditAmount && plan.creditAmount * quantity > MAX_STORED_CREDITS) {
    throw new BillingError(
      'invalid_request',
      `quantity 过大:${plan.creditAmount} 点 × ${quantity} 份超过单笔可入账的额度上限 ${MAX_STORED_CREDITS}`,
    );
  }
  return quantity;
}

/** 订阅类套餐:已有有效订阅时拒绝重复订阅(升降级请走 Customer Portal) */
async function assertCanSubscribe(ctx: BillingContext, plan: PlanDef, userId: string): Promise<void> {
  if (!SUBSCRIPTION_MODE_TYPES.has(plan.type)) return;
  const { subs } = await ctx.storage.getEntitlementRows(userId);
  const now = Date.now();
  for (const sub of subs) {
    if (!subscriptionGrantsAccess(ctx, sub, now)) continue;
    const existingPlan = ctx.plansByKey.get(sub.planKey);
    const samePlan = sub.planKey === plan.key;
    const bothBase = plan.type !== 'metered' && !!existingPlan && SUBSCRIPTION_MODE_TYPES.has(existingPlan.type) && existingPlan.type !== 'metered';
    if (!ctx.config.allowMultipleSubscriptions && (samePlan || bothBase)) {
      throw new BillingError(
        'already_subscribed',
        `用户 ${userId} 已有有效订阅(${sub.planKey}),请通过 Customer Portal 管理或变更订阅`,
      );
    }
  }
}

/** 试用类套餐:每用户每个试用套餐仅限一次(plan.allowRepeatTrial 可放开)。本地库 + Stripe 双重校验 */
async function assertTrialEligible(
  ctx: BillingContext,
  plan: PlanDef,
  userId: string,
  existingCustomerId: string | null,
): Promise<void> {
  if (!TRIAL_TYPES.has(plan.type) || plan.allowRepeatTrial) return;
  const used = () => new BillingError('trial_used', `planKey ${plan.key} 的试用每个用户仅限一次，用户 ${userId} 已使用过`);

  const { subs } = await ctx.storage.getEntitlementRows(userId);
  if (subs.some((s) => subscriptionMentionsPlan(s, plan.key))) throw used();

  // 本地库可能因 webhook 延迟落后,以 Stripe 为准再核对一次
  if (existingCustomerId) {
    try {
      const remote = await listAll((startingAfter) =>
        ctx.stripe.subscriptions.list({
          customer: existingCustomerId,
          status: 'all',
          limit: 100,
          ...(startingAfter ? { starting_after: startingAfter } : {}),
        }),
        500,
      );
      if (remote.some((s) => s.metadata?.['trialPlanKey'] === plan.key || s.metadata?.['planKey'] === plan.key)) {
        throw used();
      }
    } catch (err) {
      if (err instanceof BillingError) throw err;
      throw wrapStripeError(err, '核对试用资格失败');
    }
  }
}

function mergeExtraParams(params: CheckoutSessionParams, extra: Partial<CheckoutSessionParams> | undefined): CheckoutSessionParams {
  if (!extra) return params;
  const safe: Record<string, unknown> = { ...extra };
  for (const key of PROTECTED_KEYS) delete safe[key];
  const e = safe as Partial<CheckoutSessionParams>;
  return {
    ...params,
    ...e,
    metadata: { ...params.metadata, ...e.metadata },
    ...(params.subscription_data || e.subscription_data
      ? {
          subscription_data: {
            ...params.subscription_data,
            ...e.subscription_data,
            metadata: { ...params.subscription_data?.metadata, ...e.subscription_data?.metadata },
          },
        }
      : {}),
    ...(params.payment_intent_data || e.payment_intent_data
      ? {
          payment_intent_data: {
            ...params.payment_intent_data,
            ...e.payment_intent_data,
            metadata: { ...params.payment_intent_data?.metadata, ...e.payment_intent_data?.metadata },
          },
        }
      : {}),
  } as CheckoutSessionParams;
}

function idempotencyKeyOf(userId: string, plan: PlanDef, input: CreateCheckoutInput, quantity: number): string {
  // 参数指纹进 key:同参数 1 分钟内重复点击复用同一会话;参数不同(数量/金额/回跳地址)则是新请求,
  // 避免 Stripe 报「同一幂等 key 不同参数」。
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([quantity, input.amount ?? null, input.successUrl ?? null, input.cancelUrl ?? null]))
    .digest('hex')
    .slice(0, 12);
  const raw = `bk:checkout:${userId}:${plan.key}:${fingerprint}:${Math.floor(Date.now() / 60_000)}`;
  return raw.length <= 240 ? raw : `bk:checkout:${createHash('sha256').update(raw).digest('hex')}`;
}

/**
 * 创建 Stripe 托管 Checkout 会话。
 * 返回 { url, sessionId }，前端直接 window.location.href = url 跳转即可。
 */
export async function createCheckoutSession(
  ctx: BillingContext,
  input: CreateCheckoutInput,
): Promise<CreateCheckoutResult> {
  const plan = ctx.plansByKey.get(input.planKey);
  if (!plan) throw new BillingError('invalid_plan', `未知 planKey: ${input.planKey}`);

  const quantity = resolveQuantity(ctx, plan, input.quantity);

  // credit_variable:先校验金额,再碰 Stripe
  let variable: { currency: 'usd' | 'cny'; amount: number } | null = null;
  if (plan.type === 'credit_variable') {
    const currency = plan.variableCurrency ?? 'usd';
    const min = plan.variableMinAmount ?? DEFAULT_MIN_VARIABLE_AMOUNT;
    const max = plan.variableMaxAmount ?? DEFAULT_MAX_VARIABLE_AMOUNT;
    const amount = input.amount;
    if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < min || amount > max) {
      throw new BillingError(
        'invalid_request',
        `planKey ${plan.key} 的 credit_variable 必须传入有效的 amount（整数，单位：最小货币单位，${currency.toUpperCase()}，范围 ${min}~${max}）`,
      );
    }
    variable = { currency, amount };
  }

  await assertCanSubscribe(ctx, plan, input.userId);

  // 价格:试用套餐取转正套餐的 Price;试用类需拿完整 Price 对象做配置校验
  let priceId: string | null = null;
  if (plan.type !== 'credit_variable') {
    if (TRIAL_TYPES.has(plan.type)) {
      const price = await resolvePrice(ctx, plan.key);
      if (price.unit_amount === 0 && plan.type !== 'trial_no_convert') {
        // 不拦截(有人就是要「试用后转免费版」),但这几乎总是配置失误:试用结束后不会有任何扣款
        ctx.logger.warn('billing.checkout.zero_price_trial', { planKey: plan.key, priceId: price.id });
      }
      if (!price.recurring) {
        throw new BillingError('config', `planKey ${plan.key} 的 Price 不是周期性价格，无法用于订阅/试用`);
      }
      priceId = price.id;
    } else {
      priceId = await resolvePriceId(ctx, plan.key);
    }
  }

  const existingCustomer = await ctx.storage.getCustomerByUserId(input.userId);
  const customerId = await getOrCreateCustomer(ctx, input.userId, { email: input.customerEmail, name: input.customerName });
  await assertTrialEligible(ctx, plan, input.userId, existingCustomer?.stripeCustomerId ?? null);

  const cfg = ctx.config;
  const meta: Record<string, string> = { userId: input.userId, planKey: plan.key };
  const common = {
    customer: customerId,
    client_reference_id: input.userId,
    success_url: input.successUrl ?? cfg.urls.checkoutSuccess,
    cancel_url: input.cancelUrl ?? cfg.urls.checkoutCancel,
  };
  const promo = cfg.allowPromotionCodes ?? true;

  let params: CheckoutSessionParams;
  switch (plan.type) {
    // ── 自动包月/包年 ──────────────────────────────────────────────
    case 'subscription': {
      params = {
        ...common,
        mode: 'subscription',
        line_items: [{ price: priceId!, quantity: 1 }],
        subscription_data: { metadata: meta },
        allow_promotion_codes: promo,
        metadata: meta,
      };
      break;
    }

    // ── 买断/终身 ──────────────────────────────────────────────────
    case 'one_time': {
      params = {
        ...common,
        mode: 'payment',
        line_items: [{ price: priceId!, quantity: 1 }],
        payment_intent_data: { metadata: meta },
        allow_promotion_codes: promo,
        metadata: { ...meta, quantity: '1' },
      };
      break;
    }

    // ── 试用期绑卡，到期自动转订阅 ────────────────────────────────
    // 计费价格 = 转正套餐的 Price(trialConvertsTo,缺省为自身);Stripe 在试用结束后自动按该价格扣款。
    case 'trial_then_subscribe': {
      const trialMeta = { ...meta, trialPlanKey: plan.key };
      params = {
        ...common,
        mode: 'subscription',
        line_items: [{ price: priceId!, quantity: 1 }],
        payment_method_collection: 'always',
        subscription_data: { trial_period_days: plan.trialDays!, metadata: trialMeta },
        allow_promotion_codes: promo,
        metadata: trialMeta,
      };
      break;
    }

    // ── 试用期无需绑卡，到期即止不自动扣款 ────────────────────────
    // 价格必须是真实收费价格:试用结束时无支付方式 → Stripe 取消订阅。
    case 'trial_no_convert': {
      const trialMeta = { ...meta, trialPlanKey: plan.key };
      params = {
        ...common,
        mode: 'subscription',
        line_items: [{ price: priceId!, quantity: 1 }],
        payment_method_collection: 'if_required',
        subscription_data: {
          trial_period_days: plan.trialDays!,
          trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
          metadata: trialMeta,
        },
        allow_promotion_codes: false,
        metadata: trialMeta,
      };
      break;
    }

    // ── 按量计费（Stripe Meter）────────────────────────────────────
    case 'metered': {
      if (!plan.meterEventName) {
        throw new BillingError('config', `planKey ${plan.key} 的 metered 必须设置 meterEventName`);
      }
      // metered 价格不传 quantity（由 Stripe Meter 自动汇总）
      params = {
        ...common,
        mode: 'subscription',
        line_items: [{ price: priceId! }],
        subscription_data: { metadata: meta },
        allow_promotion_codes: false,
        metadata: meta,
      };
      break;
    }

    // ── 额度包（一次性购买 N 点）──────────────────────────────────
    case 'credit_package': {
      if (!plan.creditAmount) {
        throw new BillingError('config', `planKey ${plan.key} 的 credit_package 必须设置 creditAmount`);
      }
      const packMeta = { ...meta, quantity: String(quantity), creditAmount: String(plan.creditAmount * quantity) };
      params = {
        ...common,
        mode: 'payment',
        line_items: [{ price: priceId!, quantity }],
        payment_intent_data: { metadata: packMeta },
        allow_promotion_codes: promo,
        metadata: packMeta,
      };
      break;
    }

    // ── 可变价格额度包（用户自选金额充值）────────────────────────
    //    兑换比率（如 $1 = 22 点）由使用者业务代码在 onCheckoutCompleted 里处理，不在本组件内
    case 'credit_variable': {
      if (!plan.variableProductId || !variable) {
        throw new BillingError('config', `planKey ${plan.key} 的 credit_variable 必须设置 variableProductId`);
      }
      const varMeta = { ...meta, quantity: '1', amountCents: String(variable.amount), currency: variable.currency };
      params = {
        ...common,
        mode: 'payment',
        line_items: [
          {
            price_data: { product: plan.variableProductId, unit_amount: variable.amount, currency: variable.currency },
            quantity: 1,
          },
        ],
        payment_intent_data: { metadata: varMeta },
        allow_promotion_codes: promo,
        metadata: varMeta,
      };
      break;
    }

    // ── 单日通行证（非自动续费）───────────────────────────────────
    case 'daily': {
      const dailyMeta = { ...meta, quantity: String(quantity), dailyDays: String(quantity) };
      params = {
        ...common,
        mode: 'payment',
        line_items: [{ price: priceId!, quantity }],
        payment_intent_data: { metadata: dailyMeta },
        allow_promotion_codes: promo,
        metadata: dailyMeta,
      };
      break;
    }

    // ── 单次试用套餐（每用户仅一次；试用结束自动转 trialConvertsTo 套餐）─────
    case 'first_trial': {
      const trialMeta = { ...meta, trialPlanKey: plan.key, isFirstTrial: 'true' };
      params = {
        ...common,
        mode: 'subscription',
        line_items: [{ price: priceId!, quantity: 1 }],
        payment_method_collection: 'always',
        subscription_data: { trial_period_days: plan.trialDays!, metadata: trialMeta },
        allow_promotion_codes: false,
        metadata: trialMeta,
      };
      break;
    }

    default:
      throw new BillingError('config', `未处理的 planType: ${(plan as { type: string }).type}`);
  }

  params = mergeExtraParams(params, cfg.checkoutParams?.({ plan, userId: input.userId, params }));

  let session;
  try {
    session = await ctx.stripe.checkout.sessions.create(params, {
      idempotencyKey: idempotencyKeyOf(input.userId, plan, input, quantity),
    });
  } catch (err) {
    throw wrapStripeError(err, '创建 Checkout 会话失败');
  }

  if (!session.url) throw new BillingError('stripe', 'Stripe 未返回 checkout url');
  ctx.logger.info('billing.checkout.created', {
    userId: input.userId,
    planKey: plan.key,
    planType: plan.type,
    sessionId: session.id,
  });
  return { url: session.url, sessionId: session.id };
}
