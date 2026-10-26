import type { PgLike } from '../storage/pg.js';
import type {
  AuditQueueItemRow,
  CommissionJobRow,
  CommissionRow,
  CommissionRuleRow,
  CommissionStorage,
  ConfigVersionRow,
  PayoutRow,
  ReferralCodeRow,
  ReferralRelationshipRow,
  ReferralStatsRow,
} from './types.js';

/** 行映射:snake_case → camelCase(jsonb 列 pg 已自动反序列化) */
function toCodeRow(r: any): ReferralCodeRow {
  return {
    id: r.id,
    code: r.code,
    userId: r.user_id,
    isActive: r.is_active,
    totalInvites: r.total_invites,
    convertedCount: r.converted_count,
    createdAt: new Date(r.created_at),
  };
}

function toRelationshipRow(r: any): ReferralRelationshipRow {
  return {
    id: r.id,
    referrerUserId: r.referrer_user_id,
    refereeUserId: r.referee_user_id,
    originalCode: r.original_code,
    status: r.status,
    createdAt: new Date(r.created_at),
    activatedAt: r.activated_at ? new Date(r.activated_at) : null,
    metadata: r.metadata ?? undefined,
  };
}

function toCommissionRow(r: any): CommissionRow {
  return {
    id: r.id,
    referrerUserId: r.referrer_user_id,
    orderId: r.order_id,
    planKey: r.plan_key,
    amount: r.amount,
    currency: r.currency,
    rateBreakdown: r.rate_breakdown ?? [],
    grantStatus: r.grant_status,
    tierLevel: r.tier_level,
    status: r.status,
    reviewStatus: r.review_status,
    validUntil: new Date(r.valid_until),
    createdAt: new Date(r.created_at),
  };
}

function toAuditRow(r: any): AuditQueueItemRow {
  return {
    id: r.id,
    commissionId: r.commission_id,
    reason: r.reason,
    riskScore: r.risk_score,
    riskFactors: r.risk_factors ?? [],
    status: r.status,
    assignedTo: r.assigned_to ?? null,
    reviewedAt: r.reviewed_at ? new Date(r.reviewed_at) : null,
    reviewNotes: r.review_notes ?? null,
    createdAt: new Date(r.created_at),
  };
}

function toVersionRow(r: any): ConfigVersionRow {
  return {
    id: r.id,
    programId: r.program_id,
    versionNumber: r.version_number,
    snapshot: r.snapshot ?? { rules: [] },
    notes: r.notes ?? null,
    createdBy: r.created_by ?? null,
    createdAt: new Date(r.created_at),
    activatedAt: r.activated_at ? new Date(r.activated_at) : null,
    isLatest: r.is_latest,
  };
}

function toPayoutRow(r: any): PayoutRow {
  return {
    id: r.id,
    referrerUserId: r.referrer_user_id,
    commissionIds: r.commission_ids ?? [],
    amount: r.amount,
    currency: r.currency,
    feeAmount: r.fee_amount,
    provider: r.provider,
    providerTransactionId: r.provider_transaction_id ?? null,
    idempotencyKey: r.idempotency_key,
    status: r.status,
    failureReason: r.failure_reason ?? null,
    createdAt: new Date(r.created_at),
    processedAt: r.processed_at ? new Date(r.processed_at) : null,
    settledAt: r.settled_at ? new Date(r.settled_at) : null,
  };
}

function toJobRow(r: any): CommissionJobRow {
  return {
    id: r.id,
    eventId: r.event_id,
    jobType: r.job_type,
    payload: r.payload ?? {},
    status: r.status,
    attempts: r.attempts,
    nextRunAt: new Date(r.next_run_at),
    createdAt: new Date(r.created_at),
  };
}

function toRuleRow(r: any): CommissionRuleRow {
  return {
    id: r.id,
    programId: r.program_id,
    planKey: r.plan_key,
    triggerScope: r.trigger_scope,
    tierLevel: r.tier_level,
    components: r.components,
    commissionBase: r.commission_base,
    platformFeeHandlingMode: r.platform_fee_handling_mode,
    holdPeriodDays: r.hold_period_days,
    autoApproveUnderCents: r.auto_approve_under_cents,
    requireReviewOverCents: r.require_review_over_cents,
    isActive: r.is_active,
    priority: r.priority,
  };
}

