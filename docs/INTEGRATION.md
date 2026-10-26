# INTEGRATION · 产品接入指南(写给产品开发 AI)

> **你是谁**:正在开发一个新产品的 AI。本文档是你把 Stripe 支付接入该产品的**唯一操作手册**,按顺序执行即可,预计 2~4 小时。
> **不要**自行发明支付逻辑、**不要**绕过本套件直接调 Stripe API(catalog/checkout/webhook/权益判断都必须走套件)。
> 深入原理见 `ARCHITECTURE.md`(仅当你需要移植到本套件未覆盖的框架时才需要读)。

---

## 0. 开始前:收取并校验「交接卡」(缺一不可)

所有者会发给你一张 **交接卡 v2**(模板见 `CHECKLIST.md` 第三部分)。你要拿到的完整信息分五组——**逐组校验,任何一项缺失或不合法就停下向所有者索要,禁止编造占位值继续**:

| 组 | 内容 | 校验规则 |
|---|---|---|
| **环境与账号** | 环境声明(sandbox/live)、Account ID(建议) | 环境声明必填;后续所有 key 前缀必须与之一致 |
| **密钥** | `STRIPE_SECRET_KEY`(`sk_` 标准密钥或 `rk_` Restricted Key)、`STRIPE_WEBHOOK_SECRET`(whsec_);`NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`(pk_)**可选**(仅前端用 Stripe.js 时需要) | 前缀合法;`sk_test_`/`rk_test_` 必须配 `pk_test_`,`sk_live_`/`rk_live_` 必须配 `pk_live_`(给了 pk 才校验);webhook secret 在本地开发阶段允许标注「用 `stripe listen` 自取」;用 `rk_` 时必须附带权限清单已勾选的确认(见 `STRIPE-SETUP.md` 1.1) |
| **套餐信息表** | 每套餐一行:planKey / 类型 / lookup_key / price_id / 金额货币周期(核对用)/ 试用期 / features | planKey 唯一非空;lookup_key 与 price_id 至少一项(`credit_variable` 与带 `trialConvertsTo` 的试用套餐除外);类型 ∈ 9 种(见 `ADVANCED-BILLING.md`);币种 ∈ {USD, CNY};features 非空(`credit_variable` 可空) |
| **后台配置确认** | E1 webhook 16 事件、E2 Portal 已保存、E3 Portal 产品目录、E4 商品价格已建 | 四项勾选齐全(本地开发 E1 可豁免;E3 可标「不适用」) |
| **产品側信息** | APP_URL、用户标识体系、数据库类型、前端框架 | 四项齐全 |

> 每一项信息在 Stripe 后台的具体位置、缺漏后果、优先级分级(P0/P1/P2),都在 **`CHECKLIST.md` 第一、二部分**,遇到不确定就查它。

**套餐信息表示例**(若只给了 price_id 没给 lookup_key 也能用):

| planKey(产品内标识) | 类型 | lookup_key(推荐) | price_id(备选) | 金额(核对用) | features |
|---|---|---|---|---|---|
| pro_monthly | subscription | pro_monthly | price_xxx | $19 USD/月 | pro |
| pro_yearly | subscription | pro_yearly | price_yyy | $190 USD/年 | pro |
| lifetime | one_time | lifetime | price_zzz | $399 USD | pro, lifetime |

## 0.1 交接卡之外,你要自查产品自身的三件事

1. **登录体系**:产品如何拿到当前登录用户的稳定 `userId`(接入时要写 `resolveUser` 函数)。支付必须登录后发起;checkout 与权益查询必须用同一套 userId。
2. **数据库**:产品用什么库(Postgres 直连还是 Prisma),决定选哪个 storage adapter。
3. **前端框架**:React 用现成包;其他框架按第 3.3 节 HTTP 契约自行渲染。

---

## 1. 安装与配置(约 15 分钟)

### 1.1 安装

套件已发布公共 npm(scope `@billing-kit`),直接安装:

