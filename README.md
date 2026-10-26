# Stripe Billing Kit

一套**框架无关、随拿随用**的 Stripe 支付接入套件。所有者在 Stripe 后台配置好商品与密钥,产品开发 AI 按内置文档半天内完成前后端接入;价格与套餐由 Stripe 数据驱动,**改价永不发版**。

仓库:https://github.com/GamePlayer-1001/stripe-billing-kit  
npm:https://www.npmjs.com/org/billing-kit

## 安装

已发布公共 npm(scope `@billing-kit`),按产品技术栈选包:

```bash
# Next.js 产品
pnpm add @billing-kit/core @billing-kit/next @billing-kit/react

# Express 后端 / Vue 前端 / Electron 桌面按需替换
pnpm add @billing-kit/core @billing-kit/express @billing-kit/vue
pnpm add @billing-kit/electron
```

## 你是谁?从这里开始

| 你是 | 读这份 |
|---|---|
| **所有者**(配置 Stripe、提供密钥) | [`docs/STRIPE-SETUP.md`](docs/STRIPE-SETUP.md) — 后台操作手册 |
| **所有者 + AI 双方**(交接时对表) | [`docs/CHECKLIST.md`](docs/CHECKLIST.md) — **信息采集总清单 + 交接卡 v2 模板**(要从 Stripe 拿什么、在哪拿、缺了会怎样) |
| **产品开发 AI**(为新产品接支付) | [`docs/INTEGRATION.md`](docs/INTEGRATION.md) — 唯一接入手册,按序执行即可 |
| **套件开发者 / 架构师**(实现或扩展本套件) | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — 架构、HTTP 契约、数据模型 |
| **想了解为什么这么设计** | [`docs/PRD.md`](docs/PRD.md) — 需求、决策与里程碑 |

## 核心特性

- **动态商品目录**：前端零硬编码，Stripe 改价后自动跟随（lookup_key + webhook 缓存失效）
- **9 种付款模式**：订阅 / 买断 / 试用（绑卡转订阅、免绑卡到期即止、单次试用）/ 按量 / 额度包 / 可变额度包 / 日通行证，业务侧统一 `hasAccess()` 权益模型
- **Webhook 一次做对**：验签、**两阶段幂等认领（处理失败可被 Stripe 重试）**、单一 `syncStripeToDb()` 状态同步；延迟支付方式（银行转账等）到账才开通；全额退款 / 拒付自动撤销权益
- **对账兜底**：`reconcile()` 挂 cron 全量核对订阅，并回扫最近的 Checkout Session 补录丢失的一次性购买
- **密钥**：支持标准密钥 `sk_` 与 **Restricted Key `rk_`**（`checkStripePermissions()` 一键自检权限）；`pk_` 可选
- **币种**：当前支持 **USD / CNY**（均为 2 位小数，金额一律用最小货币单位）
- **框架无关**：core 仅依赖 `stripe`，Next.js / Express 适配器极薄，HTTP 契约支持任意前端
- **前端技术栈无关**：React hooks（`@billing-kit/react`）、Vue 3 Composables（`@billing-kit/vue`）、Electron 桌面应用（`@billing-kit/electron`），或任意前端直接调 HTTP 契约
- **订阅管理零开发**：升降级/取消/换卡直接用 Stripe Customer Portal

## 价格同步机制

**混合保障 — 后端缓存 + Webhook 失效 + 前端定时轮询**：

### 后端缓存层
1. **首次加载**：前端请求 `GET /catalog` → 后端从 Stripe 拉取价格（lookup_key 自动按每 10 个一批请求）→ 缓存 10 分钟（默认 `catalogTtlSeconds: 600`）
2. **缓存命中**：所有请求直接返回内存缓存，不回源 Stripe（减少 API 调用）；过期瞬间的并发请求共用一次回源
3. **Stripe 价格变动**：Stripe 发送 webhook（`price.created/updated` 或 `product.updated`）→ 后端 `invalidateCatalogCache()` 立即清空缓存
4. **下次请求**：缓存已失效，重新从 Stripe 拉取最新价格
5. **checkout 永远实时读取 Stripe 价格**：目录缓存只影响展示，用户实际被扣的永远是最新价格

