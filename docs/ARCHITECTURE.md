# ARCHITECTURE · Stripe Billing Kit 架构与接口设计

> 读者:实现本套件的架构师 / 开发 AI。
> 配套:需求见 `PRD.md`;产品接入视角见 `INTEGRATION.md`;Stripe 后台操作见 `STRIPE-SETUP.md`。
> 技术基线:TypeScript 5.x · Node.js ≥ 20 · stripe-node v22(API `2026-06-24.dahlia`)

---

## 1. 总体架构

```
┌────────────────────────── 产品(每个新产品一份)──────────────────────────┐
│                                                                          │
│  前端(任意框架)                    后端(任意框架)                      │
│  ┌──────────────────┐   HTTP 契约   ┌─────────────────────────────┐      │
│  │ @billing-kit/react│ ───────────▶ │ adapter(next/express/…)    │      │
│  │ 或自行 fetch      │              │   └─▶ @billing-kit/core     │      │
│  └──────────────────┘              │         ├─ catalog           │      │
│                                    │         ├─ checkout          │      │
│         billing.config.ts ────────▶│         ├─ webhooks          │      │
│         (planKey ↔ lookup_key)     │         ├─ entitlements      │      │
│                                    │         └─ portal            │      │
│                                    └──────┬───────────┬───────────┘      │
│                                           │           │                  │
│                                    StorageAdapter   stripe-node          │
│                                    (pg / prisma)        │                │
└───────────────────────────────────────────┼───────────┼──────────────────┘
                                            ▼           ▼
                                        产品数据库    Stripe(该产品专属 account)
                                        (只读副本)   (唯一事实源)◀── Dashboard 改价
                                                        │
                                                        └── Webhook ──▶ /api/billing/webhook
```

### 1.1 铁律(实现时不可违背)

1. **Stripe 是唯一事实源**。本地表只是读副本,任何状态更新都通过 `syncStripeToDb()` 从 Stripe API 拉取真相后 upsert,绝不在 webhook handler 里手写每个事件的局部字段更新。
2. **权益只信 webhook**,浏览器成功回跳只做「触发一次兜底 sync + 展示」,不授予权益。
3. **core 零框架依赖**:不 import next/express/react,只暴露纯函数与类型。
4. **服务端白名单**:checkout 只接受 `billing.config.ts` 中声明的 `planKey`,由服务端解析成 price,拒绝客户端直传任意 `price_id`;客户端指定的 `successUrl`/`cancelUrl` 也必须落在来源白名单内。
5. **时间与金额**:金额一律用 Stripe 返回的最小货币单位整数(`unit_amount`),前端格式化展示;不做浮点运算。当前支持币种 **USD / CNY**(均为 2 位小数,美分 / 分)。
6. **处理失败必须能被重试**:webhook 的幂等认领是「两阶段」的——失败时释放认领让 Stripe 重试重新进入,而不是认领即永久去重(见 4.5)。
7. **资金到账才授予权益**:延迟支付方式(银行转账等)在 `checkout.session.async_payment_succeeded` 到达后才开通;全额退款 / 拒付撤销权益。

---

## 2. 包结构(pnpm monorepo)

| 包 | npm 名 | 职责 | 依赖 |
|---|---|---|---|
| core | `@billing-kit/core` | 全部业务逻辑 + 类型 + HTTP 契约处理器 | `stripe` |
| adapter-next | `@billing-kit/next` | Next.js App Router 路由挂载 | core |
| adapter-express | `@billing-kit/express` | Express Router 挂载 | core |
| react | `@billing-kit/react` | hooks + headless 组件 | react(peer) |
| vue | `@billing-kit/vue` | Vue 3 composables | vue(peer) |
| electron | `@billing-kit/electron` | Electron 主进程:深链 + 系统浏览器支付 | electron(peer) |
| storage-pg | core 内置 `storage/pg` | Postgres 实现 | `pg`(peer) |
| storage-prisma | core 内置 `storage/prisma` | Prisma 实现(MySQL / SQLite 等经 Prisma 使用) | `@prisma/client`(peer) |

