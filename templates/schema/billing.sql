-- Stripe Billing Kit 建表模板(Postgres)
-- 4 张表全部以 billing_ 前缀隔离,不与产品业务表冲突。

CREATE TABLE IF NOT EXISTS billing_customers (
  user_id            TEXT PRIMARY KEY,
  stripe_customer_id TEXT UNIQUE NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS billing_subscriptions (
  stripe_subscription_id TEXT PRIMARY KEY,
  user_id                TEXT NOT NULL REFERENCES billing_customers(user_id),
  plan_key               TEXT NOT NULL,
  status                 TEXT NOT NULL,
  current_period_end     TIMESTAMPTZ,
  cancel_at_period_end   BOOLEAN NOT NULL DEFAULT false,
  raw                    JSONB NOT NULL,
  synced_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_billing_subs_user ON billing_subscriptions(user_id, status);

-- 一次性购买(买断 / 额度包 / 日通行证 / 可变额度包)。
-- purchased_at 是 daily 有效期的起点;credits_total/credits_used 是额度包的原子扣减账本;
-- payment_intent_id 供退款 / 争议事件回查并撤销权益。金额为最小货币单位(USD 美分 / CNY 分)。
CREATE TABLE IF NOT EXISTS billing_purchases (
  stripe_session_id TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL,
  plan_key          TEXT NOT NULL,
  amount_total      INTEGER NOT NULL,
  currency          TEXT NOT NULL,
  purchased_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  metadata          JSONB NOT NULL DEFAULT '{}',
  status            TEXT NOT NULL DEFAULT 'paid',      -- paid / refunded / disputed
  payment_intent_id TEXT,
  quantity          INTEGER NOT NULL DEFAULT 1,
  credits_total     INTEGER NOT NULL DEFAULT 0,
  credits_used      INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT chk_billing_credits CHECK (credits_used >= 0 AND credits_used <= credits_total)
);
CREATE INDEX IF NOT EXISTS idx_billing_purchases_user ON billing_purchases(user_id);
CREATE INDEX IF NOT EXISTS idx_billing_purchases_pi ON billing_purchases(payment_intent_id);

-- webhook 幂等表:event.id 唯一约束是防重复处理的原子锁。
-- 两阶段:认领(status=processing)→ 成功后 processed;处理失败则删除认领,Stripe 重试才能重新进入;
-- processing 超过 webhookLeaseSeconds(默认 300s)仍未完成(进程崩溃)的事件允许被重新认领。
-- 佣金阶段使用独立的认领键 `<event.id>#commission`。
CREATE TABLE IF NOT EXISTS billing_events (
  stripe_event_id TEXT PRIMARY KEY,
  type            TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'processed',   -- processing / processed
  claimed_at      TIMESTAMPTZ,
  processed_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ══════════════════════════════════════════════════════
-- 佣金模块（可选:未启用 commission 时无需建以下 8 张表）
-- 表名与产品业务表冲突时:pgCommissionStorage(db, { tablePrefix: 'billing_' }) 并把下面的表名加同样前缀
-- 适配 pgCommissionStorage,详见 docs/COMMISSION-SYSTEM-SPEC.md 4.2
-- ══════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS referral_codes (
  id              TEXT PRIMARY KEY,
  code            TEXT NOT NULL UNIQUE,
  user_id         TEXT NOT NULL UNIQUE,
  is_active       BOOLEAN NOT NULL DEFAULT true,
  total_invites   INTEGER NOT NULL DEFAULT 0,
  converted_count INTEGER NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS referral_relationships (
  id               TEXT PRIMARY KEY,
  referrer_user_id TEXT NOT NULL,
  referee_user_id  TEXT NOT NULL,
  original_code    TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'PENDING',  -- PENDING/ACTIVE/EXPIRED/TERMINATED
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  activated_at     TIMESTAMPTZ,
  metadata         JSONB,
  CONSTRAINT uq_referral_relationship UNIQUE (referrer_user_id, referee_user_id)
);
CREATE INDEX IF NOT EXISTS idx_relationships_referee ON referral_relationships(referee_user_id, status);

CREATE TABLE IF NOT EXISTS commission_rules (
  id                          TEXT PRIMARY KEY,
  program_id                  TEXT NOT NULL,
  plan_key                    TEXT,                  -- NULL = 全局适用
  trigger_scope               TEXT NOT NULL DEFAULT 'FIRST_PAYMENT',
  tier_level                  INTEGER,               -- NULL = 所有层级
  components                  JSONB NOT NULL,        -- RewardComponent[] 组件数组
  commission_base             TEXT NOT NULL DEFAULT 'NET_BASED',
  platform_fee_handling_mode  TEXT NOT NULL DEFAULT 'CONSUMED_BY_PLATFORM',
  hold_period_days            INTEGER NOT NULL DEFAULT 30,
  auto_approve_under_cents    INTEGER,
  require_review_over_cents   INTEGER,
  is_active                   BOOLEAN NOT NULL DEFAULT true,
  priority                    INTEGER NOT NULL DEFAULT 0,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_commission_rules_program ON commission_rules(program_id, is_active);

-- 幂等键 (order_id, referrer_user_id, tier_level):webhook 重放/并发投递时数据库层拦截重复计佣
CREATE TABLE IF NOT EXISTS commissions (
  id               TEXT PRIMARY KEY,
  referrer_user_id TEXT NOT NULL,
  order_id         TEXT NOT NULL,
  plan_key         TEXT NOT NULL,
  amount           INTEGER NOT NULL,               -- 现金佣金合计(cents)
  currency         TEXT NOT NULL,
  rate_breakdown   JSONB,                          -- 组件计算明细快照（审计回溯）
  grant_status     TEXT NOT NULL DEFAULT 'NOT_APPLICABLE',
  tier_level       INTEGER NOT NULL DEFAULT 1,
  status           TEXT NOT NULL DEFAULT 'PENDING',
  review_status    TEXT NOT NULL DEFAULT 'AUTO_APPROVED',
  valid_until      TIMESTAMPTZ NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_commission UNIQUE (order_id, referrer_user_id, tier_level)
);
CREATE INDEX IF NOT EXISTS idx_commissions_referrer ON commissions(referrer_user_id, status);

-- 人工审核队列(7.1 Level 2):commission_id 唯一,重复入队由 ON CONFLICT 拦截
CREATE TABLE IF NOT EXISTS audit_queue_items (
  id            TEXT PRIMARY KEY,
  commission_id TEXT NOT NULL UNIQUE,
  reason        TEXT NOT NULL,                     -- HIGH_AMOUNT / RAPID_GROWTH / SAME_DEVICE / ...
  risk_score    INTEGER NOT NULL DEFAULT 0,        -- 0-100
  risk_factors  JSONB,                             -- ["high_amount", "temp_email"]
  status        TEXT NOT NULL DEFAULT 'PENDING',   -- PENDING / IN_PROGRESS / APPROVED / REJECTED / ESCALATED
  assigned_to   TEXT,
  reviewed_at   TIMESTAMPTZ,
  review_notes  TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_queue_status ON audit_queue_items(status, risk_score DESC);

-- 配置版本快照(8.2 版本控制):(program_id, version_number) 唯一,快照 = 当时生效规则集
CREATE TABLE IF NOT EXISTS configuration_versions (
  id             TEXT PRIMARY KEY,
  program_id     TEXT NOT NULL,
  version_number INTEGER NOT NULL,
  snapshot       JSONB NOT NULL,                 -- { rules: CommissionRuleRow[] }
  notes          TEXT,
  created_by     TEXT,                           -- 操作管理员 ID
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  activated_at   TIMESTAMPTZ,
  is_latest      BOOLEAN NOT NULL DEFAULT false, -- 当前生效版本(同一 program 至多一个 true)
  CONSTRAINT uq_config_version UNIQUE (program_id, version_number)
);
CREATE INDEX IF NOT EXISTS idx_config_versions_program ON configuration_versions(program_id);

-- 打款记录(4.1 Payout):付佣腿唯一事实来源;idempotency_key 唯一 = Layer 4 防重复打款
CREATE TABLE IF NOT EXISTS payouts (
  id                      TEXT PRIMARY KEY,
  referrer_user_id        TEXT NOT NULL,
  commission_ids          JSONB NOT NULL,               -- 本次打款覆盖的佣金 ID 列表(批量结算)
  amount                  INTEGER NOT NULL,             -- cents(各佣金之和)
  currency                TEXT NOT NULL,
  fee_amount              INTEGER NOT NULL DEFAULT 0,   -- 通道手续费(如 PayPal $0.25/笔)
  provider                TEXT NOT NULL,                -- STRIPE_CONNECT / PAYPAL / MANUAL
  provider_transaction_id TEXT,                         -- 通道侧流水号(对账主键)
  idempotency_key         TEXT NOT NULL UNIQUE,         -- = payout.id,防重复打款
  status                  TEXT NOT NULL DEFAULT 'CREATED',  -- CREATED/PROCESSING/SUCCEEDED/FAILED/UNCLAIMED/RETURNED
  failure_reason          TEXT,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at            TIMESTAMPTZ,
  settled_at              TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_payouts_referrer ON payouts(referrer_user_id);
CREATE INDEX IF NOT EXISTS idx_payouts_status ON payouts(status);
CREATE INDEX IF NOT EXISTS idx_payouts_provider_txn ON payouts(provider, provider_transaction_id);

-- Outbox 异步任务(5.4.2 webhook 快速响应):event_id 唯一,失败指数退避重试
CREATE TABLE IF NOT EXISTS commission_jobs (
  id          TEXT PRIMARY KEY,
  event_id    TEXT NOT NULL UNIQUE,               -- Stripe event.id,与 claimEvent 联动
  job_type    TEXT NOT NULL,                      -- CALC_COMMISSION / CLAWBACK / GRANT_PRODUCT / PAYOUT
  payload     JSONB NOT NULL,
  status      TEXT NOT NULL DEFAULT 'PENDING',    -- PENDING / RUNNING / DONE / DEAD
  attempts    INTEGER NOT NULL DEFAULT 0,
  next_run_at TIMESTAMPTZ NOT NULL DEFAULT now(), -- 指数退避重试
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_commission_jobs_due ON commission_jobs(status, next_run_at);
