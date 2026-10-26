/**
 * 佣金/邀请返利 REST 端点（对应 docs/COMMISSION-SYSTEM-SPEC.md 6.0）。
 *
 * 路由挂在主管线 handleBillingRequest 的兜底分支：主端点未命中时才进入这里，
 * 未启用佣金模块（config.commission 缺失）返回 null → 主管线照常 404。
 *
 * 鉴权约定（与主管线一致，由适配器注入身份）：
 * - 登录态端点：req.userId 为空 → 401
 * - 仅本人端点：路径 :userId ≠ req.userId → 403
 * - 管理端点：req.isAdmin !== true → 403
 * - validate-code 为公开端点（可被枚举邀请码）：core 与内置适配器都不做限流，由网关 / 反向代理限流，
 *   或在适配器上传 `rateLimit` 钩子（返回 false → 429），建议 IP + code 双维度
 * - payouts/paypal-webhook 为公开端点：调用 PayPal 验签接口(需 PayPalProvider.webhookId)，未验签的事件一律拒绝
 */
import type { BillingContext } from '../config.js';
import type { BillingHttpRequest, BillingHttpResponse } from '../http.js';
import type { CommissionRow } from './types.js';

const json = (status: number, body: unknown): BillingHttpResponse => ({ status, body });
const unauthorized = () => json(401, { error: 'unauthorized', message: '请先登录' });
const forbidden = () => json(403, { error: 'forbidden', message: '无权访问' });

/**
 * 推荐人自己看到的佣金明细:不含 rateBreakdown(手续费 / 规则内部演算)、orderId(Stripe 订单 ID)等内部字段。
 * 管理员(req.isAdmin)看完整行。
 */
function toPublicCommission(row: CommissionRow) {
  return {
    id: row.id,
    planKey: row.planKey,
    amount: row.amount,
    currency: row.currency,
    tierLevel: row.tierLevel,
    status: row.status,
    createdAt: row.createdAt,
    /** 冻结期截止(此后才会进入结算) */
    validUntil: row.validUntil,
  };
}

/** 解析分页参数：limit 默认 20（1~100），offset 默认 0（≥0） */
function parsePagination(query: Record<string, string | undefined> | undefined): {
  limit: number;
  offset: number;
} {
  const rawLimit = Number(query?.['limit']);
  const rawOffset = Number(query?.['offset']);
  const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 20;
  const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  return { limit, offset };
}

/**
 * 佣金端点路由。命中则返回响应，未命中返回 null（交回主管线 404）。
 */