/** 佣金模块使用的 8 张表(默认无前缀)。与产品业务表重名时用 tablePrefix 隔离 */
const COMMISSION_TABLES = [
  'referral_codes',
  'referral_relationships',
  'commission_rules',
  'commissions',
  'audit_queue_items',
  'configuration_versions',
  'payouts',
  'commission_jobs',
] as const;

export interface PgCommissionStorageOptions {
  /**
   * 表名前缀,如 'billing_' → billing_commissions / billing_payouts …(需在建表 SQL 里使用同样的前缀)。
   * 默认空:沿用 templates/schema/billing.sql 的原表名。
   */
  tablePrefix?: string;
}

/** 给 SQL 里的佣金表名统一加前缀(按词边界替换,不会误伤 commission_id / commission_ids 等列名) */
export function withTablePrefix(db: PgLike, prefix: string): PgLike {
  if (!prefix) return db;
  if (!/^[a-z_][a-z0-9_]*$/i.test(prefix)) throw new Error(`非法的 tablePrefix: ${prefix}`);
  const re = new RegExp(`\\b(${COMMISSION_TABLES.join('|')})\\b`, 'g');
  return { query: (text, values) => db.query(text.replace(re, `${prefix}$1`), values) };
}

/**
 * Postgres 佣金存储实现。建表 SQL 见 templates/schema/billing.sql 佣金部分。
 * 幂等关键点:insertCommission 用 ON CONFLICT (order_id, referrer_user_id, tier_level)
 * DO NOTHING 在数据库层拦截重复计佣(webhook 重放/并发投递)。
 */
