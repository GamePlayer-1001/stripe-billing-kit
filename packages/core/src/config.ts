import Stripe from 'stripe';
import { BillingError } from './errors.js';
import type { StorageAdapter } from './storage/types.js';
import type { CommissionEngine } from './commission/engine.js';
import type { ReferralService } from './commission/referrals.js';
import type { PayoutService } from './commission/payouts.js';

/** 套件版本(随 changeset 发布时同步;写进 Stripe appInfo 便于 Stripe 侧排障) */
export const KIT_VERSION = '0.3.0';

/**
 * 当前支持的结算币种。USD / CNY 同为 2 位小数货币,金额一律使用「最小货币单位」整数
 * (美分 / 分),所以套件内部的 /100 换算对两者都成立。
 */
export type SupportedCurrency = 'usd' | 'cny';
export const SUPPORTED_CURRENCIES: readonly SupportedCurrency[] = ['usd', 'cny'];

/**
 * credit_variable 的 amount 默认范围(最小货币单位)。套件自己不设业务门槛:
 * 下限只要求正整数,真正的「最低收款额」由 Stripe 校验(不足时返回 400 invalid_request 并带 Stripe 的提示);
 * 上限取 Stripe 单笔金额上限(8 位数)。要自定义充值档位范围,用 variableMinAmount / variableMaxAmount。
 */
export const DEFAULT_MIN_VARIABLE_AMOUNT = 1;
export const DEFAULT_MAX_VARIABLE_AMOUNT = 99_999_999;

/**
 * 额度包份数 / 日通行证天数的默认上限 = Stripe 单个 line item 的数量上限。
 * 额度总量 creditAmount × quantity 另外受存储列 INTEGER 的上限约束(见 MAX_STORED_CREDITS)。
 */
export const DEFAULT_MAX_QUANTITY = 999_999;
/** billing_purchases.credits_total 是 32 位整数列 */
export const MAX_STORED_CREDITS = 2_147_483_647;

/**
 * 支持的计费模式：
 * - subscription        : 自动包月/包年（持续订阅）
 * - one_time           : 买断/终身（一次性付款）
 * - trial_then_subscribe : 试用期结束后自动转订阅（需提供支付方式）
 * - trial_no_convert   : 试用期结束后到期即止，不自动扣款
 * - metered            : 按消耗量实时计费（月底汇总出账）
 * - credit_package     : 额度包（一次买 N 点，消耗完再买）
 * - credit_variable    : 可变价格额度包（用户自选金额充值）
 * - daily              : 日付（单日通行证，非自动续费）
 * - first_trial        : 单次试用套餐（只能订阅一次，订阅后不再显示）
 */
export type PlanType =
  | 'subscription'
  | 'one_time'
  | 'trial_then_subscribe'
  | 'trial_no_convert'
  | 'metered'
  | 'credit_package'
  | 'credit_variable'
  | 'daily'
  | 'first_trial';

export const PLAN_TYPES: readonly PlanType[] = [
  'subscription',
  'one_time',
  'trial_then_subscribe',
  'trial_no_convert',
  'metered',
  'credit_package',
  'credit_variable',
  'daily',
  'first_trial',
];

/** 走 Stripe subscription 模式的计费类型 */
export const SUBSCRIPTION_MODE_TYPES: ReadonlySet<PlanType> = new Set<PlanType>([
  'subscription',
  'trial_then_subscribe',
  'trial_no_convert',
  'first_trial',
  'metered',
]);

/** 带试用期的计费类型 */
export const TRIAL_TYPES: ReadonlySet<PlanType> = new Set<PlanType>([
  'trial_then_subscribe',
  'trial_no_convert',
  'first_trial',
]);

export type PlanRef = { lookupKey: string; priceId?: never } | { priceId: string; lookupKey?: never };