> 发布形态:已发布公共 npm(scope `@billing-kit`,https://www.npmjs.com/org/billing-kit),直接 `pnpm add` 安装。

---

## 3. 配置契约(`billing.config.ts`)

产品接入时唯一要写的配置文件。**这份类型是套件对外的第一契约**:

```ts
import type { BillingConfig } from '@billing-kit/core';
import { pgStorage } from '@billing-kit/core/storage/pg';

export const billingConfig: BillingConfig = {
  // ── Stripe 凭证(全部来自环境变量,模板见 env.template)──
  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY!,        // sk_(test|live)_ 或 Restricted Key rk_(test|live)_
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET!, // whsec_xxx
    // publishableKey: 可选,仅前端 Stripe.js 才需要(给了会校验 pk_ 前缀与 secretKey 同环境)
  },

  // ── 套餐声明:planKey 是产品内部稳定标识 ──
  // ref 二选一:lookupKey(推荐,支持改价原子迁移)或 priceId(兼容直填);credit_variable 与带 trialConvertsTo 的试用套餐可省略 ref
  plans: [
    { key: 'pro_monthly', type: 'subscription', ref: { lookupKey: 'pro_monthly' }, features: ['pro'] },
    { key: 'lifetime',    type: 'one_time',     ref: { lookupKey: 'lifetime' },    features: ['pro', 'lifetime'] },
    // 其余 7 种模式见 ADVANCED-BILLING.md
  ],

  // ── 回跳地址 ──
  urls: {
    checkoutSuccess: `${process.env.APP_URL}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    checkoutCancel: `${process.env.APP_URL}/pricing`,
    portalReturn: `${process.env.APP_URL}/account`, // 可选:不用 Customer Portal 可省略
    allowedRedirectOrigins: [], // 客户端经 HTTP 指定回跳地址时的额外 origin 白名单(默认只允许与上面三者同源)
  },

  // ── 存储 ──
  storage: pgStorage(pool), // 或 prismaStorage(prisma)

  // ── 可选项 ──
  catalogTtlSeconds: 600,          // catalog 缓存 TTL,默认 600
  // maxQuantity: 365,           // 可选:额度包份数 / 日通行证天数上限,默认 999,999(Stripe 单个 line item 的上限)
  entitlementGraceHours: 24,       // active/trialing 本地行过期容忍(防 webhook 丢失)
  pastDueKeepsAccess: true,        // 扣款重试期保留权益
  allowMultipleSubscriptions: false, // 已有有效订阅时是否允许再订阅另一个订阅类套餐
  webhookLeaseSeconds: 300,        // webhook「处理中」租约,进程崩溃后超时可重新认领
  checkoutParams: (ctx) => ({}),   // 扩展 Checkout 参数(自动税 / locale / 支付方式…),mode/customer/line_items 不可覆盖
  logger: console,                 // 结构化 logger 注入点
  hooks: {                         // 业务通知钩子(at-least-once,需幂等),全部可选
    onCheckoutCompleted: async (ctx) => {},
    onCheckoutFailed: async (ctx) => {},
    onSubscriptionChanged: async (ctx) => {},
    onSubscriptionCanceled: async (ctx) => {},
    onPaymentFailed: async (ctx) => {},
  },
};
```

### 3.1 核心类型

```ts
type PlanType =
  | 'subscription' | 'one_time'
  | 'trial_then_subscribe' | 'trial_no_convert' | 'first_trial'
  | 'metered' | 'credit_package' | 'credit_variable' | 'daily';

interface PlanDef {
  key: string;                       // 产品内部稳定标识,业务代码只用它
  type: PlanType;
  ref?: { lookupKey: string } | { priceId: string };
  features: string[];                // 该套餐解锁的能力标签(credit_variable 可空)
  trialDays?: number;                // 试用类必填
  trialConvertsTo?: string;          // first_trial 必填;trial_then_subscribe 可选:转正套餐 planKey(价格取自它)
  allowRepeatTrial?: boolean;
  creditAmount?: number;             // credit_package 必填
  variableProductId?: string;        // credit_variable 必填
  variableCurrency?: 'usd' | 'cny';  // credit_variable 币种,默认 usd
  variableMinAmount?: number;        // 最小货币单位;默认 1(套件不设最低收款额,不足时由 Stripe 报 amount_too_small → 400)
  variableMaxAmount?: number;        // 默认 99,999,999(Stripe 单笔上限)
  meterEventName?: string;           // metered 必填
  meterId?: string;
}