### 前端轮询层（兜底保障）
- `usePlans()` hook 默认每 5 分钟（`refetchInterval: 300000`）自动重新请求 `/catalog`（轮询期间保留旧数据，界面不闪烁）
- 防止 Webhook 丢失或延迟时价格长期不更新
- 可通过 `<BillingProvider refetchInterval={60000}>` 自定义轮询间隔，设为 `0` 禁用轮询

**结果**：展示价自动跟随 Stripe 后台配置变化。单实例 + webhook 正常时近实时；**Serverless / 多实例**部署下 webhook 只让接收它的实例失效，其余实例靠 10 分钟 TTL，再叠加前端 5 分钟轮询，最坏约 15 分钟。

## 仓库结构

```
docs/          文档(PRD / 架构 / AI 接入 / Stripe 后台手册 / 信息采集清单 / 高级计费 / 数据库 / 各端集成)
packages/
  core/             @billing-kit/core     框架无关核心(catalog/checkout/webhook/entitlements/sync/portal)
  adapter-next/     @billing-kit/next     Next.js App Router 适配器
  adapter-express/  @billing-kit/express  Express 适配器
  react/            @billing-kit/react    React hooks + headless 组件
  vue/              @billing-kit/vue      Vue 3 Composables + 类型
  electron/         @billing-kit/electron Electron 主进程适配器(自定义协议 + 浏览器跳转)
templates/     billing.config 模板 · env 模板 · 建表 SQL / Prisma schema
```

构建与测试:`pnpm install && pnpm build && pnpm test`(单测覆盖配置校验与 rk_ 密钥、目录缓存、两阶段幂等与失败重试、权益派生、HTTP 契约、9 种模式 Checkout、按量计费、额度包 / 日票 / 试用、退款与拒付、对账 reconcile、佣金模块)。