```bash
# Next.js 产品
pnpm add @billing-kit/core @billing-kit/next @billing-kit/react

# Express 产品把 @billing-kit/next 换成 @billing-kit/express
# Vue 前端把 @billing-kit/react 换成 @billing-kit/vue
# Electron 桌面应用额外加 @billing-kit/electron
```

> 本地联调套件源码时,可改用路径依赖:`pnpm add file:../stripe-billing-kit/packages/core ...`(需先在套件目录跑一次 `pnpm install && pnpm build`)。

### 1.2 环境变量(复制 `templates/env.template`)

```bash
# .env.local —— 密钥 + 应用地址
STRIPE_SECRET_KEY=sk_test_xxx          # 或 Restricted Key:rk_test_xxx
STRIPE_WEBHOOK_SECRET=whsec_xxx
# NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_xxx   # 可选:仅前端用 Stripe.js 时需要
APP_URL=http://localhost:3000
```

> 规则:secret/webhook key 绝不进前端代码与 git;`NEXT_PUBLIC_` 前缀仅给 publishable key。
> 使用 Restricted Key(`rk_`)时,先阅读 `STRIPE-SETUP.md` 1.1 的权限清单;联调时调用 `checkStripePermissions(billingConfig)` 自检,缺哪项权限一目了然。

### 1.3 写 `billing.config.ts`(复制 `templates/billing.config.template.ts`)

把「套餐信息表」逐行翻译成 `plans` 数组——**这是整个接入中唯一需要动脑的映射**:

```ts
import { pgStorage } from '@billing-kit/core/storage/pg';
import type { BillingConfig } from '@billing-kit/core';
import { pool } from '@/lib/db';

export const billingConfig: BillingConfig = {
  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY!, // sk_ 或 rk_
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET!,
    // publishableKey 可选(仅前端 Stripe.js 需要)
  },
  plans: [
    // 有 lookup_key 用 lookupKey(推荐);只有 price_id 用 priceId
    { key: 'pro_monthly', type: 'subscription', ref: { lookupKey: 'pro_monthly' }, features: ['pro'] },
    { key: 'pro_yearly',  type: 'subscription', ref: { lookupKey: 'pro_yearly' },  features: ['pro'] },
    { key: 'lifetime',    type: 'one_time',     ref: { lookupKey: 'lifetime' },    features: ['pro', 'lifetime'] },
  ],
  urls: {
    checkoutSuccess: `${process.env.APP_URL}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    checkoutCancel: `${process.env.APP_URL}/pricing`,
    portalReturn: `${process.env.APP_URL}/account`,
  },
  storage: pgStorage(pool),
};
```

### 1.4 建表

- Postgres 直连:执行 `templates/schema/billing.sql`(核心 4 张表:billing_customers / billing_subscriptions / billing_purchases / billing_events;启用佣金模块再多 8 张)。
- Prisma(含 MySQL / SQLite 项目):把 `templates/schema/billing.prisma` 追加进 `schema.prisma` 后 `prisma migrate dev`。
- **从 0.2.x 升级**:执行 `templates/schema/migrations/0.3.0-postgres.sql`(Prisma 项目合并新模型后 migrate 即可)。0.3.0 给购买记录增加了 metadata / 状态 / PaymentIntent / 额度账本列,给 webhook 事件表增加了两阶段状态列。
- 详见 [`DATABASE_SETUP.md`](./DATABASE_SETUP.md)。

---

## 2. 后端接入(约 30 分钟)

### 2.1 Next.js(App Router)——一个文件搞定全部端点

```ts
// app/api/billing/[...billing]/route.ts
import { createNextBillingHandler } from '@billing-kit/next';
import { billingConfig } from '@/billing.config';
import { getCurrentUser } from '@/lib/auth'; // ← 换成产品自己的会话逻辑