interface Entitlement {
  planKey: string;
  features: string[];
  source: 'subscription' | 'purchase';
  status: 'active' | 'trialing' | 'past_due' | 'canceled' | 'none';
  currentPeriodEnd: string | null;   // ISO;买断 / 额度包为 null(永久);日通行证为到期时间
  cancelAtPeriodEnd: boolean;
  creditsRemaining?: number;         // credit_package 剩余额度
}
```

配置在首次使用时校验(`createBillingContext`),错误一次性列出全部问题。

---

## 4. HTTP 标准契约(前后端解耦的关键)

所有适配器暴露同样的端点。**任何前端(React/Vue/Svelte/原生)按此契约消费即可**,这也是 AI 接入非 React 前端时的依据。

> **通用约定**:非 webhook 的 `POST` 必须是 `Content-Type: application/json`(否则 415,强制 CORS 预检)。错误体 `{ error: <code>, message }`;Stripe SDK 错误(含 Restricted Key 缺权限)返回 502,message 带 Stripe 的提示。
> 状态码:401 未登录 · 400 参数 / 白名单错误 · 403 无权 · 409 `already_subscribed` / `trial_used` · 502 Stripe 错误。

### 4.1 `GET /api/billing/catalog` — 动态商品目录(公开,不解析登录态)

前端定价页的数据源。响应:

```jsonc
{
  "plans": [
    {
      "key": "pro_monthly",
      "type": "subscription",
      "features": ["pro"],
      "product": { "name": "Pro", "description": "...", "marketingFeatures": ["..."], "images": [] },
      "price": {
        "currency": "usd",             // usd | cny
        "unitAmount": 1900,            // 最小货币单位;按量 / 可变金额为 null
        "interval": "month",           // one_time 时为 null
        "intervalCount": 1,
        "trialPeriodDays": null
      },
      "trialDays": null,
      "creditAmount": null,
      "variable": null                 // credit_variable: { currency, min, max }
    }
  ],
  "updatedAt": "2026-07-02T08:00:00Z"
}
```

实现:收集全部 `lookupKey`(试用套餐取转正套餐的价格),**按每 10 个一批**调 `GET /v1/prices?lookup_keys[]=…&active=true&expand[]=data.product`(Stripe 限制单次最多 10 个),priceId 引用则直接 retrieve,credit_variable 取其 Product;组装后写入内存缓存(TTL = `catalogTtlSeconds`)。
- **缓存失效来源**:TTL 到期、webhook 收到 `price.created|price.updated|product.updated`(会同时作废进行中的回源)。
- **single-flight**:过期瞬间的并发请求共用一次回源;回源失败有旧缓存则返回旧数据并 30 秒后重试;解析不出任何套餐只缓存 15 秒。
- 多实例 / Serverless:失效只对收到 webhook 的实例即时生效,其余靠 TTL。展示价可能滞后,但 checkout 总是实时读取 Stripe 价格。

### 4.2 `POST /api/billing/checkout` — 创建支付会话(需登录)

请求:`{ "planKey": "pro_monthly", "quantity"?: 1, "amount"?: 5000, "successUrl"?: "...", "cancelUrl"?: "..." }`
响应:`{ "url": "https://checkout.stripe.com/c/pay/cs_xxx" }`(前端 302 跳转)

- `quantity`:仅 `credit_package`(份数)/ `daily`(天数)有效,`1 ≤ quantity ≤ maxQuantity`;其它模式忽略。
- `amount`:仅 `credit_variable`,最小货币单位整数,必须在 `[variableMinAmount, variableMaxAmount]` 内。
- `successUrl` / `cancelUrl`:origin 必须与 `urls.*` 同源或在 `urls.allowedRedirectOrigins` 内,否则 400;test/sandbox 密钥下本机回环地址(`localhost` / `127.0.0.1` / `[::1]`,任意端口)自动放行。

实现要点:

1. 从会话中取 `userId`(适配器注入 `resolveUser(req)`,产品侧提供);可选 `resolveProfile(req)` 提供邮箱 / 姓名,首次建 customer 时写入。
2. `planKey` 必须存在于 config.plans,否则 400 —— **白名单在此生效**。
3. 订阅类套餐:已有有效订阅 → 409 `already_subscribed`;试用类套餐:用过 → 409 `trial_used`(本地库 + Stripe 双重核对)。
4. customer 复用:查 `billing_customers`;没有则 `stripe.customers.create({ metadata: { userId }, email?, name? })` 后落表。
5. 创建 Session:`mode` 由 plan.type 决定;携带 `client_reference_id: userId`、`customer`、`success_url/cancel_url`、`metadata`(`userId`、`planKey`、`quantity`、`creditAmount`/`dailyDays`/`amountCents`、试用的 `trialPlanKey`/`isFirstTrial`)。试用类套餐的 Price 取自 `trialConvertsTo`(缺省为自身),必须是周期价格(非周期价格返回 `config` 错误);$0 Price 不拦截,只告警。
6. 出站幂等:`{ idempotencyKey: `bk:checkout:${userId}:${planKey}:${参数指纹}:${分钟级时间桶}` }`,参数不同则 key 不同。

### 4.3 `POST /api/billing/portal` — Customer Portal 会话(需登录)

请求:`{}` → 响应:`{ "url": "https://billing.stripe.com/p/session/xxx" }`
实现:`stripe.billingPortal.sessions.create({ customer, return_url: urls.portalReturn })`。

### 4.4 `GET /api/billing/me` — 当前用户权益(需登录)

响应:

```jsonc
{
  "entitlements": [ /* Entitlement[] */ ],
  "hasAccess": { "pro": true, "lifetime": false },
  "unavailablePlans": ["first_trial_7d"]   // 已用过的一次性试用等:定价页应隐藏
}
```

实现:纯读本地表,不打 Stripe API。权益规则:
- 订阅:`active`/`trialing` 有效(本地行周期结束超过宽限期视为陈旧);`past_due` 默认保留;
- `one_time`:`status=paid` 永久;`daily`:购买时刻起 `dailyDays×24h`;`credit_package`:有剩余额度才授予;`credit_variable`:不授予 features;
- `refunded` / `disputed` 的购买一律不授予。

### 4.4a `POST /api/billing/sync` — 成功回跳兜底同步(需登录)

请求:`{ "sessionId": "cs_..." }` → `{ "ok": true }`。服务端校验该会话属于当前用户(否则 403),幂等:订阅 → `syncStripeToDb`;payment 模式且资金已到账 → 落购买记录。**不触发业务钩子**(钩子只由 webhook / reconcile 触发)。

### 4.5 `POST /api/billing/webhook` — Stripe 回调(公开,验签)

**适配器必须以 raw body 接入**(Next.js Route Handler 用 `await req.text()`;Express 用 `express.raw({ type: 'application/json' })`)。

处理管线(core 内实现,顺序固定):

```
verify(rawBody, sig, webhookSecret)                // 失败 → 400
  → [主管线] claimEvent(event.id)                   // 已处理/处理中 → 该阶段 duplicate 跳过
       → dispatch(event)  → 成功 completeEvent
                          → 抛错 releaseEvent + 向上抛 → 500 → Stripe 重试时重新进入
  → [佣金阶段,可选] claimEvent(`${event.id}#commission`)  同样的认领 / 完成 / 释放
  → 200