export async function handleCommissionRequest(
  ctx: BillingContext,
  req: BillingHttpRequest,
): Promise<BillingHttpResponse | null> {
  const commission = ctx.config.commission;
  if (!commission) return null;

  const method = req.method.toUpperCase();
  const path = req.path.replace(/^\/+|\/+$/g, '');
  const route = `${method} ${path}`;
  const referrals = commission.referrals;
  const engine = commission.engine;

  // ── POST referrals/generate：生成/获取我的邀请码与链接（登录态） ──
  if (route === 'POST referrals/generate') {
    if (!referrals) return null; // 未装配 ReferralService → 端点不存在
    if (!req.userId) return unauthorized();
    const row = await referrals.getOrCreateCode(req.userId);
    return json(200, {
      code: row.code,
      link: referrals.buildInviteLink(row.code),
      isActive: row.isActive,
      totalInvites: row.totalInvites,
      convertedCount: row.convertedCount,
    });
  }

  // ── POST referrals/validate-code：注册页校验（公开；不回传 referrerUserId 防用户枚举） ──
  if (route === 'POST referrals/validate-code') {
    if (!referrals) return null;
    const body = (req.jsonBody ?? {}) as { code?: unknown };
    const code = typeof body.code === 'string' ? body.code : null;
    const result = await referrals.validateCode(code, req.userId ?? undefined);
    return json(200, { valid: result.valid, reason: result.reason ?? null });
  }

  // ── POST referral/change-referrer：更换推荐人（登录态；频率限制由产品侧配置） ──
  if (route === 'POST referral/change-referrer') {
    if (!referrals) return null;
    if (!req.userId) return unauthorized();
    const body = (req.jsonBody ?? {}) as { code?: unknown };
    if (typeof body.code !== 'string' || !body.code) {
      return json(400, { error: 'invalid_code', message: 'code 必填' });
    }
    const result = await referrals.changeReferrer(req.userId, body.code);
    if (!result.bound) {
      return json(400, { error: 'change_rejected', reason: result.reason });
    }
    return json(200, { bound: true, relationshipId: result.relationshipId });
  }

  // ── GET referrals/:userId/commissions：佣金明细分页（登录态，仅本人） ──
  const mCommissions = method === 'GET' ? path.match(/^referrals\/([^/]+)\/commissions$/) : null;
  if (mCommissions) {
    const targetUserId = decodeURIComponent(mCommissions[1]!);
    if (!req.userId) return unauthorized();
    if (req.userId !== targetUserId && !req.isAdmin) return forbidden();
    const { limit, offset } = parsePagination(req.query);
    const rows = await engine.storage.listCommissionsByReferrer(targetUserId, { limit, offset });
    return json(200, { items: req.isAdmin ? rows : rows.map(toPublicCommission), limit, offset });
  }

  // ── GET referrals/:userId/stats：邀请统计（登录态，仅本人；转化率等派生指标在此计算） ──
  const mStats = method === 'GET' ? path.match(/^referrals\/([^/]+)\/stats$/) : null;
  if (mStats) {
    const targetUserId = decodeURIComponent(mStats[1]!);
    if (!req.userId) return unauthorized();
    if (req.userId !== targetUserId && !req.isAdmin) return forbidden();
    const stats = await engine.storage.getReferralStats(targetUserId);
    return json(200, {
      totalInvites: stats.totalInvites,
      convertedCount: stats.convertedCount,
      activeRelationships: stats.activeRelationships,
      // 转化率漏斗：转化数 / 邀请数（%，保留 1 位小数）
      conversionRate:
        stats.totalInvites > 0
          ? Math.round((stats.convertedCount / stats.totalInvites) * 1000) / 10
          : 0,
      totalEarnings: stats.totalEarningsCents,
      pendingCommissions: stats.pendingCents,
      paidThisMonth: stats.paidThisMonthCents,
    });
  }

  // ── GET admin/audit-queue：人工审核队列（管理员；riskScore 倒序） ──
  if (route === 'GET admin/audit-queue') {
    if (!req.isAdmin) return forbidden();
    const { limit, offset } = parsePagination(req.query);
    const rawStatus = req.query?.['status'];
    const status =
      rawStatus === 'PENDING' || rawStatus === 'IN_PROGRESS' || rawStatus === 'APPROVED' ||
      rawStatus === 'REJECTED' || rawStatus === 'ESCALATED'
        ? rawStatus
        : undefined;
    const items = await engine.storage.listAuditQueue({ status, limit, offset });
    return json(200, { items, limit, offset });
  }

  // ── POST admin/commissions/:id/review：审批/拒绝佣金（管理员；拒绝必填原因） ──
  const mReview = method === 'POST' ? path.match(/^admin\/commissions\/([^/]+)\/review$/) : null;
  if (mReview) {
    if (!req.isAdmin) return forbidden();
    const commissionId = decodeURIComponent(mReview[1]!);
    const body = (req.jsonBody ?? {}) as { action?: unknown; reason?: unknown };
    if (body.action !== 'approve' && body.action !== 'reject') {
      return json(400, { error: 'invalid_action', message: 'action 必须为 approve 或 reject' });
    }
    if (body.action === 'reject' && (typeof body.reason !== 'string' || !body.reason.trim())) {
      return json(400, { error: 'reason_required', message: '拒绝佣金必须填写原因' });
    }
    const ok =
      body.action === 'approve'
        ? await engine.approveCommission(commissionId)
        : await engine.rejectCommission(commissionId, body.reason as string);
    if (!ok) {
      // Layer 3 状态机拒绝：非 PENDING（已审/已拒/已退款）或 ID 不存在
      return json(409, { error: 'invalid_state', message: '佣金不存在或状态不允许该操作' });
    }
    return json(200, { ok: true, action: body.action });
  }

  // ── GET/POST admin/config/versions：配置版本列表 / 保存快照（管理员） ──
  if (route === 'GET admin/config/versions') {
    if (!req.isAdmin) return forbidden();
    const { limit, offset } = parsePagination(req.query);
    const items = await engine.storage.listConfigVersions(engine.programId, { limit, offset });
    return json(200, { items, limit, offset });
  }
  if (route === 'POST admin/config/versions') {
    if (!req.isAdmin) return forbidden();
    const body = (req.jsonBody ?? {}) as { notes?: unknown };
    const version = await engine.snapshotConfigVersion({
      notes: typeof body.notes === 'string' ? body.notes : undefined,
      createdBy: req.userId ?? undefined,
    });
    if (!version) {
      return json(409, { error: 'version_conflict', message: '版本号冲突，请重试' });
    }
    return json(200, version);
  }

  // ── POST admin/config/versions/:n/activate：激活/回滚指定版本（管理员） ──
  const mActivate = method === 'POST' ? path.match(/^admin\/config\/versions\/(\d+)\/activate$/) : null;
  if (mActivate) {
    if (!req.isAdmin) return forbidden();
    const versionNumber = Number(mActivate[1]);
    const ok = await engine.activateConfigVersion(versionNumber);
    if (!ok) return json(404, { error: 'version_not_found', message: `版本 ${versionNumber} 不存在` });
    return json(200, { activated: true, versionNumber });
  }

  // ── POST admin/payouts：发起批量结算打款（管理员；未装配 PayoutService → 端点不存在） ──
  const payouts = commission.payouts;
  if (route === 'POST admin/payouts') {
    if (!payouts) return null;
    if (!req.isAdmin) return forbidden();
    const body = (req.jsonBody ?? {}) as { referrerUserId?: unknown; commissionIds?: unknown; respectHoldPeriod?: unknown };
    if (typeof body.referrerUserId !== 'string' || !body.referrerUserId) {
      return json(400, { error: 'invalid_request', message: 'referrerUserId 必填' });
    }
    const commissionIds = Array.isArray(body.commissionIds)
      ? body.commissionIds.filter((id): id is string => typeof id === 'string')
      : undefined;
    const result = await payouts.createPayout({
      referrerUserId: body.referrerUserId,
      commissionIds,
      // 默认不按冻结期过滤(管理员的明确动作);传 respectHoldPeriod: true 则只结算已过退款观察期的佣金
      respectHoldPeriod: body.respectHoldPeriod === true,
    });
    if (!result.created) {
      return json(409, { error: 'payout_rejected', reason: result.reason, missingSteps: result.missingSteps });
    }
    return json(200, result.payout);
  }

  // ── GET admin/payouts：打款列表（管理员；对账/审计用） ──
  if (route === 'GET admin/payouts') {
    if (!payouts) return null;
    if (!req.isAdmin) return forbidden();
    const { limit, offset } = parsePagination(req.query);
    const rawStatus = req.query?.['status'];
    const status =
      rawStatus === 'CREATED' || rawStatus === 'PROCESSING' || rawStatus === 'SUCCEEDED' ||
      rawStatus === 'FAILED' || rawStatus === 'UNCLAIMED' || rawStatus === 'RETURNED'
        ? rawStatus
        : undefined;
    const items = await engine.storage.listPayouts({
      referrerUserId: req.query?.['referrerUserId'],
      status,
      limit,
      offset,
    });
    return json(200, { items, limit, offset });
  }

  // ── POST admin/payouts/:id/status：人工标记打款结果（管理员；MANUAL 通道线下转账后回填） ──
  const mPayoutStatus = method === 'POST' ? path.match(/^admin\/payouts\/([^/]+)\/status$/) : null;
  if (mPayoutStatus) {
    if (!payouts) return null;
    if (!req.isAdmin) return forbidden();
    const payoutId = decodeURIComponent(mPayoutStatus[1]!);
    const body = (req.jsonBody ?? {}) as { status?: unknown; failureReason?: unknown };
    // 只有线下(MANUAL)通道由人工标记结果;Stripe Connect / PayPal 以通道回执为准,不允许后台手动覆盖
    if (payouts.providerName !== 'MANUAL') {
      return json(409, {
        error: 'manual_status_not_allowed',
        message: `${payouts.providerName} 通道的打款状态以通道回执为准,不能手动标记`,
      });
    }
    if (
      body.status !== 'PROCESSING' && body.status !== 'SUCCEEDED' && body.status !== 'FAILED' &&
      body.status !== 'UNCLAIMED' && body.status !== 'RETURNED'
    ) {
      return json(400, { error: 'invalid_status', message: 'status 必须为合法打款状态' });
    }
    const ok = await payouts.applyProviderStatus(payoutId, body.status, {
      failureReason: typeof body.failureReason === 'string' ? body.failureReason : undefined,
    });
    if (!ok) {
      // 打款状态机拒绝：不存在或非法流转（重复回调/乱序）
      return json(409, { error: 'invalid_state', message: '打款不存在或状态不允许该流转' });
    }
    return json(200, { ok: true, status: body.status });
  }

  // ── POST payouts/paypal-webhook：PayPal 打款回调（公开，需验签；适配器须传 raw body 与原始请求头） ──
  if (route === 'POST payouts/paypal-webhook') {
    if (!payouts || payouts.providerName !== 'PAYPAL') return null;
    if (req.rawBody == null) {
      return json(500, { error: 'config', message: '适配器未传入 raw body,PayPal webhook 无法验签' });
    }
    try {
      await payouts.handleProviderEvent({ headers: req.headers, rawBody: String(req.rawBody) });
    } catch (err) {
      // 验签失败 / 载荷非法 → 400,让 PayPal 按其重试策略处理
      return json(400, { error: 'webhook_verification', message: err instanceof Error ? err.message : String(err) });
    }
    return json(200, { ok: true });
  }

  return null;
}
