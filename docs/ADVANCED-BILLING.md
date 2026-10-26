# Stripe Billing Kit — 9 种付款模式完整指南

> 币种:当前支持 **USD** 与 **CNY**(均为 2 位小数,金额一律使用「最小货币单位」整数:美分 / 分)。
> 本文所有 `createCheckoutSession` / `getCreditBalance` 等函数的第一个参数都是 **`BillingConfig`**(即你的 `billingConfig`),不是 context。
> 包名是 `@billing-kit/core`(npm scope `@billing-kit`)。

---

## 目录

1. [9 种付款模式速查](#9-种付款模式速查)
2. [通用行为(所有模式)](#通用行为所有模式)
3. [模式 1 — 自动包月/包年(subscription)](#模式-1--自动包月包年)
4. [模式 2 — 买断/终身(one_time)](#模式-2--买断终身)
5. [模式 3 — 试用绑卡,自动转订阅(trial_then_subscribe)](#模式-3--试用绑卡自动转订阅)
6. [模式 4 — 免费试用,到期即止(trial_no_convert)](#模式-4--免费试用到期即止)
7. [模式 5 — 按量计费(metered)](#模式-5--按量计费)
8. [模式 6 — 额度包(credit_package)](#模式-6--额度包)
9. [模式 7 — 可变价格额度包(credit_variable)](#模式-7--可变价格额度包)
10. [模式 8 — 日通行证(daily)](#模式-8--日通行证)
11. [模式 9 — 单次试用套餐(first_trial)](#模式-9--单次试用套餐)
12. [Webhook 事件与钩子](#webhook-事件与钩子)
13. [前端接入(框架无关)](#前端接入框架无关)
14. [环境变量清单](#环境变量清单)

---

## 9 种付款模式速查

| 模式 | type | Stripe mode | 权益如何体现(`hasAccess`) | 适用场景 |
|---|---|---|---|---|
| 自动包月/包年 | `subscription` | subscription | 订阅有效期内 | SaaS 主力付费墙 |
| 买断/终身 | `one_time` | payment | 永久(全额退款 / 拒付后撤销) | 工具软件终身授权 |
| 试用绑卡→自动转订阅 | `trial_then_subscribe` | subscription + trial | 试用期内为本套餐 features;转正后为转正套餐 | 需要绑卡的试用期 |
| 免费试用→到期即止 | `trial_no_convert` | subscription + trial | 试用期内;到期未付费则取消 | 不强制绑卡的体验期 |
| 按量计费 | `metered` | subscription (usage-based) | 订阅有效期内;用量走 `reportUsage` | AI token / API 调用 / 带宽 |
| 额度包 | `credit_package` | payment | **仅当还有剩余额度**;额度用 `consumeUserCredit` 原子扣减 | 预付点数、短信包 |
| 可变价格额度包 | `credit_variable` | payment | 不授予 features;点数由你的钩子换算入账 | 用户自选金额充值 |
| 日通行证 | `daily` | payment | 购买时刻起 N×24 小时内 | 日票、单次活动访问 |
| 单次试用套餐 | `first_trial` | subscription + trial | 同 `trial_then_subscribe`,且每用户仅限一次 | 首单优惠试用 |

---

## 通用行为(所有模式)

- **服务端白名单**:前端只传 `planKey`,服务端解析成 Price;绝不接受客户端传 price_id。
- **回跳地址**:客户端通过 HTTP 传 `successUrl` / `cancelUrl` 时,其 origin 必须与 `urls.*` 同源或在 `urls.allowedRedirectOrigins` 内,否则 400。使用 test/sandbox 密钥时,`localhost` / `127.0.0.1` / `[::1]`(任意端口)自动放行,本地联调无需改白名单;live 密钥不放行。
- **幂等**:同一用户同一套餐、同参数 1 分钟内重复点击复用同一个 Checkout 会话;参数不同(数量 / 金额 / 回跳地址)视为新请求。
- **重复订阅保护**:订阅类套餐(`subscription` / 三种试用 / `metered`)——用户已有有效订阅时再发起同一套餐,或(默认)再发起另一个非 `metered` 订阅,返回 **409 `already_subscribed`**,升降级请走 Customer Portal。`allowMultipleSubscriptions: true` 完全放开(不同套餐并存,同一套餐也可再订)。
- **试用一次性**:三种试用套餐默认每用户每套餐仅限一次(本地库 + Stripe 双重核对),再次发起返回 **409 `trial_used`**;`allowRepeatTrial: true` 可放开。
- **资金到账才开通**:`payment` 模式只在 `payment_status` 为 `paid` / `no_payment_required`(0 元订单)时入账。银行转账等延迟支付方式在 `checkout.session.async_payment_succeeded` 到达时才开通。
- **退款 / 拒付**:`charge.refunded`(全额)→ 购买记录置 `refunded`,权益撤销;`charge.dispute.created` → 置 `disputed`(冻结),结案胜诉恢复、败诉按退款处理。部分退款不撤销。
- **past_due**:扣款重试期默认保留权益(`pastDueKeepsAccess: false` 可关闭);`active`/`trialing` 的本地行若周期结束超过 `entitlementGraceHours`(默认 24h)视为陈旧不授予。
- **钩子是 at-least-once**:同一事件可能因重试 / `reconcile` 补发而再次触发钩子,务必以 `sessionId` / `stripeSubscriptionId` 做幂等。

---

## 模式 1 — 自动包月/包年

### Stripe Dashboard 配置
Products → 新建产品 → Pricing: **Recurring**(月 / 年),Price 设 lookup_key。

### billing.config.ts
```ts
{ key: 'pro_monthly', type: 'subscription', ref: { lookupKey: 'pro_monthly' }, features: ['pro'] }
```

### 后端 / 前端
```ts
// 后端直接调用
const { url } = await createCheckoutSession(billingConfig, { userId, planKey: 'pro_monthly' });

// 前端(任意框架)
const { url } = await fetch('/api/billing/checkout', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' }, // 必须带,否则 415
  body: JSON.stringify({ planKey: 'pro_monthly' }),
}).then((r) => r.json());
window.location.href = url;
```

---

## 模式 2 — 买断/终身

### Stripe Dashboard 配置
Products → Pricing: **One time**。

### billing.config.ts
```ts
{ key: 'lifetime', type: 'one_time', ref: { lookupKey: 'lifetime' }, features: ['pro', 'lifetime'] }
```

> 买断恒为 1 份(传 `quantity` 无效)。全额退款或拒付败诉后权益自动撤销。

---

## 模式 3 — 试用绑卡,自动转订阅

> 用户须填写信用卡。试用结束后 **Stripe 自动扣款**,无需你任何操作。

### billing.config.ts
```ts
{
  key: 'trial_auto',
  type: 'trial_then_subscribe',
  trialDays: 7,
  trialConvertsTo: 'pro_monthly', // 可省略:省略则用本套餐自己的 ref 计费
  features: ['pro'],              // 试用期内的权益
}
```

### 关键行为
- **价格取自转正套餐**:Checkout 用 `pro_monthly` 的 Price + `trial_period_days`,试用结束 Stripe 自动按该价格扣款。`ref` 可省略(设了 `trialConvertsTo` 时被忽略)。**不要为试用单独建 $0 的 Price**:试用结束后不会有任何扣款。套件不会拦截(`trial_no_convert` 本来就不扣款),但对会转订阅的试用会打一条 `billing.checkout.zero_price_trial` 告警日志。
- **套餐自动切换**:试用期内 `hasAccess` 用本套餐(`trial_auto`)的 features;试用结束转为 `pro_monthly`,权益随之变为 `pro_monthly` 的 features。
- 试用期内 `invoice.amount_due = 0`;试用结束出第一张实付账单 → `onSubscriptionChanged({ status: 'active' })`。
- 用户试用期内取消 → 订阅进入 `canceled`,不扣款。

---

## 模式 4 — 免费试用,到期即止

> 用户**无需**填信用卡。试用结束若没有支付方式,Stripe 自动取消订阅。

### billing.config.ts
```ts
{
  key: 'trial_free',
  type: 'trial_no_convert',
  trialDays: 3,
  ref: { lookupKey: 'pro_monthly' }, // 必须是真实收费的周期 Price,不是 $0
  features: ['pro'],
}
```

### 关键行为
- 套件设置 `payment_method_collection: 'if_required'` + `trial_settings.end_behavior.missing_payment_method: 'cancel'`。
- ⚠️ **别用 $0 的 Price**:$0 账单不需要支付方式,试用结束订阅不会被取消,用户会永久免费。套件不会拦截(有人就是要「试用后转免费版」),但会对会转订阅的试用打一条 `billing.checkout.zero_price_trial` 告警日志。
- 到期取消触发 `customer.subscription.deleted` → `onSubscriptionCanceled`(不是 `onSubscriptionChanged`)。
- 用户试用期内若通过 Customer Portal 添加了支付方式,试用结束会按该 Price 扣款,订阅继续——这是「自愿转付费」,如不希望,请在 Portal 配置里关闭「更新支付方式」。
- 每用户限一次(`allowRepeatTrial: true` 放开)。想让到期用户转付费:引导其走 `subscription` 或 `trial_then_subscribe`。

---

## 模式 5 — 按量计费

> 每次消耗(AI token、API 调用…)调一次 `reportUsage()`,Stripe 月底汇总出账。

### Stripe Dashboard 配置
1. **Billing → Meters** → 新建 Meter,`event_name` 填 `ai_tokens`,记下 Meter ID。
2. Products → Pricing: **Usage-based**,选刚建的 Meter。

### billing.config.ts
```ts
{
  key: 'metered_tokens',
  type: 'metered',
  meterEventName: 'ai_tokens',
  meterId: 'mtr_xxxxxxxxxxxxxxxx',      // 填了才能 getMeterUsage
  ref: { lookupKey: 'metered_tokens' },
  features: ['api_access'],
  // 仅当 Meter 自定义了 payload 映射时才需要:
  // meterCustomerKey: 'stripe_customer_id', meterValueKey: 'value',
}
```

### 上报与查询
```ts
import { reportUsage, getMeterUsage } from '@billing-kit/core';

await reportUsage(billingConfig, {
  userId,
  planKey: 'metered_tokens',
  value: tokenCount,          // 正整数
  identifier: `req_${requestId}`, // 强烈建议:同一 identifier 的事件 Stripe 只计一次(网络重试防重复)
});

const { totalUsage } = await getMeterUsage(billingConfig, { userId, planKey: 'metered_tokens' });
```

### 注意事项
- **不传 `identifier` 时每次调用都是独立的用量事件**(并发的两次调用各计一次)。要防网络重试造成重复计量,请传业务侧唯一的 `identifier`——它同时是 Stripe 侧的去重键。
- `timestamp` 可补报历史事件(Unix 秒)。时间窗口由 Stripe 判定(目前最多回溯 35 天、不能超前 5 分钟),套件不重复校验。
- `dimensions` 不能使用 `value` / 客户映射等保留 key。
- `getMeterUsage` 默认统计**当前订阅周期**(取不到时回退最近 30 天),自动翻完所有汇总分页;起止时间对齐到分钟。
- 生产建议用队列(BullMQ / SQS)异步上报,避免主流程被网络延迟阻塞。

---

## 模式 6 — 额度包

> 用户一次购买 N 点(可买多份),每次使用调 `consumeUserCredit()` 原子扣减,用完再买。

### billing.config.ts
```ts
{ key: 'credits_1000', type: 'credit_package', creditAmount: 1000, ref: { lookupKey: 'credits_1000' }, features: ['api_access'] }
```

### 行为
- 购买 `quantity` 份 → 入账 `creditAmount × quantity` 点(`1 ≤ quantity ≤ maxQuantity`,默认 999,999;`creditAmount × quantity` 须不超过 2,147,483,647)。
- **先买先扣**;`hasAccess(…, 'api_access')` 仅在还有剩余额度时为 true;`/me` 的 `entitlements[].creditsRemaining` 给出剩余点数。
- 全额退款 / 拒付冻结 → 该购买的剩余额度不再计入。

```ts
import { getCreditBalance, consumeUserCredit } from '@billing-kit/core';

const balance = await getCreditBalance(billingConfig, userId);

try {
  const remaining = await consumeUserCredit(billingConfig, userId, cost); // 原子;不足抛错且不会有任何部分扣减
  // 执行实际业务…
} catch (err) {
  if (isBillingError(err) && err.code === 'insufficient_credits') return res.status(402).json({ error: '额度不足' });
  throw err;
}
```

> 扣减由存储层原子实现(内置 pg / prisma / memory 均已提供,基于 `billing_purchases.credits_total/credits_used`)。**自定义 StorageAdapter 必须实现 `consumeCredit`**,否则 `consumeUserCredit` 会直接报 config 错误,不会降级成非原子扣减。

---

## 模式 7 — 可变价格额度包(credit_variable)

> 用户自选金额充值,兑换比率由你的业务代码决定(套件不含业务逻辑)。仅支持 **USD / CNY**。

### Stripe Dashboard 配置
Products → 新建产品(无需建 Price,套件动态定价),复制 **Product ID**。

### billing.config.ts
```ts
{
  key: 'credit_custom',
  type: 'credit_variable',
  variableProductId: 'prod_xxxxxxxxxxxx',
  variableCurrency: 'cny',     // 'usd'(默认)或 'cny'
  variableMinAmount: 1000,     // ¥10.00;不配则为 1 —— 套件不设最低收款额,低于 Stripe 门槛时 Stripe 报错并原样透出
  variableMaxAmount: 500000,   // ¥5,000.00;默认 99,999,999(Stripe 单笔上限)
  features: [],                // 可为空:套件不为 credit_variable 授予 features
}
```

### 创建充值会话
```ts
// 用户充值 ¥50 = 5000 分
const { url } = await createCheckoutSession(billingConfig, { userId, planKey: 'credit_custom', amount: 5000 });
```
HTTP 契约:`POST /checkout` body `{"planKey":"credit_custom","amount":5000}`。`amount` 必须是 `[min, max]` 内的整数,否则 400。

### 在钩子里换算点数入账
```ts
onCheckoutCompleted: async ({ planType, amountCents, sessionId, userId }) => {
  if (planType !== 'credit_variable') return;
  const CREDITS_PER_UNIT = 22; // 1 元/美元 = 22 点(放数据库或 Stripe metadata 里也行)
  const credits = Math.floor(((amountCents ?? 0) / 100) * CREDITS_PER_UNIT);
  await db.credits.addOnce({ userId, credits, idempotencyKey: sessionId }); // ← 以 sessionId 去重(钩子 at-least-once)
},
```

`CheckoutCompletedContext` 字段:`userId` / `planKey` / `planType` / `mode` / `sessionId` / `amountTotal` / `currency` / `quantity`(额度包份数 / 天数)/ `creditAmount`(额度包总点数)/ `amountCents`(可变额度包支付金额,最小货币单位)。

---

## 模式 8 — 日通行证

> 非自动续费。购买成功时刻起算 `quantity × 24` 小时内有效,到期自动失效。

### billing.config.ts
```ts
{ key: 'daily_pass', type: 'daily', ref: { lookupKey: 'daily_pass' }, features: ['pro'] }
```

### 使用
```ts
// 买 3 天
const { url } = await createCheckoutSession(billingConfig, { userId, planKey: 'daily_pass', quantity: 3 });

// 校验
const active = await isDailyPassActive(billingConfig, userId, 'daily_pass');
// 或统一走 hasAccess(billingConfig, userId, 'pro')
```

- 入账时间(`billing_purchases.purchased_at`)与天数(`metadata.dailyDays`)由 webhook 自动落库,**不需要**你在钩子里再写一份购买表。
- `/me` 里该权益的 `currentPeriodEnd` 是到期时间。多张通行证各自独立计时。
- 全额退款 / 拒付冻结后立即失效。

---

## 模式 9 — 单次试用套餐

> 每个用户只能参加一次,参加后定价页不再显示;试用结束自动转 `trialConvertsTo` 套餐。

### billing.config.ts
```ts
{
  key: 'first_trial_7d',
  type: 'first_trial',
  trialDays: 7,
  trialConvertsTo: 'pro_yearly', // 必填:转正套餐(其 Price 就是试用结束后实际扣款的 Price)
  features: ['pro'],              // 试用期内的权益
}
```

### 行为
- 机制同模式 3:Checkout 用转正套餐的 Price + 试用天数,必须绑卡(`payment_method_collection: 'always'`),试用结束 Stripe 自动扣款并转为转正套餐。
- 订阅 metadata 带 `trialPlanKey` / `isFirstTrial: 'true'`;**用过一次后**再发起 checkout 返回 409 `trial_used`(本地库 + Stripe 双重核对,即使 webhook 延迟也拦得住)。
- **「订阅后不再显示」**:`GET /me` 返回 `unavailablePlans`(含用过的试用套餐 key)。`PricingSection` 内置过滤;自绘定价页请自行过滤:

```tsx
const { status } = useBillingStatus();
const visible = plans.filter((p) => !status?.unavailablePlans.includes(p.key));
```

### 服务端校验(可选)
```ts
import { hasSubscribedPlan, hasUsedFirstTrial } from '@billing-kit/core';
await hasUsedFirstTrial(billingConfig, userId, 'first_trial_7d'); // 是否已参加过该试用
```

---

## Webhook 事件与钩子

Webhook 端点内置于 `handleBillingRequest`(适配器已接好,`POST /api/billing/webhook`)。**处理管线**:

```
验签 → [主管线] 认领事件 → 分发处理 → 标记完成
     → [佣金阶段(可选)] 认领 `<event.id>#commission` → 计佣/追回 → 标记完成
```
任一阶段抛错:释放认领并返回 500,**Stripe 重试时只重跑失败的阶段**(已完成阶段识别为 duplicate)。进程崩溃遗留的「处理中」事件在 `webhookLeaseSeconds`(默认 300s)后可被重新认领。

| Stripe 事件 | 动作 | 钩子 |
|---|---|---|
| `checkout.session.completed` | payment 模式:资金已到账则入库购买;subscription 模式:同步订阅 | `onCheckoutCompleted`(资金已到账时) |
| `checkout.session.async_payment_succeeded` | 延迟支付到账:同上 | `onCheckoutCompleted` |
| `checkout.session.async_payment_failed` | 记录日志 | `onCheckoutFailed` |
| `customer.subscription.created/updated/paused/resumed` | 同步订阅 | `onSubscriptionChanged` |
| `customer.subscription.deleted` | 同步订阅 | `onSubscriptionCanceled` |
| `invoice.paid` | 同步订阅 | — |
| `invoice.payment_failed` | 同步订阅 | `onPaymentFailed` |
| `price.created/updated`、`product.updated` | 失效目录缓存 | — |
| `charge.refunded` | 全额退款 → 购买置 `refunded` | — |
| `charge.dispute.created/closed` | 冻结 / 恢复 / 按败诉处理 | — |

钩子里的 `planKey` 与权益使用同一套解析规则(按实际价格,Portal 换套餐后不会误报旧套餐)。

---

## 前端接入(框架无关)

```ts
const post = (path: string, body: unknown) =>
  fetch(`/api/billing/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' }, // 必须带
    body: JSON.stringify(body),
  }).then((r) => r.json());

// 1. 发起 Checkout(quantity 仅额度包 / 日通行证;amount 仅 credit_variable)
const { url } = await post('checkout', { planKey, quantity, amount });
window.location.href = url;

// 2. 打开 Customer Portal(管理订阅 / 发票)
const { url: portalUrl } = await post('portal', {});
window.open(portalUrl, '_blank');

// 3. 查询权益(付费墙 UI)
const { hasAccess, entitlements, unavailablePlans } = await fetch('/api/billing/me').then((r) => r.json());
```

---

## 环境变量清单

```env
# 必填
STRIPE_SECRET_KEY=sk_live_...          # 或 Restricted Key rk_live_...(权限清单见 STRIPE-SETUP.md 1.1)
STRIPE_WEBHOOK_SECRET=whsec_...        # Developers > Webhooks > Signing secret
APP_URL=https://yourdomain.com         # 用于拼接 success/cancel URL

# 可选
# NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_live_...   # 仅前端用 Stripe.js 时需要
```

> **安全提醒**:`.env` 文件必须加入 `.gitignore`,绝不提交到代码仓库。