```

- 每个阶段独立认领:佣金阶段失败只重跑佣金,不会让主管线钩子重复触发。
- 「处理中」带租约(`webhookLeaseSeconds`,默认 300s):进程崩溃遗留的认领超时后可被重新认领。
- 不关心的事件类型不入库、直接 200。
- 自定义 StorageAdapter 没有实现 `completeEvent/releaseEvent` 时退化为「认领即永久去重」(失败事件不会被重试,不推荐)。

### 4.6 Webhook 事件矩阵

| 事件 | 动作 |
|---|---|
| `checkout.session.completed` / `checkout.session.async_payment_succeeded` | `payment` 模式:`payment_status` 为 `paid`/`no_payment_required` 才 `insertPurchase` + `onCheckoutCompleted`(`unpaid` 等 async 事件);`subscription` 模式:`syncStripeToDb(customer)` + 资金到账时 `onCheckoutCompleted`;`setup` 模式忽略 |
| `checkout.session.async_payment_failed` | 记日志 + `onCheckoutFailed` |
| `customer.subscription.created/updated/deleted/paused/resumed` | `syncStripeToDb(customer)` + `onSubscriptionChanged`/`onSubscriptionCanceled`(deleted) |
| `invoice.payment_failed` | `syncStripeToDb(customer)` + `onPaymentFailed` |
| `invoice.paid` | `syncStripeToDb(customer)`;启用佣金时为订阅类计佣触发源 |
| `price.created` / `price.updated` / `product.updated` | 失效 catalog 缓存 |
| `charge.refunded` | 全额退款 → 对应购买置 `refunded`(权益撤销);启用佣金时追回佣金 |
| `charge.dispute.created` / `charge.dispute.closed` | 冻结(`disputed`)→ 胜诉恢复 / 败诉置 `refunded`;启用佣金时发起即追回 |
| `transfer.reversed` | 仅佣金 + Stripe Connect:打款冲回,佣金回滚 |
| 其他 | 记日志,直接 200(忽略但不报错) |

### 4.7 `syncStripeToDb(customerId)`(全套件唯一订阅状态写入口)

```
1. stripe.subscriptions.list({ customer, status: 'all', limit: 100, expand: ['data.items.data.price'] }).autoPagingToArray
2. 对每条订阅解析 planKey(见 resolvePlanKey)→ UPSERT billing_subscriptions(唯一键 stripe_subscription_id)
3. 权益在读取时按订阅状态 + 套餐规则派生(getEntitlements),不在写入时缓存
```

**planKey 解析口径(sync / webhook 钩子 / 佣金共用 `resolvePlanKey`)**:
1. 订阅 metadata 声明的套餐(`trialPlanKey ?? planKey`)且其计费价格确实在订阅 items 中 → 采用;试用套餐 `trialing` 时返回试用套餐,否则返回转正套餐;
2. 声明与实际价格不符(例如用户在 Portal 换了套餐)→ 忽略 metadata,按价格反查,非试用套餐优先;
3. 订阅的价格不属于任何已配置套餐(典型:**改价**——新建 Price、转移 `lookup_key`、改了 `ref.priceId`,存量订阅仍挂着旧价格)→ 回退到 Checkout 时写进订阅 metadata 的套餐,存量订阅不会因为改价丢权益。
4. 仍无法判定(没有 metadata、或指向已删除的套餐)→ `unknown`(权益为空,日志告警)。

成功回跳页服务端也调一次(**兜底**,防 webhook 延迟导致用户付完看不到权益)。

### 4.8 `reconcile(config)` — 对账兜底(cron)

遍历 `billing_customers` 逐个 `syncStripeToDb`,并回扫最近 N 天(默认 3)已完成的 Checkout Session,**补录缺失的一次性购买**并补发 `onCheckoutCompleted`。

`onCheckoutCompleted` **按会话只投递一次**(webhook 与 reconcile 共用同一个投递标记 `hook:checkout:<sessionId>`):成功回跳页(`sync`)先把购买落了库、webhook 却丢了的情况,reconcile 也会补发钩子;钩子抛错则不记为已投递,下次重试。升级到本版本后的第一次 reconcile 可能把窗口内(默认 3 天)已经投递过的钩子再补发一次,所以钩子仍需按 `sessionId` 幂等。

**迟到处理的保护**:Checkout 会话完成超过 5 分钟才处理到(故障恢复后事件乱序)时,入库前会回查 PaymentIntent(及争议)的最新状态——已退款则直接记为 `refunded`,不会先发放权益;`charge.dispute.created` 被延迟到结案之后才处理时同样以 Stripe 当前状态为准。回查需要 PaymentIntents / Disputes 读权限(Restricted Key 可选,没有则按 `paid` 处理)。

---

## 5. 数据模型(模板随包分发:SQL + Prisma schema)

核心 4 张表(详见 `templates/schema/billing.sql`、`DATABASE_SETUP.md`):

```sql
CREATE TABLE billing_customers   (user_id TEXT PRIMARY KEY, stripe_customer_id TEXT UNIQUE NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());

