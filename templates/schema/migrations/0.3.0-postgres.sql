-- stripe-billing-kit 0.2.x → 0.3.0 迁移（Postgres）。可重复执行。
-- 新增：购买记录的 metadata/状态/PaymentIntent/额度账本列；webhook 事件两阶段状态列。
-- 现有数据：旧购买记录 status 默认 paid；旧 billing_events 行默认 processed（视为已处理，不会被重新认领）。

ALTER TABLE billing_purchases ADD COLUMN IF NOT EXISTS metadata          JSONB   NOT NULL DEFAULT '{}';
ALTER TABLE billing_purchases ADD COLUMN IF NOT EXISTS status            TEXT    NOT NULL DEFAULT 'paid';
ALTER TABLE billing_purchases ADD COLUMN IF NOT EXISTS payment_intent_id TEXT;
ALTER TABLE billing_purchases ADD COLUMN IF NOT EXISTS quantity          INTEGER NOT NULL DEFAULT 1;
ALTER TABLE billing_purchases ADD COLUMN IF NOT EXISTS credits_total     INTEGER NOT NULL DEFAULT 0;
ALTER TABLE billing_purchases ADD COLUMN IF NOT EXISTS credits_used      INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_billing_purchases_pi ON billing_purchases(payment_intent_id);

ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS status     TEXT NOT NULL DEFAULT 'processed';
ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;

-- 旧版额度包购买没有 credits_total：按套餐点数 × 数量回填后再让额度生效（把 1000 / 示例套餐 key 换成你的配置）。
-- 旧版无法得知已消耗点数，通常为 0；如你在自己表里记过消耗，请据实回填 credits_used。
-- UPDATE billing_purchases SET credits_total = 1000 WHERE plan_key = 'credits_1000' AND credits_total = 0;