export function pgCommissionStorage(rawDb: PgLike, options?: PgCommissionStorageOptions): CommissionStorage {
  const db = withTablePrefix(rawDb, options?.tablePrefix ?? '');
  return {
    async getReferralCodeByCode(code) {
      const { rows } = await db.query(
        'SELECT id, code, user_id, is_active, total_invites, converted_count, created_at FROM referral_codes WHERE code = $1',
        [code],
      );
      const row = rows[0];
      return row ? toCodeRow(row) : null;
    },

    async getReferralCodeByUserId(userId) {
      const { rows } = await db.query(
        'SELECT id, code, user_id, is_active, total_invites, converted_count, created_at FROM referral_codes WHERE user_id = $1',
        [userId],
      );
      const row = rows[0];
      return row ? toCodeRow(row) : null;
    },

    async insertReferralCode(row) {
      await db.query(
        `INSERT INTO referral_codes (id, code, user_id, is_active, total_invites, converted_count, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [row.id, row.code, row.userId, row.isActive, row.totalInvites, row.convertedCount, row.createdAt],
      );
    },

    async setReferralCodeActive(code, isActive) {
      await db.query('UPDATE referral_codes SET is_active = $2, updated_at = now() WHERE code = $1', [
        code,
        isActive,
      ]);
    },

    async incrementCodeStats(code, field) {
      // 列名白名单映射,禁止拼接外部输入
      const column = field === 'totalInvites' ? 'total_invites' : 'converted_count';
      await db.query(
        `UPDATE referral_codes SET ${column} = ${column} + 1, updated_at = now() WHERE code = $1`,
        [code],
      );
    },

    async getActiveReferrer(refereeUserId) {
      const { rows } = await db.query(
        `SELECT id, referrer_user_id, referee_user_id, original_code, status, created_at, activated_at, metadata
         FROM referral_relationships
         WHERE referee_user_id = $1 AND status IN ('PENDING', 'ACTIVE')
         ORDER BY created_at DESC LIMIT 1`,
        [refereeUserId],
      );
      const row = rows[0];
      return row ? toRelationshipRow(row) : null;
    },

    async insertRelationship(row) {
      await db.query(
        `INSERT INTO referral_relationships
           (id, referrer_user_id, referee_user_id, original_code, status, created_at, activated_at, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (referrer_user_id, referee_user_id) DO UPDATE SET
           id = EXCLUDED.id, original_code = EXCLUDED.original_code, status = EXCLUDED.status,
           created_at = EXCLUDED.created_at, activated_at = EXCLUDED.activated_at, metadata = EXCLUDED.metadata`,
        [
          row.id,
          row.referrerUserId,
          row.refereeUserId,
          row.originalCode,
          row.status,
          row.createdAt,
          row.activatedAt,
          row.metadata ? JSON.stringify(row.metadata) : null,
        ],
      );
    },

    async setRelationshipStatus(relationshipId, status, activatedAt) {
      await db.query(
        'UPDATE referral_relationships SET status = $2, activated_at = COALESCE($3, activated_at) WHERE id = $1',
        [relationshipId, status, activatedAt ?? null],
      );
    },

    async listActiveRules(programId) {
      const { rows } = await db.query(
        `SELECT id, program_id, plan_key, trigger_scope, tier_level, components, commission_base,
                platform_fee_handling_mode, hold_period_days, auto_approve_under_cents,
                require_review_over_cents, is_active, priority
         FROM commission_rules
         WHERE program_id = $1 AND is_active = true`,
        [programId],
      );
      return rows.map(toRuleRow);
    },

    async insertCommission(row) {
      const { rowCount } = await db.query(
        `INSERT INTO commissions
           (id, referrer_user_id, order_id, plan_key, amount, currency, rate_breakdown,
            grant_status, tier_level, status, review_status, valid_until, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (order_id, referrer_user_id, tier_level) DO NOTHING`,
        [
          row.id,
          row.referrerUserId,
          row.orderId,
          row.planKey,
          row.amount,
          row.currency,
          JSON.stringify(row.rateBreakdown),
          row.grantStatus,
          row.tierLevel,
          row.status,
          row.reviewStatus,
          row.validUntil,
          row.createdAt,
        ],
      );
      return (rowCount ?? 0) > 0;
    },

    async getCommissionById(commissionId) {
      const { rows } = await db.query(
        `SELECT id, referrer_user_id, order_id, plan_key, amount, currency, rate_breakdown,
                grant_status, tier_level, status, review_status, valid_until, created_at
         FROM commissions WHERE id = $1`,
        [commissionId],
      );
      const row = rows[0];
      return row ? toCommissionRow(row) : null;
    },

    async countMonthlyConversions(referrerUserId, monthStart) {
      // 转化 = 本月被激活(首付成功)的推荐关系;不是佣金行数(续费 / 多级 / 已退款行都不应重复计数)
      const { rows } = await db.query(
        `SELECT COUNT(*)::int AS count FROM referral_relationships
         WHERE referrer_user_id = $1 AND status = 'ACTIVE' AND activated_at >= $2`,
        [referrerUserId, monthStart],
      );
      return rows[0]?.count ?? 0;
    },

    async listCommissionsByOrder(orderId) {
      const { rows } = await db.query(
        `SELECT id, referrer_user_id, order_id, plan_key, amount, currency, rate_breakdown,
                grant_status, tier_level, status, review_status, valid_until, created_at
         FROM commissions WHERE order_id = $1`,
        [orderId],
      );
      return rows.map(toCommissionRow);
    },

    async listCommissionsByReferrer(referrerUserId, opts) {
      const limit = Math.min(Math.max(opts?.limit ?? 20, 1), 100);
      const offset = Math.max(opts?.offset ?? 0, 0);
      const { rows } = await db.query(
        `SELECT id, referrer_user_id, order_id, plan_key, amount, currency, rate_breakdown,
                grant_status, tier_level, status, review_status, valid_until, created_at
         FROM commissions WHERE referrer_user_id = $1
         ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
        [referrerUserId, limit, offset],
      );
      return rows.map(toCommissionRow);
    },

    async listCommissionsSince(since, opts) {
      const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 500);
      const offset = Math.max(opts?.offset ?? 0, 0);
      // 升序 + id 次序稳定排序,保证审计翻页不漏行
      const { rows } = await db.query(
        `SELECT id, referrer_user_id, order_id, plan_key, amount, currency, rate_breakdown,
                grant_status, tier_level, status, review_status, valid_until, created_at
         FROM commissions WHERE created_at >= $1
         ORDER BY created_at ASC, id ASC LIMIT $2 OFFSET $3`,
        [since, limit, offset],
      );
      return rows.map(toCommissionRow);
    },

    async setCommissionGrantStatus(commissionId, from, to) {
      const { rowCount } = await db.query(
        'UPDATE commissions SET grant_status = $3 WHERE id = $1 AND grant_status = ANY($2)',
        [commissionId, from, to],
      );
      return (rowCount ?? 0) > 0;
    },

    async markCommissionsRefunded(orderId) {
      // Layer 3 单向流转:带前置状态条件的条件更新,PAID 记录不受影响(需人工追回)
      const { rowCount } = await db.query(
        `UPDATE commissions SET status = 'REFUNDED'
         WHERE order_id = $1 AND status IN ('PENDING', 'APPROVED')`,
        [orderId],
      );
      return rowCount ?? 0;
    },

    async transitionCommissionStatus(commissionId, from, to) {
      // Layer 3 单向流转:WHERE status = ANY(前置状态) 的乐观并发控制
      const { rowCount } = await db.query(
        'UPDATE commissions SET status = $3 WHERE id = $1 AND status = ANY($2)',
        [commissionId, from, to],
      );
      return (rowCount ?? 0) > 0;
    },

    async insertAuditQueueItem(row) {
      // commission_id 唯一约束:重复入队静默跳过
      const { rowCount } = await db.query(
        `INSERT INTO audit_queue_items
           (id, commission_id, reason, risk_score, risk_factors, status, assigned_to, reviewed_at, review_notes, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (commission_id) DO NOTHING`,
        [
          row.id,
          row.commissionId,
          row.reason,
          row.riskScore,
          JSON.stringify(row.riskFactors),
          row.status,
          row.assignedTo,
          row.reviewedAt,
          row.reviewNotes,
          row.createdAt,
        ],
      );
      return (rowCount ?? 0) > 0;
    },

    async listAuditQueue(opts) {
      const limit = Math.min(Math.max(opts?.limit ?? 20, 1), 100);
      const offset = Math.max(opts?.offset ?? 0, 0);
      const where = opts?.status ? 'WHERE status = $3' : '';
      const values: unknown[] = [limit, offset];
      if (opts?.status) values.push(opts.status);
      const { rows } = await db.query(
        `SELECT id, commission_id, reason, risk_score, risk_factors, status,
                assigned_to, reviewed_at, review_notes, created_at
         FROM audit_queue_items ${where}
         ORDER BY risk_score DESC LIMIT $1 OFFSET $2`,
        values,
      );
      return rows.map(toAuditRow);
    },

    async setAuditQueueStatus(commissionId, status, opts) {
      await db.query(
        `UPDATE audit_queue_items
         SET status = $2, reviewed_at = COALESCE($3, reviewed_at), review_notes = COALESCE($4, review_notes)
         WHERE commission_id = $1`,
        [commissionId, status, opts?.reviewedAt ?? null, opts?.reviewNotes ?? null],
      );
    },

    async insertConfigVersion(row) {
      // (program_id, version_number) 唯一约束:并发创建冲突时静默返回 false
      const { rowCount } = await db.query(
        `INSERT INTO configuration_versions
           (id, program_id, version_number, snapshot, notes, created_by, created_at, activated_at, is_latest)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (program_id, version_number) DO NOTHING`,
        [
          row.id,
          row.programId,
          row.versionNumber,
          JSON.stringify(row.snapshot),
          row.notes,
          row.createdBy,
          row.createdAt,
          row.activatedAt,
          row.isLatest,
        ],
      );
      return (rowCount ?? 0) > 0;
    },

    async getMaxConfigVersionNumber(programId) {
      const { rows } = await db.query(
        'SELECT COALESCE(MAX(version_number), 0)::int AS max FROM configuration_versions WHERE program_id = $1',
        [programId],
      );
      return rows[0]?.max ?? 0;
    },

    async listConfigVersions(programId, opts) {
      const limit = Math.min(Math.max(opts?.limit ?? 20, 1), 100);
      const offset = Math.max(opts?.offset ?? 0, 0);
      const { rows } = await db.query(
        `SELECT id, program_id, version_number, snapshot, notes, created_by, created_at, activated_at, is_latest
         FROM configuration_versions WHERE program_id = $1
         ORDER BY version_number DESC LIMIT $2 OFFSET $3`,
        [programId, limit, offset],
      );
      return rows.map(toVersionRow);
    },

    async getConfigVersion(programId, versionNumber) {
      const { rows } = await db.query(
        `SELECT id, program_id, version_number, snapshot, notes, created_by, created_at, activated_at, is_latest
         FROM configuration_versions WHERE program_id = $1 AND version_number = $2`,
        [programId, versionNumber],
      );
      const row = rows[0];
      return row ? toVersionRow(row) : null;
    },

    async markConfigVersionActive(programId, versionNumber, activatedAt) {
      await db.query('UPDATE configuration_versions SET is_latest = false WHERE program_id = $1', [programId]);
      await db.query(
        `UPDATE configuration_versions SET is_latest = true, activated_at = $3
         WHERE program_id = $1 AND version_number = $2`,
        [programId, versionNumber, activatedAt],
      );
    },

    async replaceRules(programId, rules) {
      // 回滚应用快照。不能先 DELETE 再 INSERT:两步之间的 webhook 会读到空规则集 → NO_MATCHING_RULE → 佣金丢失。
      // 先 upsert 快照里的规则,再把「不在快照里」的规则停用(不删,保留历史);任何时刻都至少有一套规则可用。
      for (const r of rules) {
        await db.query(
          `INSERT INTO commission_rules
             (id, program_id, plan_key, trigger_scope, tier_level, components, commission_base,
              platform_fee_handling_mode, hold_period_days, auto_approve_under_cents,
              require_review_over_cents, is_active, priority)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           ON CONFLICT (id) DO UPDATE SET
             program_id = EXCLUDED.program_id, plan_key = EXCLUDED.plan_key, trigger_scope = EXCLUDED.trigger_scope,
             tier_level = EXCLUDED.tier_level, components = EXCLUDED.components,
             commission_base = EXCLUDED.commission_base,
             platform_fee_handling_mode = EXCLUDED.platform_fee_handling_mode,
             hold_period_days = EXCLUDED.hold_period_days,
             auto_approve_under_cents = EXCLUDED.auto_approve_under_cents,
             require_review_over_cents = EXCLUDED.require_review_over_cents,
             is_active = EXCLUDED.is_active, priority = EXCLUDED.priority`,
          [
            r.id,
            r.programId,
            r.planKey,
            r.triggerScope,
            r.tierLevel,
            JSON.stringify(r.components),
            r.commissionBase,
            r.platformFeeHandlingMode,
            r.holdPeriodDays,
            r.autoApproveUnderCents,
            r.requireReviewOverCents,
            r.isActive,
            r.priority,
          ],
        );
      }
      await db.query(
        'UPDATE commission_rules SET is_active = false WHERE program_id = $1 AND is_active = true AND NOT (id = ANY($2))',
        [programId, rules.map((r) => r.id)],
      );
    },

    async getReferralStats(referrerUserId, opts) {
      const now = new Date();
      const monthStart = opts?.monthStart ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const [codeRes, relRes, comRes, paidRes] = await Promise.all([
        db.query('SELECT total_invites, converted_count FROM referral_codes WHERE user_id = $1', [
          referrerUserId,
        ]),
        db.query(
          `SELECT COUNT(*)::int AS count FROM referral_relationships
           WHERE referrer_user_id = $1 AND status = 'ACTIVE'`,
          [referrerUserId],
        ),
        db.query(
          `SELECT
             COALESCE(SUM(amount) FILTER (WHERE status IN ('PENDING', 'APPROVED', 'PAID')), 0)::int AS total_earnings,
             COALESCE(SUM(amount) FILTER (WHERE status IN ('PENDING', 'APPROVED')), 0)::int AS pending
           FROM commissions WHERE referrer_user_id = $1`,
          [referrerUserId],
        ),
        db.query(
          `SELECT COALESCE(SUM(amount), 0)::int AS paid_this_month FROM payouts
           WHERE referrer_user_id = $1 AND status = 'SUCCEEDED' AND settled_at >= $2`,
          [referrerUserId, monthStart],
        ),
      ]);
      const code = codeRes.rows[0];
      const agg = comRes.rows[0];
      return {
        totalInvites: code?.total_invites ?? 0,
        convertedCount: code?.converted_count ?? 0,
        activeRelationships: relRes.rows[0]?.count ?? 0,
        totalEarningsCents: agg?.total_earnings ?? 0,
        pendingCents: agg?.pending ?? 0,
        paidThisMonthCents: paidRes.rows[0]?.paid_this_month ?? 0,
      } satisfies ReferralStatsRow;
    },

    async insertPayout(row) {
      // idempotency_key 唯一约束:重复入账静默返回 false(Layer 4)
      const { rowCount } = await db.query(
        `INSERT INTO payouts
           (id, referrer_user_id, commission_ids, amount, currency, fee_amount, provider,
            provider_transaction_id, idempotency_key, status, failure_reason, created_at, processed_at, settled_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [
          row.id,
          row.referrerUserId,
          JSON.stringify(row.commissionIds),
          row.amount,
          row.currency,
          row.feeAmount,
          row.provider,
          row.providerTransactionId,
          row.idempotencyKey,
          row.status,
          row.failureReason,
          row.createdAt,
          row.processedAt,
          row.settledAt,
        ],
      );
      return (rowCount ?? 0) > 0;
    },

    async getPayout(payoutId) {
      const { rows } = await db.query(
        `SELECT id, referrer_user_id, commission_ids, amount, currency, fee_amount, provider,
                provider_transaction_id, idempotency_key, status, failure_reason, created_at, processed_at, settled_at
         FROM payouts WHERE id = $1`,
        [payoutId],
      );
      const row = rows[0];
      return row ? toPayoutRow(row) : null;
    },

    async updatePayoutStatus(payoutId, patch, expectedFrom) {
      const values: unknown[] = [
        payoutId,
        patch.status,
        patch.providerTransactionId ?? null,
        patch.failureReason ?? null,
        patch.processedAt ?? null,
        patch.settledAt ?? null,
      ];
      let guard = '';
      if (expectedFrom?.length) {
        values.push(expectedFrom);
        guard = ` AND status = ANY($${values.length})`;
      }
      const { rowCount } = await db.query(
        `UPDATE payouts
         SET status = $2,
             provider_transaction_id = COALESCE($3, provider_transaction_id),
             failure_reason = COALESCE($4, failure_reason),
             processed_at = COALESCE($5, processed_at),
             settled_at = COALESCE($6, settled_at)
         WHERE id = $1${guard}`,
        values,
      );
      return (rowCount ?? 0) > 0;
    },

    async listPayouts(opts) {
      const limit = Math.min(Math.max(opts?.limit ?? 20, 1), 100);
      const offset = Math.max(opts?.offset ?? 0, 0);
      const conditions: string[] = [];
      const values: unknown[] = [limit, offset];
      if (opts?.referrerUserId) {
        values.push(opts.referrerUserId);
        conditions.push(`referrer_user_id = $${values.length}`);
      }
      if (opts?.status) {
        values.push(opts.status);
        conditions.push(`status = $${values.length}`);
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const { rows } = await db.query(
        `SELECT id, referrer_user_id, commission_ids, amount, currency, fee_amount, provider,
                provider_transaction_id, idempotency_key, status, failure_reason, created_at, processed_at, settled_at
         FROM payouts ${where}
         ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
        values,
      );
      return rows.map(toPayoutRow);
    },

    async enqueueJob(row) {
      // event_id 唯一约束:webhook 重放不重复入队
      const { rowCount } = await db.query(
        `INSERT INTO commission_jobs (id, event_id, job_type, payload, status, attempts, next_run_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (event_id) DO NOTHING`,
        [
          row.id,
          row.eventId,
          row.jobType,
          JSON.stringify(row.payload),
          row.status,
          row.attempts,
          row.nextRunAt,
          row.createdAt,
        ],
      );
      return (rowCount ?? 0) > 0;
    },

    async claimDueJobs(limit, now) {
      // FOR UPDATE SKIP LOCKED:多 worker 竞争时不重复领取
      const { rows } = await db.query(
        `UPDATE commission_jobs SET status = 'RUNNING'
         WHERE id IN (
           SELECT id FROM commission_jobs
           WHERE status = 'PENDING' AND next_run_at <= $2
           ORDER BY next_run_at LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING id, event_id, job_type, payload, status, attempts, next_run_at, created_at`,
        [limit, now],
      );
      return rows.map(toJobRow);
    },

    async markJobDone(jobId) {
      await db.query(`UPDATE commission_jobs SET status = 'DONE' WHERE id = $1`, [jobId]);
    },

    async markJobFailed(jobId, opts) {
      await db.query(
        `UPDATE commission_jobs SET status = $2, attempts = $3, next_run_at = $4 WHERE id = $1`,
        [jobId, opts.dead ? 'DEAD' : 'PENDING', opts.attempts, opts.nextRunAt],
      );
    },
  };
}