CREATE TABLE billing_subscriptions (
  stripe_subscription_id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES billing_customers(user_id),
  plan_key TEXT NOT NULL, status TEXT NOT NULL, current_period_end TIMESTAMPTZ,
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT false, raw JSONB NOT NULL, synced_at TIMESTAMPTZ NOT NULL DEFAULT now());

CREATE TABLE billing_purchases (          -- 一次性购买;金额为最小货币单位
  stripe_session_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, plan_key TEXT NOT NULL,
  amount_total INTEGER NOT NULL, currency TEXT NOT NULL,
  purchased_at TIMESTAMPTZ NOT NULL DEFAULT now(),   -- daily 有效期起点
  metadata JSONB NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'paid',   -- paid / refunded / disputed
  payment_intent_id TEXT, quantity INTEGER NOT NULL DEFAULT 1,
  credits_total INTEGER NOT NULL DEFAULT 0, credits_used INTEGER NOT NULL DEFAULT 0);   -- 额度包账本

CREATE TABLE billing_events (              -- webhook 两阶段幂等
  stripe_event_id TEXT PRIMARY KEY, type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'processed',           -- processing / processed
  claimed_at TIMESTAMPTZ, processed_at TIMESTAMPTZ NOT NULL DEFAULT now());
```

`StorageAdapter` 接口(core 只依赖此接口):

```ts
interface StorageAdapter {
  getCustomerByUserId(userId): Promise<CustomerRow | null>;
  getCustomerByStripeCustomerId(id): Promise<CustomerRow | null>;
  upsertCustomer(row): Promise<void>;