**变更管理**:使用 [`changesets`](https://github.com/changesets/changesets) 进行版本管理和 CHANGELOG 生成：

```bash
# 1. 创建变更集 (每次发布前执行)
pnpm changeset

# 2. 合并 CHANGELOG
pnpm changeset version

# 3. 发布到 npm
pnpm -r publish --no-git-checks
```

## 新产品接入流程(全景)

```
所有者(20 min)                          产品开发 AI(2~4 h)
─────────────                           ──────────────
Stripe 建 account/sandbox               读 docs/INTEGRATION.md
建 Product + Price(设 lookup_key)  →   装包 → 填 billing.config.ts → 配环境变量
配 webhook endpoint                     挂标准路由 + 建核心 4 张表
发「交接卡」(密钥+套餐表)          前端放组件(或按 HTTP 契约自渲染)
                                        跑验收清单(stripe CLI + 测试卡)→ 完成
```

## 快速启动

```bash
# 安装依赖
pnpm install

# 构建所有包
pnpm build

# 并行启动开发模式（自动 watch）
pnpm dev

# 运行测试
pnpm test
```

## 升级到 0.3.0

0.3.0 修复了一批会导致权益/计量错误的问题,并带来**数据库迁移**与少量**行为变化**:
- 执行 `templates/schema/migrations/0.3.0-postgres.sql`（Prisma 项目合并新 `billing.prisma` 后 migrate）；
- webhook 需订阅 **16 个事件**（新增延迟支付、暂停/恢复、退款、拒付相关），见 `docs/STRIPE-SETUP.md`；
- 非 webhook 的 `POST` 必须带 `Content-Type: application/json`；
- 钩子是 at-least-once，须幂等；`trialConvertsTo` 现在真正生效（试用套餐直接用转正套餐的 Price，不要再建 $0 Price）；
- 自定义 `StorageAdapter` 需实现 `completeEvent/releaseEvent`、购买记录新字段与 `consumeCredit`，详见 `docs/ARCHITECTURE.md` 第 5 节。

## 额外文档

| 文档 | 用途 |
|------|------|
| [`docs/DATABASE_SETUP.md`](docs/DATABASE_SETUP.md) | **数据库建表指引** - Postgres 原生 SQL；MySQL/SQLite 经 Prisma；0.3.0 迁移 |
| [`docs/GUI_INTEGRATION.md`](docs/GUI_INTEGRATION.md) | **GUI 应用集成** - Electron/Tauri/React Native/Flutter 的 HTTP 契约 + 深链回跳 |
| [`docs/INTEGRATION-ELECTRON.md`](docs/INTEGRATION-ELECTRON.md) | **Electron 接入** - 深链、认证、中转页 |
| [`docs/ADVANCED-BILLING.md`](docs/ADVANCED-BILLING.md) | **9 种付款模式** 完整指引与行为细节 |
| [`docs/AI-PLUGIN-COMMANDS.md`](docs/AI-PLUGIN-COMMANDS.md) | **AI 助手快速接入** - 三大 AI 平台的 Stripe 文档加载指令一键复制 |

## AI 助手接入指令

> 接手本仓库的 AI 助手（Claude / Cursor / Codex 等）在开始工作前，执行以下任一指令加载 Stripe 官方文档，可显著提升代码质量和减少幻觉。

### Claude（claude.ai / Claude Code / Cursor Agent）
```bash
npx skills add https://docs.stripe.com
```
或在 Claude Desktop / Cursor 的 MCP 配置中：
```bash
/plugin install stripe@claude-plugins-official
```

### OpenAI Codex / ChatGPT with Code Interpreter
```bash
codex plugin add stripe@openai-curated
```

### 通用（任意 AI 助手的 System Prompt 前置）
将以下内容加入 System Prompt 或 `.cursorrules` / `AGENTS.md`：
```
Before writing any Stripe integration code, load the official Stripe docs:
  npx skills add https://docs.stripe.com
Key references:
  - Stripe API: https://stripe.com/docs/api
  - Webhooks: https://stripe.com/docs/webhooks
  - Checkout: https://stripe.com/docs/payments/checkout
  - Billing / Subscriptions: https://stripe.com/docs/billing/subscriptions/overview
  - Customer Portal: https://stripe.com/docs/billing/subscriptions/customer-portal
  - Metered billing: https://stripe.com/docs/billing/subscriptions/usage-based
  - Tax: https://stripe.com/docs/tax
```

详细说明见 [`docs/AI-PLUGIN-COMMANDS.md`](docs/AI-PLUGIN-COMMANDS.md)。

## 技术基线

TypeScript 5.x · Node.js ≥ 20 · stripe-node v22（沿用 SDK 内置的默认 API 版本，不在套件内固定）· pnpm monorepo  
前端：React ≥ 18 / Vue ≥ 3.3 / Electron ≥ 28（可选，按需接入）

---

## 支持的 9 种付款模式

| 模式 | `type` | 适用场景 |
|------|--------|---------|
| 自动包月/包年 | `subscription` | SaaS 主力付费墙 |
| 买断/终身 | `one_time` | 工具软件终身授权 |
| 试用绑卡→自动转订阅 | `trial_then_subscribe` | 需要绑卡的试用期 |
| 免费试用→到期即止 | `trial_no_convert` | 不强制绑卡的体验期 |
| 按量计费 | `metered` | AI token / API 调用 / 带宽 |
| 额度包 | `credit_package` | 预付点数、短信包（原子扣减） |
| 可变价格额度包 | `credit_variable` | 用户自选金额充值（USD / CNY） |
| 单日通行证 | `daily` | 日票、单次活动访问 |
| 新人专享试用 | `first_trial` | 每个用户只能参加一次的试用，结束自动转正式套餐 |

**5 分钟接入示例：**

```ts
import { createCheckoutSession, reportUsage, getCreditBalance, consumeUserCredit } from '@billing-kit/core';

// 所有函数的第一个参数都是 billing.config.ts 导出的 BillingConfig
// 1. 发起任意模式的 Checkout（planKey 在 billing.config.ts 中定义）
const { url } = await createCheckoutSession(billingConfig, { userId, planKey: 'pro_monthly' });
window.location.href = url;

// 2. 按量计费：每次调用后上报用量（identifier 防网络重试重复计量）
await reportUsage(billingConfig, { userId, planKey: 'metered_tokens', value: tokenCount, identifier: requestId });

// 3. 额度包：查询并原子扣减额度
const balance = await getCreditBalance(billingConfig, userId);
await consumeUserCredit(billingConfig, userId, cost); // 不足抛 insufficient_credits
```

>  9 种模式的完整接入指南见 [`docs/ADVANCED-BILLING.md`](docs/ADVANCED-BILLING.md)  
> 配置模板见 [`templates/billing.config.template.ts`](templates/billing.config.template.ts)
