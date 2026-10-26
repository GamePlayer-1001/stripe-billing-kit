# 数据库建表指引(AI 可执行)

## 概述
Billing Kit 的**核心**需要 **4 张表**存储用户映射、订阅副本、一次性购买记录和 webhook 事件;这 4 张表使用 `billing_` 前缀,与产品业务表隔离。
启用**佣金模块**(可选)再多 **8 张表**(`referral_codes` / `referral_relationships` / `commission_rules` / `commissions` / `audit_queue_items` / `configuration_versions` / `payouts` / `commission_jobs`)——这 8 张**没有** `billing_` 前缀,与产品已有表重名时见文末「佣金表重名」。

**适配器支持范围**(决定你该用哪份 SQL):

| 数据库 | 使用方式 |
|---|---|
| PostgreSQL | 内置 `pgStorage(pool)`(原生 SQL),执行 `templates/schema/billing.sql` |
| MySQL / MariaDB / SQLite / 其它 Prisma 支持的库 | 内置 `prismaStorage(prisma)`:把 `templates/schema/billing.prisma` 合并进你的 `schema.prisma`,`prisma migrate dev` 由 Prisma 按你的 provider 生成 DDL。**没有**原生 MySQL / SQLite SQL 适配器 |
| 其它 | 自行实现 `StorageAdapter`(见 ARCHITECTURE.md 第 5 节;额度包必须实现 `consumeCredit`) |

`templates/schema/mysql.sql` 是给 DBA 参考的等价 DDL(配合 Prisma on MySQL 使用)。

---

## 1. PostgreSQL(推荐)

```bash
psql -U postgres -d your_database -f templates/schema/billing.sql
```

核心 4 张表:

| 表名 | 用途 | 关键字段 |
|---|---|---|
| `billing_customers` | user_id ↔ Stripe customer 映射 | `user_id`(PK)、`stripe_customer_id`(UNIQUE) |
| `billing_subscriptions` | 订阅状态副本(`syncStripeToDb` 写入) | `status`、`current_period_end`、`plan_key`、`raw`(完整订阅对象) |
| `billing_purchases` | 一次性购买(买断 / 额度包 / 日通行证 / 可变额度包) | `purchased_at`(日通行证起点)、`metadata`、`status`(paid/refunded/disputed)、`payment_intent_id`(退款回查)、`credits_total/credits_used`(额度账本) |
| `billing_events` | webhook 幂等 / 两阶段状态 | `stripe_event_id`(PK)、`status`(processing/processed)、`claimed_at`(租约) |

> **金额均为最小货币单位**(USD 美分 / CNY 分)。

### 验证
```sql
SELECT table_name FROM information_schema.tables
WHERE table_schema = 'public' AND table_name LIKE 'billing_%';
-- 预期:billing_customers / billing_subscriptions / billing_purchases / billing_events
```

---

## 2. Prisma(含 MySQL / SQLite)

将 `templates/schema/billing.prisma` 的内容合并到项目的 `prisma/schema.prisma`,然后:

```bash
npx prisma migrate dev --name add_billing_tables
```

```ts
import { prismaStorage } from '@billing-kit/core/storage/prisma';
const storage = prismaStorage(prisma);
```

---

## 3. 从 0.2.x 升级到 0.3.0

0.3.0 给 `billing_purchases` 增加了 `metadata / status / payment_intent_id / quantity / credits_total / credits_used`,给 `billing_events` 增加了 `status / claimed_at`。

| 方式 | 操作 |
|---|---|
| Postgres | 执行 `templates/schema/migrations/0.3.0-postgres.sql`(可重复执行) |
| MySQL(原生 DDL) | 执行 `templates/schema/migrations/0.3.0-mysql.sql`(只执行一次) |
| Prisma | 合并新的 `billing.prisma` 后 `prisma migrate dev` |

- 旧数据兼容:旧购买记录 `status` 默认 `paid`;旧 `billing_events` 行默认 `processed`。
- **旧版额度包购买**没有 `credits_total`,升级后其剩余额度为 0。按迁移文件末尾注释的 `UPDATE` 模板,把 `credits_total` 回填为「套餐点数 × 数量」,并据实回填 `credits_used`。
- 旧版 `daily` 通行证:`purchased_at` 一直有值,升级后自动按 `metadata.dailyDays`(缺省 1 天)计算有效期;旧记录没有 `dailyDays`,会按 1 天计。

---

## 佣金表重名

佣金模块的 8 张表名较通用(`payouts`、`commissions` …)。若与你的业务表冲突:

- **Postgres 直连**:建表时给 8 张表统一加前缀(如 `billing_`),代码里 `pgCommissionStorage(pool, { tablePrefix: 'billing_' })`。
- **Prisma**:改 `model` 名,保留/调整 `@@map("…")` 即可。

---

## AI 助手执行流程建议

1. 读取产品数据库类型(`DATABASE_URL` 或 `prisma/schema.prisma` 的 `provider`)。
2. Postgres 直连 → 执行 `billing.sql`;其它 → 走 Prisma 合并 + migrate。
3. 执行验证 SQL,确认 4 张核心表(+ 启用佣金时 8 张)存在。