const handler = createNextBillingHandler(billingConfig, {
  resolveUser: async (req) => (await getCurrentUser(req))?.id ?? null, // 未登录返回 null
  // 可选:首次建 Stripe customer 时写入邮箱/姓名,Stripe 才能给用户发收据、Portal 才能显示收件人
  resolveProfile: async (req) => {
    const u = await getCurrentUser(req);
    return u ? { email: u.email, name: u.name } : null;
  },
});
export const { GET, POST } = handler;
```

> 非 webhook 的 `POST` 必须带 `Content-Type: application/json`,否则返回 415(强制浏览器 CORS 预检,防跨站表单伪造管理操作)。套件自带的 React/Vue/Electron 客户端已满足;自写 fetch 时别漏。

### 2.2 Express

```ts
import { createExpressBillingRouter } from '@billing-kit/express';
app.use('/api/billing', createExpressBillingRouter(billingConfig, {
  resolveUser: async (req) => req.session?.userId ?? null,
  resolveProfile: async (req) => ({ email: req.session?.email, name: req.session?.name }), // 可选
}));
// 注意:webhook 的 raw body 处理已在 router 内部完成,不要在它之前全局挂 express.json()
// 如果产品已全局挂了 express.json(),必须把本 router 挂在其【前面】
```

### 2.3 成功回跳页(兜底同步,必须做)

```tsx
// app/billing/success/page.tsx(Server Component)
import { syncCheckoutSession } from '@billing-kit/core';
import { billingConfig } from '@/billing.config';
import { getCurrentUser } from '@/lib/auth';

export default async function SuccessPage({ searchParams }: { searchParams: Promise<{ session_id?: string }> }) {
  const { session_id } = await searchParams;
  const user = await getCurrentUser();
  // 传 userId:套件会校验该会话确属当前用户(防止拿别人的 session_id 触发同步);幂等,可放心调
  if (session_id && user) await syncCheckoutSession(billingConfig, session_id, { userId: user.id });
  return <div>支付成功,权益开通中(通常几秒内)。</div>;
}
```

SPA 前端(没有服务端页面)用 `useCheckoutSync(sessionId)`(React/Vue 均提供),它调用 `POST /sync`,服务端同样校验会话归属。

> 原理:权益授予以 webhook 为准,这里只是防 webhook 延迟的兜底。延迟支付方式(银行转账等)付款尚未到账时,sync 不会入账;到账后由 `checkout.session.async_payment_succeeded` 事件开通。

### 2.4 对账 cron(推荐做,防 webhook 丢失)

webhook 若因宕机/配置错误丢失(Stripe 重试约 3 天后放弃),本地权益会永久漂移。挂一个每日 cron 调 `reconcile()` 兜底:它既重新同步全部订阅,也会回扫最近 3 天已完成的 Checkout Session,**补录丢失的一次性购买**(买断 / 额度包 / 日通行证)并补发 `onCheckoutCompleted` 钩子。

```ts
// Next.js:app/api/cron/reconcile/route.ts(配 vercel.json 的 crons;Express 产品用 node-cron 同理)
import { reconcile } from '@billing-kit/core';
import { billingConfig } from '@/billing.config';

export async function GET(req: Request) {
  // Vercel Cron 自带 Authorization 头校验,自建 cron 请自行加密钥校验
  if (req.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) {
    return new Response('Unauthorized', { status: 401 });
  }
  const report = await reconcile(billingConfig);
  return Response.json(report); // { customers, synced, failed, sessionsScanned, purchasesRecovered, durationMs }
}
```

```json
// vercel.json —— 每天凌晨 4 点(UTC)跑一次
{ "crons": [{ "path": "/api/cron/reconcile", "schedule": "0 4 * * *" }] }
```

> 幂等可重复跑;单个 customer 失败不中断(计入 `failed` 并打日志)。默认每个 customer 之间隔 50ms 控制 Stripe API 节奏,用户量大时可调 `reconcile(config, { delayMs, pageSize })`;回扫窗口用 `recentSessionDays`(默认 3)调整,`0` 关闭。
> 钩子是 **at-least-once**:重试 / 补录都可能让 `onCheckoutCompleted` 对同一 `sessionId` 再次触发,钩子里的入账逻辑必须以 `sessionId` 去重。

---

## 3. 前端接入(约 30~60 分钟)

### 3.1 React:定价页

最省事:直接用内置的 `PricingSection`——它按套餐类型渲染价格 / 试用徽标 / 数量或充值金额输入,自动隐藏当前用户已用过的一次性试用,文案可通过 `labels` 覆盖:

```tsx
'use client';
import { PricingSection } from '@billing-kit/react';