export interface PlanDef {
  /** 产品内部稳定标识,业务代码只用它 */
  key: string;
  type: PlanType;
  /**
   * Stripe 价格引用(lookup_key 推荐)。
   * 以下情况可省略:credit_variable(用 variableProductId 动态定价);
   * 设置了 trialConvertsTo 的试用套餐(价格取自转正套餐)。
   */
  ref?: PlanRef;
  /** 该套餐解锁的能力标签;可省略/为空(例如只按额度计数、不做功能开关,或 credit_variable 由业务代码换算额度) */
  features?: string[];
  /** 试用天数（trial_then_subscribe / trial_no_convert / first_trial 模式必填） */
  trialDays?: number;
  /**
   * 试用结束后实际计费的套餐 planKey(first_trial 必填,trial_then_subscribe 可选)。
   * Checkout 直接用该套餐的 Price + trial_period_days 建订阅:试用期内按本套餐 features,
   * 试用结束 Stripe 自动按转正套餐价格扣款,套餐自动切换为转正套餐。
   * 不要为试用单独建一个 $0 的 Price。
   */
  trialConvertsTo?: string;
  /** 允许同一用户重复参加该试用(默认 false:每个用户每个试用套餐仅限一次) */
  allowRepeatTrial?: boolean;
  /** 额度包包含的点数（credit_package 模式必填） */
  creditAmount?: number;
  /** 可变价格额度包的产品 ID（credit_variable 模式必填） */
  variableProductId?: string;
  /** 可变价格额度包币种,默认 usd */
  variableCurrency?: SupportedCurrency;
  /** 可变价格额度包金额下限(最小货币单位),默认 1(最低收款额交给 Stripe 校验) */
  variableMinAmount?: number;
  /** 可变价格额度包金额上限(最小货币单位),默认 99,999,999(Stripe 单笔上限) */
  variableMaxAmount?: number;
  /** 按量计费的 Stripe Meter event name（metered 模式必填） */
  meterEventName?: string;
  /** Stripe Meter ID，用于查询用量（metered 模式可选，填了才能查余量） */
  meterId?: string;
  /** Meter 的 customer 映射 payload key,默认 stripe_customer_id(Meter 自定义映射时才需要改) */
  meterCustomerKey?: string;
  /** Meter 的 value payload key,默认 value */
  meterValueKey?: string;
}

export interface BillingLogger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export interface CheckoutCompletedContext {
  userId: string;
  planKey: string;
  planType: string;
  mode: 'payment' | 'subscription';
  sessionId: string;
  amountTotal: number | null;
  currency: string | null;
  /** 购买数量（额度包 / 日通行证模式） */
  quantity?: number;
  /** 固定额度包购买的点数（credit_package 模式） */
  creditAmount?: number;
  /** 可变额度包支付金额（credit_variable 模式，单位：最小货币单位） */
  amountCents?: number;
}

/** 延迟支付方式(银行转账/借记等)最终失败时触发 */
export interface CheckoutFailedContext {
  userId: string | null;
  planKey: string | null;
  sessionId: string;
}

export interface SubscriptionChangedContext {
  userId: string;
  planKey: string | null;
  status: string;
  cancelAtPeriodEnd: boolean;
  stripeSubscriptionId: string;
}

export interface PaymentFailedContext {
  userId: string | null;
  stripeCustomerId: string;
  invoiceId: string;
}

/**
 * 业务钩子。投递语义为 **at-least-once**:处理中途失败 Stripe 会重发整个事件,
 * 钩子实现必须幂等(用 sessionId / stripeSubscriptionId 去重)。
 */
export interface BillingHooks {
  onCheckoutCompleted?(ctx: CheckoutCompletedContext): Promise<void> | void;
  onCheckoutFailed?(ctx: CheckoutFailedContext): Promise<void> | void;
  onSubscriptionChanged?(ctx: SubscriptionChangedContext): Promise<void> | void;
  onSubscriptionCanceled?(ctx: SubscriptionChangedContext): Promise<void> | void;
  onPaymentFailed?(ctx: PaymentFailedContext): Promise<void> | void;
}

export type CheckoutSessionParams = Stripe.Checkout.SessionCreateParams;

export interface CheckoutParamsContext {
  plan: PlanDef;
  userId: string;
  /** 套件已构建好的参数(只读参考) */
  params: Readonly<CheckoutSessionParams>;
}

