/**
 * billing.config.template.ts
 * 复制到项目根目录并重命名为 billing.config.ts，填入真实的 lookup_key / Price ID 即可接入全部 9 种付款模式。
 *
 * ⚡ 价格由 Stripe 驱动：推荐用 lookup_key 引用价格——在 Stripe 后台给新 Price 设同一个 lookup_key
 *    并勾选 "transfer lookup key"，即可原子切换价格，代码与配置都不用改、不用发版。
 *
 * 币种：当前支持 USD / CNY（均为 2 位小数，金额一律使用最小货币单位：美分 / 分）。
 * 密钥：支持标准密钥 sk_ 与 Restricted Key rk_（联调时可调 checkStripePermissions(billingConfig) 自检权限）。
 */
import type { BillingConfig } from '@billing-kit/core';
import { pgStorage } from '@billing-kit/core/storage/pg';
// Prisma 项目改用：import { prismaStorage } from '@billing-kit/core/storage/prisma'; storage: prismaStorage(prisma)
import { pool } from './lib/db'; // 你项目里的 pg Pool

export const billingConfig: BillingConfig = {
  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY!, // sk_test_… / sk_live_… / rk_test_… / rk_live_…
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET!, // whsec_…
    // publishableKey 可选：只有前端要用 Stripe.js 时才需要（本套件走托管 Checkout，通常不用）
  },

  urls: {
    // {CHECKOUT_SESSION_ID} 由 Stripe 在回跳时替换
    checkoutSuccess: `${process.env.APP_URL}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    checkoutCancel: `${process.env.APP_URL}/pricing`,
    portalReturn: `${process.env.APP_URL}/account`,
    // 允许客户端通过 HTTP 指定 successUrl/cancelUrl 的额外来源（默认只允许与上面三个地址同源）。
    // 例如 Electron 桌面端的 https 中转页放在另一个域名时才需要：
    // allowedRedirectOrigins: ['https://desktop.example.com'],
  },

  storage: pgStorage(pool),

  allowPromotionCodes: true,

  plans: [
    // ── 1. 自动包月 / 包年订阅 ─────────────────────────────────
    { key: 'pro_monthly', type: 'subscription', ref: { lookupKey: 'pro_monthly' }, features: ['pro', 'api_access'] },
    { key: 'pro_yearly', type: 'subscription', ref: { lookupKey: 'pro_yearly' }, features: ['pro', 'api_access'] },

    // ── 2. 买断 / 终身 ────────────────────────────────────────
    { key: 'lifetime', type: 'one_time', ref: { lookupKey: 'lifetime' }, features: ['pro', 'lifetime'] },

    // ── 3. 试用绑卡，到期自动转订阅 ────────────────────────────
    //    ref 省略：价格取自转正套餐 trialConvertsTo（Checkout 用 pro_monthly 的 Price + 试用天数，
    //    试用结束 Stripe 自动按该价格扣款）。试用期内权益用本套餐的 features，转正后自动切换为 pro_monthly。
    //    ⚠ 不要为试用单独建 $0 的 Price。
    {
      key: 'trial_auto',
      type: 'trial_then_subscribe',
      trialDays: 7,
      trialConvertsTo: 'pro_monthly',
      features: ['pro'],
    },

    // ── 4. 试用无需绑卡，到期即止 ──────────────────────────────
    //    ref 必须是真实收费的周期价格（不是 $0）：试用结束时无支付方式 → Stripe 取消订阅。
    //    若用户试用期内通过 Customer Portal 添加了支付方式，试用结束会按该价格扣款转为付费。
    { key: 'trial_free', type: 'trial_no_convert', trialDays: 3, ref: { lookupKey: 'pro_monthly' }, features: ['pro'] },

    // ── 5. 单次试用套餐（每个用户仅限一次，试用后自动转正）──────
    //    定价页会按 GET /me 的 unavailablePlans 自动隐藏用过的用户。
    { key: 'first_trial_7d', type: 'first_trial', trialDays: 7, trialConvertsTo: 'pro_yearly', features: ['pro'] },

    // ── 6. 按量计费 ───────────────────────────────────────────
    //    Stripe 后台：Billing → Meters 建 Meter（event_name = meterEventName），Price 选 Usage-based
    {
      key: 'metered_tokens',
      type: 'metered',
      meterEventName: 'ai_tokens',
      meterId: 'mtr_xxxxxxxxxxxxxxxx', // 填了才能 getMeterUsage 查余量
      ref: { lookupKey: 'metered_tokens' },
      features: ['api_access'],
    },

    // ── 7. 额度包（一次买 N 点，用 consumeUserCredit 原子扣减）──
    { key: 'credits_1000', type: 'credit_package', creditAmount: 1000, ref: { lookupKey: 'credits_1000' }, features: ['api_access'] },

    // ── 8. 可变价格额度包（用户自选金额，兑换比率由业务代码决定）──
    //    无固定价格：用 variableProductId 动态定价；币种 usd 或 cny；金额范围单位为最小货币单位。
    //    features 可为空（点数在 onCheckoutCompleted 里按 amountCents 换算入账）。
    {
      key: 'credit_custom',
      type: 'credit_variable',
      variableProductId: 'prod_xxxxxxxxxxxx',
      variableCurrency: 'usd',
      variableMinAmount: 500, // $5.00
      variableMaxAmount: 100_000, // $1,000.00
      features: [],
    },

    // ── 9. 日通行证（quantity = 天数，从付款成功时刻起算 N × 24 小时）──
    { key: 'daily_pass', type: 'daily', ref: { lookupKey: 'daily_pass' }, features: ['pro'] },
  ],

  hooks: {
    // at-least-once 投递：Stripe 重试时同一事件可能再次触发，务必用 sessionId 做幂等
    onCheckoutCompleted: async ({ userId, planKey, planType, sessionId, amountCents }) => {
      console.log(`[billing] user=${userId} plan=${planKey} type=${planType} session=${sessionId}`);
      // credit_variable：在这里把 amountCents 按你的比率换算成点数入账（以 sessionId 去重）
      void amountCents;
    },

    // 延迟支付方式（银行转账等）最终失败
    onCheckoutFailed: async ({ userId, planKey, sessionId }) => {
      console.warn(`[billing] async payment failed: user=${userId} plan=${planKey} session=${sessionId}`);
    },

    // 订阅状态变更（升级/降级/取消/续费）
    onSubscriptionChanged: async ({ userId, planKey, status }) => {
      console.log(`[billing] subscription ${status}: user=${userId} plan=${planKey}`);
    },

    // 订阅被删除（已取消）
    onSubscriptionCanceled: async ({ userId, planKey }) => {
      console.log(`[billing] subscription canceled: user=${userId} plan=${planKey}`);
    },

    // 扣款失败（past_due 期间默认仍保留权益，可用 pastDueKeepsAccess: false 关闭）
    onPaymentFailed: async ({ userId, invoiceId }) => {
      console.warn(`[billing] payment failed: user=${userId} invoice=${invoiceId}`);
    },
  },

  // ── 可选：扩展 Checkout 参数 ──────────────────────────────────
  // 自动税、账单地址、locale、支付方式等。mode / customer / line_items / client_reference_id 不可覆盖。
  // 例（CNY 场景启用微信支付 / 支付宝需在 Stripe 后台开通对应支付方式）：
  // checkoutParams: ({ plan }) =>
  //   plan.type === 'one_time' || plan.type === 'credit_package'
  //     ? {
  //         payment_method_types: ['card', 'alipay', 'wechat_pay'],
  //         payment_method_options: { wechat_pay: { client: 'web' } },
  //         locale: 'zh',
  //       }
  //     : { locale: 'zh' },
};