export const Pricing = () => <PricingSection locale="zh-CN" />;
```

完全自绘(headless):

```tsx
'use client';
import { usePlans, useCheckout, formatMoney } from '@billing-kit/react';

export function Pricing() {
  const { plans, isLoading } = usePlans();      // ← 价格全部来自 Stripe,禁止硬编码
  const { checkout, isPending } = useCheckout();
  if (isLoading) return <PricingSkeleton />;

  return (
    <div className="grid grid-cols-3 gap-6">
      {plans.map((p) => (
        <div key={p.key} className="rounded-xl border p-6">
          <h3>{p.product.name}</h3>
          {p.price.unitAmount !== null && (
            <p className="text-3xl font-bold">
              {formatMoney(p.price.unitAmount, p.price.currency)}
              {p.price.interval && <span className="text-sm">/{p.price.interval}</span>}
            </p>
          )}
          <ul>{p.product.marketingFeatures.map((f) => <li key={f}>{f}</li>)}</ul>
          {/* quantity 仅额度包(份数)/ 日通行证(天数);credit_variable 传 { amount: 最小货币单位 } */}
          <button disabled={isPending} onClick={() => checkout(p.key).catch(() => undefined)}>
            {p.type === 'subscription' ? '订阅' : '购买'}
          </button>
        </div>
      ))}
    </div>
  );
}
```

> React 的 `checkout()` / `openPortal()` 失败时会 reject(同时写入 `error`):自绘按钮要 `.catch`(或 try/catch),否则是未处理的 Promise rejection;内置 `PricingSection` 已处理。Vue 的版本不 reject,错误只写进 `error`。
> `formatMoney(minorUnits, currency, locale?)`:USD / CNY 均为 2 位小数,`1999` → `$19.99` / `¥19.99`。
> 定价页要隐藏用过的试用套餐:读 `useBillingStatus().status?.unavailablePlans`(`PricingSection` 已内置)。

### 3.2 付费墙与账单入口

```tsx
import { SubscriptionGate, useBillingStatus, BillingPortalButton } from '@billing-kit/react';

// 功能级拦截
<SubscriptionGate feature="pro" fallback={<UpgradeBanner />}>
  <ProFeature />
</SubscriptionGate>

// 用户中心的「管理订阅」按钮(跳 Stripe Customer Portal,升降级/取消/换卡全在里面)
<BillingPortalButton>管理订阅</BillingPortalButton>
```

服务端判断(SSR / API 内):

```ts
import { hasAccess } from '@billing-kit/core';
if (!(await hasAccess(billingConfig, userId, 'pro'))) return new Response('Payment Required', { status: 402 });
```

### 3.3 Vue 3 前端

完整指南见 [`INTEGRATION-VUE.md`](./INTEGRATION-VUE.md)，核心步骤：

```bash
pnpm add @billing-kit/vue
```

```vue
<!-- App.vue -->
<script setup>
import { provideBillingConfig } from '@billing-kit/vue';
provideBillingConfig({ basePath: '/api/billing', refetchInterval: 300000 });
</script>

<!-- Pricing.vue -->
<script setup>
import { usePlans, useCheckout } from '@billing-kit/vue';
const { plans, isLoading } = usePlans();
const { checkout } = useCheckout();
</script>
<template>
  <div v-for="plan in plans" :key="plan.key">
    <button @click="checkout(plan.key)">购买</button>
  </div>
</template>
```

### 3.4 Electron 桌面应用

完整指南见 [`INTEGRATION-ELECTRON.md`](./INTEGRATION-ELECTRON.md)，核心架构：

- **主进程**：`initElectronBilling()`（在 `app.whenReady()` **之前**调用）注册自定义协议深链（如 `myapp://success`）
- **支付回跳**：Stripe 只接受 https 回跳 → 先回到你网站的中转页，再由中转页拉起 `myapp://` 深链
- **渲染进程**：通过 IPC 调用主进程的 `openCheckout`，用系统浏览器打开 Stripe 支付页
- **后端**：云端 API（生产必选；不要把 Stripe 密钥打进桌面应用）