  claimEvent(eventId, type, opts?: { leaseSeconds? }): Promise<boolean>; // true=本次认领成功
  completeEvent?(eventId): Promise<void>;                                // 标记完成
  releaseEvent?(eventId): Promise<void>;                                 // 处理失败时释放认领

  upsertSubscription(row): Promise<void>;
  insertPurchase(row): Promise<boolean | void>;                          // 必须幂等,返回是否新插入
  getEntitlementRows(userId): Promise<{ subs; purchases }>;              // purchases 必须带 createdAt/metadata/status/额度字段
  setPurchaseStatusByPaymentIntent?(pi, status, from?): Promise<number>; // 退款 / 争议撤销权益

  getCreditBalance?(userId): Promise<number | undefined>;                // 额度包
  consumeCredit?(userId, amount): Promise<number>;                       // 额度包:必须原子,不足抛 insufficient_credits
  listCustomers?(limit, offset): Promise<CustomerRow[]>;                 // reconcile
}
```

---

## 6. 适配器规范

### 6.1 Next.js(App Router)

```ts
// app/api/billing/[...billing]/route.ts —— 产品侧全部胶水代码
import { createNextBillingHandler } from '@billing-kit/next';
import { billingConfig } from '@/billing.config';
import { auth } from '@/lib/auth';

