-- stripe-billing-kit 0.2.x → 0.3.0 迁移（MySQL 8.0+）。
-- 注意：MySQL 的 ALTER TABLE 不支持 ADD COLUMN IF NOT EXISTS（MariaDB 支持），请只执行一次。
-- 使用 Prisma 的项目直接合并 billing.prisma 后 prisma migrate dev 即可，无需手写本文件。

ALTER TABLE billing_purchases
  ADD COLUMN metadata          JSON         NOT NULL DEFAULT (JSON_OBJECT()),
  ADD COLUMN status            VARCHAR(16)  NOT NULL DEFAULT 'paid',
  ADD COLUMN payment_intent_id VARCHAR(255) NULL,
  ADD COLUMN quantity          INT          NOT NULL DEFAULT 1,
  ADD COLUMN credits_total     INT          NOT NULL DEFAULT 0,
  ADD COLUMN credits_used      INT          NOT NULL DEFAULT 0,
  ADD KEY idx_billing_purchases_pi (payment_intent_id);

ALTER TABLE billing_events
  ADD COLUMN status     VARCHAR(16) NOT NULL DEFAULT 'processed',
  ADD COLUMN claimed_at DATETIME(3) NULL;