export interface BillingConfig {
  stripe: {
    /** sk_(test|live)_ 或 Restricted Key rk_(test|live)_ */
    secretKey: string;
    webhookSecret: string;
    /** 仅浏览器端 Stripe.js 才需要;纯后端/Electron 主进程可省略 */
    publishableKey?: string;
  };
  plans: PlanDef[];
  urls: {
    /** 可含 {CHECKOUT_SESSION_ID} 占位符 */
    checkoutSuccess: string;
    checkoutCancel: string;
    /** Customer Portal 的返回地址;不用 Portal 可省略 */
    portalReturn?: string;
    /**
     * 允许客户端通过 HTTP 指定 successUrl/cancelUrl 的来源(origin)白名单。
     * 默认只允许与 checkoutSuccess/checkoutCancel/portalReturn 同源的地址;
     * 使用 test/sandbox 密钥时,本机回环地址(localhost / 127.0.0.1 / [::1],任意端口)也自动放行,方便本地联调。
     */
    allowedRedirectOrigins?: string[];
  };
  storage: StorageAdapter;
  /** catalog 缓存 TTL(秒),默认 600 */
  catalogTtlSeconds?: number;
  logger?: BillingLogger;
  hooks?: BillingHooks;
  /** Checkout 是否允许输入优惠码,默认 true */
  allowPromotionCodes?: boolean;
  /** 单次 checkout 的数量上限(额度包份数 / 日通行证天数),默认 999,999(Stripe 单个 line item 的上限) */
  maxQuantity?: number;
  /** 订阅权益:过期行容忍时长(小时,防 webhook 丢失导致权益永久),默认 24 */
  entitlementGraceHours?: number;
  /** past_due(扣款重试期)是否仍保留权益,默认 true */
  pastDueKeepsAccess?: boolean;
  /**
   * 允许同一用户同时持有多个订阅(含同一套餐重复订阅),默认 false:
   * 已有有效订阅(metered 除外)时再发起订阅 checkout 会返回 already_subscribed(升降级请走 Customer Portal),
   * 防止用户重复点击/多端下单被双重扣费。
   */
  allowMultipleSubscriptions?: boolean;
  /** webhook 事件「处理中」租约(秒):进程崩溃后超过该时长事件可被重新认领,默认 300 */
  webhookLeaseSeconds?: number;
  /**
   * 扩展 Checkout 参数(自动税、账单地址、locale、payment_method_types、
   * wechat_pay/alipay 的 payment_method_options 等)。返回值会合并进套件构建的参数;
   * mode / customer / line_items / client_reference_id 不可覆盖。
   */
  checkoutParams?: (ctx: CheckoutParamsContext) => Partial<CheckoutSessionParams> | undefined;
  /** 佣金模块（可选启用）：engine 驱动 webhook 计佣；referrals 额外启用邀请码 REST 端点；payouts 启用打款端点 */
  commission?: { engine: CommissionEngine; referrals?: ReferralService; payouts?: PayoutService };
}

/** 校验后的运行时上下文:所有模块都从它取依赖(单例复用 Stripe client 与缓存) */
export interface BillingContext {
  config: BillingConfig;
  stripe: Stripe;
  storage: StorageAdapter;
  logger: BillingLogger;
  plansByKey: Map<string, PlanDef>;
  /** secretKey 是否为 live 密钥 */
  livemode: boolean;
}

const NOOP_LOGGER: BillingLogger = { info() {}, warn() {}, error() {} };

const SECRET_KEY_RE = /^(sk|rk)_(test|live)_\S+$/;
const PUBLISHABLE_KEY_RE = /^pk_(test|live)_\S+$/;

function isPositiveInt(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n > 0;
}