```ts
// main.ts(顶层,ready 之前)
import { initElectronBilling } from '@billing-kit/electron';
initElectronBilling({
  protocolScheme: 'myapp',
  apiBasePath: 'https://api.example.com/api/billing',
  successUrl: 'https://app.example.com/billing/desktop-return?session_id={CHECKOUT_SESSION_ID}',
  getAuthHeaders: () => ({ Authorization: `Bearer ${token}` }),
  onCheckoutSuccess: (sessionId) => mainWindow?.webContents.send('billing:success', sessionId),
});
```

### 3.5 其他前端框架：直接消费 HTTP 契约

| 动作 | 调用 | 处理 |
|---|---|---|
| 渲染定价页 | `GET /api/billing/catalog` | 遍历 `plans[]` 渲染;金额 = `unitAmount / 100` 后按 `currency`(usd / cny)格式化;`unitAmount` 为 null 的是按量 / 可变金额套餐 |
| 点击购买 | `POST /api/billing/checkout`(`Content-Type: application/json`)body `{"planKey":"pro_monthly"}`;额度包 / 日通行证加 `"quantity":N`;可变额度包加 `"amount":5000`(最小货币单位) | 拿到 `url` 后 `window.location.href = url`;409 `already_subscribed` / `trial_used` 需给用户提示 |
| 管理订阅 | `POST /api/billing/portal` body `{}` | 同上跳转 |
| 成功回跳兜底 | `POST /api/billing/sync` body `{"sessionId":"cs_..."}` | 幂等;服务端校验会话属于当前用户 |
| 查询权益 | `GET /api/billing/me` | 按 `hasAccess` 控制 UI;`unavailablePlans` 里的套餐不要展示;`entitlements[].currentPeriodEnd` 对日通行证是到期时间 |

> 完整响应结构见 `ARCHITECTURE.md` 第 4 节。

---

## 4. UI 预留清单(新产品设计时就留好这些位置)

- [ ] `/pricing` 定价页(数据源 = catalog 接口,**不写死任何价格数字**)
- [ ] `/billing/success` 支付成功页(含兜底 sync)
- [ ] 用户中心「订阅/账单」区块:当前套餐状态 + `BillingPortalButton`
- [ ] 付费功能处的 `SubscriptionGate` / 402 拦截
- [ ] 订阅异常提示位:`status === 'past_due'` 时提示用户更新支付方式(数据来自 `/me`)

---

## 5. 本地联调(必须完成后才能声称接入成功)

```bash
# 1. 安装 Stripe CLI 并登录该产品 account
stripe login

# 2. 把 webhook 转发到本地(会打印临时 whsec_,填进 .env.local 的 STRIPE_WEBHOOK_SECRET)
stripe listen --forward-to localhost:3000/api/billing/webhook

# 3. 起产品 dev server,走完整流程
```

**测试卡**:成功 `4242 4242 4242 4242`;需要验证 `4000 0025 0000 3155`;余额不足 `4000 0000 0000 9995`。有效期任意未来日期,CVC 任意 3 位。

## 6. 验收清单(逐项打勾,全绿才算完成)