const handler = createNextBillingHandler(billingConfig, {
  resolveUser: async (req) => (await auth(req))?.user?.id ?? null,
  resolveProfile: async (req) => { const u = (await auth(req))?.user; return u ? { email: u.email, name: u.name } : null; }, // 可选
});
export const { GET, POST } = handler;
```

要求:webhook(及 PayPal 打款回调)分支内部用 `req.text()` 取 raw body;其余分支要求 JSON;公开路由(`GET catalog`)与回调类路径不解析登录态。

### 6.2 Express

```ts
import { createExpressBillingRouter } from '@billing-kit/express';
app.use('/api/billing', createExpressBillingRouter(billingConfig, {
  resolveUser: async (req) => req.session?.userId ?? null,
  resolveProfile: async (req) => ({ email: req.session?.email }), // 可选
}));
```

要求:router 内部对回调路径先挂 `express.raw({ type: 'application/json', limit: rawBodyLimit })`(默认 `2mb`,Express 默认的 100kb 装不下较大的 Stripe 事件;可用 `rawBodyLimit` 调整),其余路径 `express.json()`。**顺序不可颠倒**。所有处理器已做 async 错误转发(Express 4 也不会悬挂请求);`resolveUser` 等回调抛错返回 500,非法 JSON / 超长请求体返回 400 / 413。

适配器选项(Express / Next 相同):`resolveUser`(必填)、`resolveProfile`(仅 `POST checkout` 且已登录时调用)、`resolveAdmin`(仅已登录请求调用;不传则所有 `/admin/*` 返回 403)、`rateLimit(req, { method, path })`(返回 false → 429;套件自己不限流,建议至少限流 `POST referrals/validate-code`),Next 另有 `basePath`。

### 6.3 React / Vue 包(headless + 内置渲染)

```ts
usePlans()            // GET /catalog,返回 { plans, isLoading, error, refresh };轮询期间保留旧数据,不闪空
                      // (Vue 版返回 refetch 而不是 refresh;useBillingStatus 同;Vue 没有内置组件,只有 composables)
useCheckout()         // 返回 { checkout(planKey, quantity?, { amount? }), isPending, error };内部 POST /checkout 后跳转 url
useBillingStatus()    // GET /me,返回 { status, hasAccess(feature), isLoading, refresh };refresh 期间保留旧权益
useCheckoutSync(id)   // 成功回跳页:POST /sync 兜底
usePortal()           // 返回 { openPortal(), isPending };内部 POST /portal 后跳转 url
<PricingSection />    // 内置定价区块(按类型渲染价格 / 试用徽标 / 数量或金额输入,自动隐藏 unavailablePlans);传 renderPlan 则 headless
<SubscriptionGate feature="pro" fallback={<Paywall/>}>{children}</SubscriptionGate>
<BillingPortalButton>管理订阅</BillingPortalButton>
<BillingProvider basePath="/api/billing">…</BillingProvider>  // 仅挂载点非默认时需要
```

---

## 7. 目录结构(core 内部)

```
packages/core/src/
├── index.ts              # 公开 API 出口(全部函数接受 BillingConfig,内部 WeakMap 复用 context)
├── config.ts             # BillingConfig 类型 + 手写校验(sk_/rk_)+ createBillingContext
├── plans.ts              # resolvePlanKey:订阅 → planKey 的唯一解析口径
├── catalog.ts            # 目录拉取(10 个一批)+ TTL 缓存 + single-flight + resolvePrice/resolvePriceId
├── checkout.ts           # createCheckoutSession(9 种模式 / planKey 白名单 / 重复订阅与试用保护 / 参数指纹幂等键)
├── portal.ts             # createPortalSession(userId)
├── customers.ts          # getOrCreateCustomer / resolveUserByCustomerId
├── purchases.ts          # 一次性购买入账(含 payment_status 判断、额度 / 日通行证字段)
├── entitlements.ts       # hasAccess / getEntitlements / 额度 / 日通行证 / 试用资格
├── sync.ts               # syncStripeToDb(customerId)★ 唯一订阅写入口 + syncCheckoutSession 兜底(校验归属)
├── webhook.ts            # 验签 → 两阶段认领 → 事件矩阵分发 → 佣金阶段
├── metered.ts            # reportUsage / getMeterUsage
├── reconcile.ts          # 订阅对账 + 回扫 Checkout Session 补录购买
├── diagnostics.ts        # checkStripePermissions:Restricted Key 权限自检
├── http.ts               # 框架无关的标准端点处理器(适配器薄封装它)
├── storage/
│   ├── types.ts          # StorageAdapter 接口
│   ├── pg.ts             # Postgres 实现(PgLike 结构化类型,零硬依赖)
│   ├── prisma.ts         # Prisma 实现(PrismaLike,零硬依赖)
│   └── memory.ts         # 内存实现(单测/本地试跑)
├── commission/           # 佣金 / 邀请返利模块(可选,见 COMMISSION-SYSTEM-SPEC.md)
├── testing.ts            # testConfig 单测工厂
└── errors.ts             # BillingError(code → HTTP status 映射)+ Stripe 错误转换
```

> 实现说明:配置校验用手写规则而非 zod(少一个运行时依赖);`testing.ts` 与 `storage/memory.ts` 服务单测。

## 8. 测试与验证策略

| 层 | 方式 |
|---|---|
| 单测 | catalog 缓存 / 分批 / 失效、planKey 白名单与重复订阅 / 试用保护、两阶段幂等(含「处理失败后重试」)、entitlement 派生(各购买类型)、额度原子扣减、退款 / 争议撤销、佣金口径(账期序号 / 订单 ID 对齐)(stripe SDK 全 mock) |
| 存储 | 内置 pg / prisma 实现对着真实 Postgres 跑一遍契约(幂等认领、额度并发扣减) |
| 集成 | Stripe sandbox + `stripe listen --forward-to localhost:3000/api/billing/webhook`;测试卡 `4242 4242 4242 4242`(成功)、`4000 0000 0000 9995`(失败) |
| 重放 | `stripe events resend evt_xxx` 验证幂等 |
| Restricted Key | `checkStripePermissions(config)` 自检读权限;写权限对照 STRIPE-SETUP.md 1.1 |
| E2E 清单 | 见 INTEGRATION.md 第 6 节(接入后逐项打勾) |