function validate(config: BillingConfig): void {
  const problems: string[] = [];

  const secret = config.stripe?.secretKey;
  if (!secret || !SECRET_KEY_RE.test(secret)) {
    problems.push('stripe.secretKey 必须是 sk_test_/sk_live_ 或 Restricted Key rk_test_/rk_live_ 开头的密钥');
  }
  if (!config.stripe?.webhookSecret?.startsWith('whsec_')) problems.push('stripe.webhookSecret 必须以 whsec_ 开头');

  const pub = config.stripe?.publishableKey;
  if (pub !== undefined && pub !== '') {
    if (!PUBLISHABLE_KEY_RE.test(pub)) {
      problems.push('stripe.publishableKey 如提供,必须以 pk_test_/pk_live_ 开头(纯后端场景可不提供)');
    } else if (secret && SECRET_KEY_RE.test(secret) && secret.includes('_test_') !== pub.includes('_test_')) {
      problems.push('secretKey 与 publishableKey 环境不一致(test/live 混用)');
    }
  }

  if (!config.plans?.length) problems.push('plans 不能为空');
  const seen = new Set<string>();
  const planByKey = new Map((config.plans ?? []).map((p) => [p.key, p]));
  for (const plan of config.plans ?? []) {
    if (!plan.key) problems.push('存在缺少 key 的 plan');
    if (seen.has(plan.key)) problems.push(`plan key 重复:${plan.key}`);
    seen.add(plan.key);

    if (!PLAN_TYPES.includes(plan.type)) {
      problems.push(`plan ${plan.key} 的 type 非法:${String(plan.type)}`);
      continue;
    }

    const isTrial = TRIAL_TYPES.has(plan.type);
    if (isTrial && !isPositiveInt(plan.trialDays)) {
      problems.push(`plan ${plan.key} 使用 ${plan.type} 模式，trialDays 必须是正整数`);
    }
    if (plan.type === 'metered' && !plan.meterEventName) {
      problems.push(`plan ${plan.key} 使用 metered 模式，meterEventName 必填`);
    }
    if (plan.type === 'credit_package' && !isPositiveInt(plan.creditAmount)) {
      problems.push(`plan ${plan.key} 使用 credit_package 模式，creditAmount 必须是正整数`);
    }
    if (plan.type === 'credit_variable') {
      if (!plan.variableProductId) problems.push(`plan ${plan.key} 使用 credit_variable 模式，variableProductId 必填`);
      if (plan.variableCurrency && !SUPPORTED_CURRENCIES.includes(plan.variableCurrency)) {
        problems.push(`plan ${plan.key} 的 variableCurrency 仅支持 ${SUPPORTED_CURRENCIES.join(' / ')}`);
      }
      const min = plan.variableMinAmount ?? DEFAULT_MIN_VARIABLE_AMOUNT;
      const max = plan.variableMaxAmount ?? DEFAULT_MAX_VARIABLE_AMOUNT;
      if (!isPositiveInt(min) || !isPositiveInt(max) || min > max) {
        problems.push(`plan ${plan.key} 的 variableMinAmount/variableMaxAmount 必须是正整数且 min ≤ max`);
      }
    }

    // trialConvertsTo
    if (plan.trialConvertsTo !== undefined) {
      if (plan.type !== 'trial_then_subscribe' && plan.type !== 'first_trial') {
        problems.push(`plan ${plan.key}:trialConvertsTo 只适用于 trial_then_subscribe / first_trial`);
      } else {
        const target = planByKey.get(plan.trialConvertsTo);
        if (!target) problems.push(`plan ${plan.key}:trialConvertsTo 指向不存在的 plan「${plan.trialConvertsTo}」`);
        else if (target.key === plan.key) problems.push(`plan ${plan.key}:trialConvertsTo 不能指向自身`);
        else if (target.type !== 'subscription') {
          problems.push(`plan ${plan.key}:trialConvertsTo 目标「${target.key}」必须是 subscription 类型`);
        }
      }
    } else if (plan.type === 'first_trial') {
      problems.push(`plan ${plan.key} 使用 first_trial 模式，trialConvertsTo 必填`);
    }

    // ref
    const ref = plan.ref as { lookupKey?: string; priceId?: string } | undefined;
    const refOptional =
      plan.type === 'credit_variable' ||
      ((plan.type === 'trial_then_subscribe' || plan.type === 'first_trial') && plan.trialConvertsTo !== undefined);
    if (!refOptional && !ref?.lookupKey && !ref?.priceId) {
      problems.push(`plan ${plan.key} 必须提供 ref.lookupKey 或 ref.priceId`);
    }
    if (ref?.lookupKey && ref?.priceId) problems.push(`plan ${plan.key} 的 ref 只能二选一:lookupKey 或 priceId`);

    if (plan.features !== undefined && (!Array.isArray(plan.features) || plan.features.some((f) => typeof f !== 'string'))) {
      problems.push(`plan ${plan.key} 的 features 必须是字符串数组`);
    }
  }

  if (!config.urls?.checkoutSuccess) problems.push('urls.checkoutSuccess 必填');
  if (!config.urls?.checkoutCancel) problems.push('urls.checkoutCancel 必填');
  if (!config.storage) problems.push('storage 必填');

  if (config.maxQuantity !== undefined && !isPositiveInt(config.maxQuantity)) problems.push('maxQuantity 必须是正整数');
  if (config.entitlementGraceHours !== undefined && !(config.entitlementGraceHours >= 0)) {
    problems.push('entitlementGraceHours 必须 ≥ 0');
  }
  if (config.webhookLeaseSeconds !== undefined && !isPositiveInt(config.webhookLeaseSeconds)) {
    problems.push('webhookLeaseSeconds 必须是正整数');
  }

  if (problems.length) {
    throw new BillingError('config', `BillingConfig 校验失败:\n- ${problems.join('\n- ')}`);
  }
}

const contextCache = new WeakMap<BillingConfig, BillingContext>();

/** 幂等:同一 config 对象返回同一 context(Stripe client 与 catalog 缓存得以复用) */
export function createBillingContext(config: BillingConfig): BillingContext {
  const cached = contextCache.get(config);
  if (cached) return cached;

  validate(config);
  const ctx: BillingContext = {
    config,
    stripe: new Stripe(config.stripe.secretKey, {
      appInfo: { name: 'stripe-billing-kit', version: KIT_VERSION },
      maxNetworkRetries: 2,
    }),
    storage: config.storage,
    logger: config.logger ?? NOOP_LOGGER,
    plansByKey: new Map(config.plans.map((p) => [p.key, p])),
    livemode: config.stripe.secretKey.includes('_live_'),
  };
  contextCache.set(config, ctx);
  return ctx;
}