- [ ] `GET /api/billing/catalog` 返回全部套餐,价格与 Stripe 后台一致
- [ ] Stripe 后台改价(或 transfer lookup_key)后,不改代码,catalog 返回新价
- [ ] 未登录 `POST /checkout` 返回 401;非法 planKey 返回 400
- [ ] 测试卡完成**订阅**:webhook 日志出现 `checkout.session.completed` + `customer.subscription.created`;`/me` 的 `hasAccess.pro === true`
- [ ] 测试卡完成**买断**:`billing_purchases` 落行;权益立即生效;`Refund` 全额退款后 `/me` 里该权益消失
- [ ] 额度包 / 日通行证(如已启用):付款后 `getCreditBalance` / `isDailyPassActive` 正确;`consumeUserCredit` 扣减后余额递减
- [ ] 同一用户对同一订阅套餐再次发起 checkout 返回 409 `already_subscribed`;试用套餐用过一次后再发起返回 409 `trial_used`
- [ ] 使用 Restricted Key 时:`checkStripePermissions(billingConfig)` 返回 `ok: true`
- [ ] `stripe events resend evt_xxx` 重放同一事件:`billing_events` 不重复处理(日志显示 duplicate skip)
- [ ] Portal 内取消订阅:webhook 回传后 `/me` 状态变为 `canceled`(或 `cancelAtPeriodEnd: true`)
- [ ] 用失败卡触发 `invoice.payment_failed`:日志可见,`onPaymentFailed` 钩子被调用(若已配置)
- [ ] 全库检索确认:**没有任何硬编码的价格数字或 price_id**(config 与环境变量除外)

## 7. 常见坑(前人踩过,禁止再踩)

| 症状 | 根因 | 解法 |
|---|---|---|
| webhook 一直 500 `config`(「适配器未传入 raw body」)或 400 验签失败 | body 被全局 `express.json()` 提前解析,验签拿不到 raw body | Next: 用 `req.text()`;Express: 本 router 必须挂在全局 json 中间件**之前** |
| 付款成功但权益没开 | 只做了成功回跳,没起 `stripe listen` / 线上没配 endpoint | 按第 5 节起转发;线上按 STRIPE-SETUP.md 配 endpoint |
| 本地一切正常,线上 webhook 全失败 | 用了本地 `stripe listen` 的 whsec 部署到线上 | 线上环境变量换成 Dashboard endpoint 的 whsec |
| 权益重复发放(重复邮件等) | 绕过套件自写 webhook handler,丢了幂等 | 必须走套件 webhook 管线 |
| catalog 为空 | lookup_key 拼错 / price 未设 active / 用错 account 的 key | 核对套餐信息表与密钥属于同一 account(沙箱≠正式) |
| 点「管理订阅」报错 portal session | 所有者没在**当前环境**保存 Customer Portal 设置(E2) | 让所有者到 Settings → Billing → Customer portal 点 Save(沙箱/正式各一次) |
| 改价后前端一直旧价 | 改价方式是新建 price 但没 transfer lookup_key,config 又是按 lookupKey 引用 | 所有者按 STRIPE-SETUP.md 的改价 SOP 操作 |
| `hasAccess` 永远 false | `resolveUser` 返回的 userId 与 checkout 时不一致(如一边 email 一边 uuid) | 全产品统一稳定 userId |
| `POST` 请求返回 415 | 自写 fetch 没带 `Content-Type: application/json` | 补请求头(套件自带客户端已带) |
| 用 `rk_` 密钥时某些接口报 permission 错误(502,message 里写明缺哪项权限) | Restricted Key 缺该资源权限 | 按 `STRIPE-SETUP.md` 1.1 补权限;`checkStripePermissions` 可一次性列出缺失项 |
| 钩子里的入账执行了两次 | 钩子是 at-least-once(Stripe 重试 / reconcile 补发) | 钩子以 `sessionId` / `stripeSubscriptionId` 做幂等 |
| 延迟支付方式(银行转账等)付了款权益不开 | 资金未到账时 `checkout.session.completed` 的 `payment_status` 是 `unpaid`,套件不会提前授予 | 确认 webhook 订阅了 `checkout.session.async_payment_succeeded` / `async_payment_failed` |

## 8. 上线切换(sandbox → live)

1. 所有者提供 live 密钥(sk_live 或 rk_live / 线上 endpoint 的 whsec;pk_live 仅前端用 Stripe.js 时需要)。
2. 替换生产环境变量,**代码零改动**。
3. 所有者确认 live account 里已按同样 lookup_key 建好商品(STRIPE-SETUP.md 第 5 节)。
4. 上线后用真实小额支付跑一遍验收清单第 4、6 项,然后退款。
