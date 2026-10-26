/**
 * 佣金计算引擎（对应 docs/COMMISSION-SYSTEM-SPEC.md 2.3 / 6.1 / 附录 B）
 *
 * 职责：
 * - 构建多级推荐链 → 逐级匹配规则 → 解析奖励组件 → 计算现金/产品奖励
 * - Stripe 手续费三种承担模式（CONSUMED_BY_PLATFORM / PASSED_TO_CUSTOMER / SHARED）
 * - 写 rateBreakdown 审计快照、幂等落库、审批通过后触发产品发放 hook
 *
 * 币种：USD / CNY(均为 2 位小数,金额一律为最小货币单位)。
 */
import { randomUUID } from 'node:crypto';
import type { BillingLogger } from '../config.js';
import { buildReferralChain } from './chain.js';
import type {
  CalculateCommissionInput,
  ClawbackResult,
  CommissionCalculationResult,
  CommissionConfig,
  CommissionRuleRow,
  CommissionRow,
  CommissionStatus,
  ConfigVersionRow,
  DriverVariable,
  GrantStatus,
  ProductRewardGrantInput,
  RateBreakdownEntry,
  ReviewStatus,
  ReviewTrigger,
  RewardComponent,
  TierCommissionResult,
  TriggerScope,
} from './types.js';

/** 内置手续费估算(按币种,小写键)。仅为估算,请用 CommissionConfig.stripeFee 按自己账户的实际费率覆盖 */
const BUILTIN_FEES: Record<string, { percentRate: number; fixedCents: number }> = {
  usd: { percentRate: 0.029, fixedCents: 30 },
  cny: { percentRate: 0.029, fixedCents: 0 },
};

/**
 * Stripe 手续费 = 百分比 + 固定费(附录 B：美国标准 2.9% + $0.30)。
 * 费率解析顺序:stripeFee.byCurrency[币种] → stripeFee 全局覆盖 → 内置默认(USD/CNY)→ USD 默认。
 */
export function calculateStripeFee(
  amountCents: number,
  config: Pick<CommissionConfig, 'stripeFee'>,
  currency?: string,
): number {
  const cur = (currency ?? 'usd').toLowerCase();
  const builtin = BUILTIN_FEES[cur] ?? BUILTIN_FEES['usd']!;
  const fee = config.stripeFee;
  const override = fee?.byCurrency?.[cur as 'usd' | 'cny'];
  const percentRate = override?.percentRate ?? fee?.percentRate ?? builtin.percentRate;
  const fixedCents = override?.fixedCents ?? fee?.fixedCents ?? builtin.fixedCents;
  return Math.round(amountCents * percentRate) + fixedCents;
}

/**
 * 规则匹配:先比「具体度」,具体度相同再比 priority。
 * 具体度顺序(字典序):planKey 精确(vs 全局) > tierLevel 精确(vs 全层级) > priority 数字越大越先。
 * 即 priority 只在同具体度的规则之间裁决,不会让全局规则压过套餐专属规则。
 */
export function matchRule(
  rules: CommissionRuleRow[],
  scope: { planKey: string; triggerScope: TriggerScope; tierLevel: number },
): CommissionRuleRow | null {
  let best: CommissionRuleRow | null = null;
  let bestKey: [number, number, number] | null = null;
  for (const rule of rules) {
    if (rule.triggerScope !== scope.triggerScope) continue;
    if (rule.planKey !== null && rule.planKey !== scope.planKey) continue; // planKey 指定但不匹配 → 排除
    if (rule.tierLevel !== null && rule.tierLevel !== scope.tierLevel) continue; // tierLevel 指定但不匹配 → 排除
    const key: [number, number, number] = [rule.planKey === null ? 0 : 1, rule.tierLevel === null ? 0 : 1, rule.priority];
    if (
      !bestKey ||
      key[0] > bestKey[0] ||
      (key[0] === bestKey[0] && (key[1] > bestKey[1] || (key[1] === bestKey[1] && key[2] > bestKey[2])))
    ) {
      best = rule;
      bestKey = key;
    }
  }
  return best;
}

interface DriverContext {
  baseAmount: number;
  amountTotal: number;
  referrerUserId: string;
  periodIndex: number;
  monthStart: Date;
  config: CommissionConfig;
}

async function resolveDriverValue(driver: DriverVariable, ctx: DriverContext): Promise<number> {
  switch (driver) {
    case 'ORDER_AMOUNT':
      return ctx.amountTotal; // 订单金额(毛额):「$1000 以上跳高档」不应因扣手续费后变成 $999.xx 而落空
    case 'PERIOD_INDEX':
      return ctx.periodIndex;
    case 'REFERRER_MONTHLY_CONVERSIONS':
      return ctx.config.storage.countMonthlyConversions(ctx.referrerUserId, ctx.monthStart);
    default:
      return 0;
  }
}

/** 在阶梯表中定位驱动值所在档位，返回 [档位索引, 取值]；未命中返回 null */
function resolveLadder(
  ladder: Array<{ from: number; to: number | null; value: number }>,
  driverValue: number,
): { step: number; value: number } | null {
  let step = 0;
  for (const s of ladder) {
    if (driverValue >= s.from && (s.to === null || driverValue < s.to)) {
      return { step, value: s.value };
    }
    step += 1;
  }
  return null;
}

interface ComponentResult {
  entry: RateBreakdownEntry;
  cashCents: number;
  product?: { productRef: string; quantity: number };
}

/** 解析单个奖励组件 → 现金贡献(cents) + 产品发放信息 + 审计明细 */
async function computeComponent(
  component: RewardComponent,
  ctx: DriverContext,
): Promise<ComponentResult> {
  const base: RateBreakdownEntry = {
    componentType: component.componentType,
    valueMode: component.valueMode,
    computedValue: 0,
    cashContributionCents: 0,
  };

  // 防穿仓：订单低于最低可佣金额时本组件不触发
  if (
    component.minCommissionableAmountCents != null &&
    ctx.amountTotal < component.minCommissionableAmountCents
  ) {
    return { entry: { ...base, skipped: true }, cashCents: 0 };
  }

  // 解析取值（FIXED / DYNAMIC 阶梯）
  let value = 0;
  let driverValue: number | undefined;
  let hitLadderStep: number | undefined;
  if (component.valueMode === 'DYNAMIC') {
    const driver = component.dynamicConfig?.driverVariable;
    const ladder = component.dynamicConfig?.ladder ?? [];
    if (!driver) return { entry: { ...base, skipped: true }, cashCents: 0 };
    driverValue = await resolveDriverValue(driver, ctx);
    const hit = resolveLadder(ladder, driverValue);
    if (!hit) return { entry: { ...base, driverVariable: driver, driverValue, skipped: true }, cashCents: 0 };
    value = hit.value;
    hitLadderStep = hit.step;
    base.driverVariable = driver;
    base.driverValue = driverValue;
    base.hitLadderStep = hitLadderStep;
  } else {
    value = component.fixedValue ?? 0;
  }
  base.computedValue = value;

  // 计算现金贡献(永不为负)
  let cashCents = 0;
  if (component.componentType === 'CASH_PERCENT') {
    // 浮点乘法会把 100 × 0.29 算成 28.999999999999996,先对齐到 1e-6 再向下取整,避免少给 1 分
    cashCents = Math.floor(Math.round(ctx.baseAmount * value * 1e6) / 1e6);
  } else if (component.componentType === 'CASH_FIXED') {
    cashCents = Math.floor(value);
  }
  cashCents = Math.max(0, cashCents);
  // 单笔封顶
  if (component.maxValueCents != null && cashCents > component.maxValueCents) {
    cashCents = component.maxValueCents;
  }
  base.cashContributionCents = cashCents;

  // 产品组件
  let product: { productRef: string; quantity: number } | undefined;
  if (component.componentType === 'PRODUCT' && component.productRef) {
    // FIXED 且没填数量 → 默认 1 份;显式的 0(含阶梯里取 0 的档位)表示本档不送
    const quantity =
      component.valueMode === 'FIXED' && component.fixedValue == null ? 1 : Math.floor(value);
    if (quantity >= 1) {
      product = { productRef: component.productRef, quantity };
      base.productRef = component.productRef;
    }
  }

  return { entry: base, cashCents, product };
}

/**
 * 判定审核状态与佣金状态。
 * - 推荐关系被 Level 1 自动审核标记(flagged)→ 一律人工审核;
 * - requireReviewOverCents:金额 > 阈值 → 人工审核;
 * - autoApproveUnderCents:金额 ≥ 该值 → 不自动通过(人工审核);两者都配时取更严格者;
 * - 其余自动通过。
 */
function resolveReview(
  rule: CommissionRuleRow,
  amountCents: number,
  flagged: boolean,
): { reviewStatus: ReviewStatus; status: CommissionStatus; highAmount: boolean } {
  const overRequire = rule.requireReviewOverCents != null && amountCents > rule.requireReviewOverCents;
  const notUnderAuto = rule.autoApproveUnderCents != null && amountCents >= rule.autoApproveUnderCents;
  const highAmount = overRequire || notUnderAuto;
  if (flagged || highAmount) return { reviewStatus: 'MANUAL_REVIEW', status: 'PENDING', highAmount };
  return { reviewStatus: 'AUTO_APPROVED', status: 'APPROVED', highAmount };
}

/** 从佣金行的 rateBreakdown 还原产品奖励清单(发放 / 撤销共用,保证与计佣时一致) */
function productGrantsOf(row: CommissionRow): Array<{ productRef: string; quantity: number }> {
  return row.rateBreakdown
    .filter((e) => e.componentType === 'PRODUCT' && e.productRef && !e.skipped)
    .map((e) => ({ productRef: e.productRef!, quantity: Math.max(1, Math.floor(e.computedValue)) }));
}

export interface CommissionEngineOptions {
  config: CommissionConfig;
  logger?: BillingLogger;
}

export class CommissionEngine {
  private config: CommissionConfig;
  private logger?: BillingLogger;

  constructor(opts: CommissionEngineOptions) {
    this.config = opts.config;
    this.logger = opts.logger;
  }

  /** 暴露存储层（REST 端点层查询佣金明细用） */
  get storage() {
    return this.config.storage;
  }

  /** 佣金计划 ID（REST 端点层查询配置版本用） */
  get programId() {
    return this.config.programId;
  }

  /** 实时事件总线（适配层 SSE 端点订阅用；未配置返回 undefined） */
  get events() {
    return this.config.events;
  }

  /**
   * 退款追回（5.3 charge.refunded → clawback）：
   * - PENDING/APPROVED → REFUNDED（存储层带前置状态条件，天然幂等：重放时回转 0 条）
   * - 已发放的产品奖励同步撤销(onProductRewardRevoke);重放时会补做上次失败的撤销
   * - PAID 且打款还在途中 → 直接置 REFUNDED(该打款之后失败也不会把它放回 APPROVED 重付)，列入 inFlightReversed
   * - PAID 且已到账 → 不自动回转，返回 ID 列表交人工追回
   */
  async clawbackByOrder(orderId: string): Promise<ClawbackResult> {
    const storage = this.config.storage;
    const existing = await storage.listCommissionsByOrder(orderId);
    if (!existing.length) {
      return { orderId, refundedCount: 0, paidRequiresManual: [] };
    }

    const refundedCount = await storage.markCommissionsRefunded(orderId);
    const after = await storage.listCommissionsByOrder(orderId);

    // 已退款的佣金里,已发放产品奖励的要撤销。不看 refundedCount:撤销 hook 失败时 grantStatus 仍是 GRANTED，
    // webhook 重放(refundedCount=0)必须还能把撤销补上
    for (const c of after) {
      if (c.status === 'REFUNDED') await this.revokeProductRewards(c);
    }

    // PAID 的佣金：打款在途 → 立刻置 REFUNDED，防止该打款失败后被回滚成 APPROVED 又付一次；已到账 → 人工追回
    const paidRows = after.filter((c) => c.status === 'PAID');
    const inFlightReversed: Array<{ commissionId: string; payoutId: string }> = [];
    const paidRequiresManual: string[] = [];
    if (paidRows.length) {
      const inFlight = await this.inFlightPayoutsOf(paidRows);
      for (const c of paidRows) {
        const payoutId = inFlight.get(c.id);
        if (payoutId && (await storage.transitionCommissionStatus(c.id, ['PAID'], 'REFUNDED'))) {
          inFlightReversed.push({ commissionId: c.id, payoutId });
        } else {
          paidRequiresManual.push(c.id);
        }
      }
    }

    this.logger?.info('commission.clawback.executed', { orderId, refundedCount });
    if (inFlightReversed.length) {
      this.logger?.warn('commission.clawback.in_flight_reversed', { orderId, inFlight: inFlightReversed });
    }
    if (paidRequiresManual.length) {
      this.logger?.warn('commission.clawback.paid_requires_manual', {
        orderId,
        commissionIds: paidRequiresManual,
      });
    }
    return {
      orderId,
      refundedCount,
      paidRequiresManual,
      ...(inFlightReversed.length ? { inFlightReversed } : {}),
    };
  }

  /**
   * 审批通过：PENDING → APPROVED（Layer 3 条件流转，重复审批返回 false）。
   * 通过后发放待发的产品奖励。
   */
  async approveCommission(commissionId: string): Promise<boolean> {
    const ok = await this.config.storage.transitionCommissionStatus(commissionId, ['PENDING'], 'APPROVED');
    if (ok) {
      await this.config.storage.setAuditQueueStatus(commissionId, 'APPROVED', { reviewedAt: new Date() });
      this.logger?.info('commission.review.approved', { commissionId });
      await this.publishCommissionEvent('commission.approved', commissionId);
      const row = await this.config.storage.getCommissionById(commissionId);
      if (row) await this.grantProductRewards(row);
    } else {
      this.logger?.warn('commission.review.approve_rejected_by_state', { commissionId });
    }
    return ok;
  }

  /**
   * 审批拒绝：PENDING → REJECTED（拒绝原因由端点层强制必填，此处仅记审计日志）。
   */
  async rejectCommission(commissionId: string, reason?: string): Promise<boolean> {
    const ok = await this.config.storage.transitionCommissionStatus(commissionId, ['PENDING'], 'REJECTED');
    if (ok) {
      await this.config.storage.setAuditQueueStatus(commissionId, 'REJECTED', {
        reviewedAt: new Date(),
        reviewNotes: reason,
      });
      this.logger?.info('commission.review.rejected', { commissionId, reason });
    } else {
      this.logger?.warn('commission.review.reject_rejected_by_state', { commissionId });
    }
    return ok;
  }

  /**
   * 锁定待打款：APPROVED → PAID（防重复打款的最后一道闸，见 5.4.1 Layer 3）。
   * 注意 PAID 表示「已被某次打款锁定」，不代表资金已到账;到账事件(commission.paid)在打款 SUCCEEDED 后由
   * PayoutService 通过 publishPayoutSucceeded 推送。返回 false 必须中止打款。
   */
  async markCommissionPaid(commissionId: string): Promise<boolean> {
    const ok = await this.config.storage.transitionCommissionStatus(commissionId, ['APPROVED'], 'PAID');
    if (ok) {
      this.logger?.info('commission.payout.marked_paid', { commissionId });
    } else {
      this.logger?.warn('commission.payout.mark_paid_rejected_by_state', { commissionId });
    }
    return ok;
  }

  /** 找出这批 PAID 佣金里「所在打款尚未结清」的：commissionId → payoutId */
  private async inFlightPayoutsOf(rows: CommissionRow[]): Promise<Map<string, string>> {
    const wanted = new Set(rows.map((c) => c.id));
    const found = new Map<string, string>();
    for (const referrerUserId of new Set(rows.map((c) => c.referrerUserId))) {
      const payouts = await this.config.storage.listPayouts({ referrerUserId, limit: 100 });
      for (const p of payouts) {
        if (p.status !== 'CREATED' && p.status !== 'PROCESSING' && p.status !== 'UNCLAIMED') continue;
        for (const id of p.commissionIds) if (wanted.has(id)) found.set(id, p.id);
      }
    }
    return found;
  }

  /**
   * 打款成功(资金已到账)后向推荐人推送 commission.paid。
   * 已被退款追回(REFUNDED)的佣金不推送，并告警:这笔钱已经付出去了，需要人工追回。
   */
  async publishPayoutSucceeded(commissionIds: string[]): Promise<void> {
    for (const id of commissionIds) {
      const row = await this.config.storage.getCommissionById(id);
      if (row?.status === 'REFUNDED') {
        this.logger?.warn('commission.payout.paid_refunded_commission', { commissionId: id });
        continue;
      }
      await this.publishCommissionEvent('commission.paid', id);
    }
  }

  /**
   * 发放产品奖励(审批通过后调用;自动通过的佣金在计佣落库后立即调用)。
   * 至少一次:失败置 GRANT_FAILED,可再次调用 retryProductGrant;hook 用 idempotencyKey 去重。
   * @returns 发放后的 grantStatus
   */
  async grantProductRewards(row: CommissionRow): Promise<GrantStatus> {
    if (row.grantStatus !== 'PENDING_GRANT' && row.grantStatus !== 'GRANT_FAILED') return row.grantStatus;
    if (row.status !== 'APPROVED' && row.status !== 'PAID') return row.grantStatus;
    const hook = this.config.hooks?.onProductRewardGrant;
    const grants = productGrantsOf(row);
    if (!grants.length || !hook) return row.grantStatus; // 无 hook:保持 PENDING_GRANT 待接入后重试

    let allGranted = true;
    try {
      for (const grant of grants) {
        const input: ProductRewardGrantInput = {
          referrerUserId: row.referrerUserId,
          productRef: grant.productRef,
          quantity: grant.quantity,
          commissionId: row.id,
          idempotencyKey: `${row.id}:${grant.productRef}`,
        };
        const res = await hook(input);
        if (!res.granted) allGranted = false;
      }
    } catch (err) {
      this.logger?.error('commission.product_grant.failed', { commissionId: row.id, error: String(err) });
      allGranted = false;
    }
    const to: GrantStatus = allGranted ? 'GRANTED' : 'GRANT_FAILED';
    await this.config.storage.setCommissionGrantStatus(row.id, ['PENDING_GRANT', 'GRANT_FAILED'], to);
    return to;
  }

  /** 重试发放失败(GRANT_FAILED)/ 待发放(PENDING_GRANT)的产品奖励 */
  async retryProductGrant(commissionId: string): Promise<GrantStatus | null> {
    const row = await this.config.storage.getCommissionById(commissionId);
    if (!row) return null;
    return this.grantProductRewards(row);
  }

  /** 退款追回:撤销已发放的产品奖励。无 onProductRewardRevoke hook 时只告警(需人工收回) */
  private async revokeProductRewards(row: CommissionRow): Promise<void> {
    if (row.grantStatus !== 'GRANTED') return;
    const hook = this.config.hooks?.onProductRewardRevoke;
    if (!hook) {
      this.logger?.warn('commission.product_revoke.no_hook', { commissionId: row.id });
      return;
    }
    try {
      for (const grant of productGrantsOf(row)) {
        await hook({
          referrerUserId: row.referrerUserId,
          productRef: grant.productRef,
          quantity: grant.quantity,
          commissionId: row.id,
          idempotencyKey: `${row.id}:${grant.productRef}`,
        });
      }
      await this.config.storage.setCommissionGrantStatus(row.id, ['GRANTED'], 'REVOKED');
    } catch (err) {
      this.logger?.error('commission.product_revoke.failed', { commissionId: row.id, error: String(err) });
    }
  }

  /**
   * 推送佣金状态事件（6.3 SSE）：回查佣金行取推荐人与金额。
   * 总线缺省/查无此行时静默跳过，推送失败不影响主流程。
   */
  private async publishCommissionEvent(type: 'commission.approved' | 'commission.paid', commissionId: string): Promise<void> {
    if (!this.config.events) return;
    try {
      const row = await this.config.storage.getCommissionById(commissionId);
      if (!row) return;
      this.config.events.publish(row.referrerUserId, {
        type,
        data: { commissionId, amount: row.amount },
      });
    } catch (err) {
      this.logger?.warn('commission.events.publish_failed', { commissionId, error: String(err) });
    }
  }

  /**
   * 保存当前配置快照为新版本（8.2 版本控制）。
   * 快照内容 = 当前生效规则集；新版本即当前生效配置，自动标记为 latest。
   * @returns 版本行；null = 版本号并发冲突（罕见，管理端重试即可）
   */
  async snapshotConfigVersion(opts?: { notes?: string; createdBy?: string }): Promise<ConfigVersionRow | null> {
    const storage = this.config.storage;
    const programId = this.config.programId;
    const now = new Date();
    const rules = await storage.listActiveRules(programId);
    const versionNumber = (await storage.getMaxConfigVersionNumber(programId)) + 1;
    const row: ConfigVersionRow = {
      id: randomUUID(),
      programId,
      versionNumber,
      snapshot: { rules },
      notes: opts?.notes ?? null,
      createdBy: opts?.createdBy ?? null,
      createdAt: now,
      activatedAt: now,
      isLatest: true,
    };
    const inserted = await storage.insertConfigVersion(row);
    if (!inserted) {
      this.logger?.warn('commission.config.version_conflict', { programId, versionNumber });
      return null;
    }
    await storage.markConfigVersionActive(programId, versionNumber, now);
    this.logger?.info('commission.config.snapshot_created', { programId, versionNumber });
    return row;
  }

  /**
   * 激活/回滚到指定版本：把快照内规则整体替换回规则表，并标记该版本为 latest。
   * 只影响未来订单的计佣；历史佣金记录（含 rateBreakdown 快照）不受影响。
   * @returns false = 版本不存在
   */
  async activateConfigVersion(versionNumber: number): Promise<boolean> {
    const storage = this.config.storage;
    const programId = this.config.programId;
    const version = await storage.getConfigVersion(programId, versionNumber);
    if (!version) {
      this.logger?.warn('commission.config.version_not_found', { programId, versionNumber });
      return false;
    }
    await storage.replaceRules(programId, version.snapshot.rules);
    await storage.markConfigVersionActive(programId, versionNumber, new Date());
    this.logger?.info('commission.config.version_activated', { programId, versionNumber });
    return true;
  }

  /**
   * 计算并落库一笔订单的多级佣金（幂等：重复调用不会重复计佣，也不会重复触发产品发放）。
   */
  async calculateCommissions(input: CalculateCommissionInput): Promise<CommissionCalculationResult> {
    const now = input.now ?? new Date();
    const storage = this.config.storage;
    const maxLevels = this.config.maxTierLevels ?? 3;

    // 1. 构建推荐链
    const { chain, cycleDetected } = await buildReferralChain(
      input.userId,
      storage,
      maxLevels,
      this.logger,
    );
    if (cycleDetected) {
      this.logger?.warn('commission.calc.cycle_flagged', { orderId: input.orderId, userId: input.userId });
    }
    if (!chain.length) {
      return { successful: false, reason: 'NO_REFERRAL_CHAIN', tiers: [], details: null };
    }

    // 2. 手续费与计佣基数(按币种估算;净额不为负)
    const stripeFee = calculateStripeFee(input.amountTotal, this.config, input.currency);
    const rules = await storage.listActiveRules(this.config.programId);

    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const tiers: TierCommissionResult[] = [];

    for (const node of chain) {
      const rule = matchRule(rules, {
        planKey: input.planKey,
        triggerScope: input.triggerScope,
        tierLevel: node.tierLevel,
      });
      if (!rule) continue; // 该级无规则 → 不计佣、不递补

      // 承担模式决定实际扣减的手续费
      const ratio =
        rule.platformFeeHandlingMode === 'SHARED'
          ? this.config.platformFeeShareRatio ?? 0.5
          : rule.platformFeeHandlingMode === 'PASSED_TO_CUSTOMER'
            ? 0
            : 1;
      const effectiveFee = Math.round(stripeFee * ratio);
      const netAmount = Math.max(0, input.amountTotal - effectiveFee);
      const baseAmount = rule.commissionBase === 'GROSS_BASED' ? input.amountTotal : netAmount;

      const driverCtx: DriverContext = {
        baseAmount,
        amountTotal: input.amountTotal,
        referrerUserId: node.referrerUserId,
        periodIndex: input.periodIndex ?? 1,
        monthStart,
        config: this.config,
      };

      // 3. 逐组件计算
      const rateBreakdown: RateBreakdownEntry[] = [];
      let amount = 0;
      let hasProduct = false;
      for (const component of rule.components) {
        const result = await computeComponent(component, driverCtx);
        rateBreakdown.push(result.entry);
        amount += result.cashCents;
        if (result.product) hasProduct = true;
      }

      // 4. 审核判定
      const { reviewStatus, status, highAmount } = resolveReview(rule, amount, node.flagged);
      const validUntil = new Date(now.getTime() + rule.holdPeriodDays * 24 * 60 * 60 * 1000);

      // 5. 幂等落库(产品奖励先记为 PENDING_GRANT,审批通过后才发放)
      let grantStatus: GrantStatus = hasProduct ? 'PENDING_GRANT' : 'NOT_APPLICABLE';
      const row: CommissionRow = {
        id: randomUUID(),
        referrerUserId: node.referrerUserId,
        orderId: input.orderId,
        planKey: input.planKey,
        amount,
        currency: input.currency,
        rateBreakdown,
        grantStatus,
        tierLevel: node.tierLevel,
        status,
        reviewStatus,
        validUntil,
        createdAt: now,
      };
      const inserted = await storage.insertCommission(row);

      // 没插入 = 这一单这一级已经落过库(重放,或上一次投递在落库之后、收尾之前被中断)。
      // 以库里那一行为准，下面的收尾步骤全部幂等，所以重放时可以安全地「补做」而不是跳过 ——
      // 否则中断后的重试会看到 inserted=false，产品奖励 / 审核入队 / 关系激活就永远没人做了。
      let current: CommissionRow = row;
      if (!inserted) {
        const existing = (await storage.listCommissionsByOrder(input.orderId)).find(
          (c) => c.referrerUserId === node.referrerUserId && c.tierLevel === node.tierLevel,
        );
        if (existing) current = existing;
      }

      if (inserted) {
        // 实时推送新佣金入账（6.3 SSE；幂等跳过时不重复推送）。推送失败不能让已落库的计佣整体报错重试
        try {
          this.config.events?.publish(node.referrerUserId, {
            type: 'commission.created',
            data: { commissionId: row.id, amount, currency: input.currency, tierLevel: node.tierLevel },
          });
        } catch (err) {
          this.logger?.warn('commission.events.publish_failed', { commissionId: row.id, error: String(err) });
        }
      }

      // 自动通过的佣金立即发放产品奖励;待人工审核的等 approveCommission。
      // grantProductRewards 只处理 PENDING_GRANT / GRANT_FAILED,已发放的重放不会二次发放。
      if (current.status === 'APPROVED') {
        grantStatus = await this.grantProductRewards(current);
      } else {
        grantStatus = current.grantStatus;
      }

      // 需人工审核的佣金自动入队（7.1 Level 2；insert 幂等，重放不双入队）
      if (current.reviewStatus === 'MANUAL_REVIEW' && current.status === 'PENDING') {
        const threshold = rule.requireReviewOverCents ?? rule.autoApproveUnderCents ?? 0;
        const amountScore = Math.min(100, 50 + (threshold > 0 ? Math.max(0, Math.floor((amount / threshold - 1) * 10)) : 0));
        const reason: ReviewTrigger = node.flagged ? (node.trigger ?? 'SUSPICIOUS_PATTERN') : 'HIGH_AMOUNT';
        const riskFactors = [...(node.flagged ? (node.riskFactors ?? ['flagged_referral']) : []), ...(highAmount ? ['high_amount'] : [])];
        const queued = await storage.insertAuditQueueItem({
          id: randomUUID(),
          commissionId: current.id,
          reason,
          riskScore: node.flagged ? Math.max(node.riskScore ?? 0, amountScore) : amountScore,
          riskFactors,
          status: 'PENDING',
          assignedTo: null,
          reviewedAt: null,
          reviewNotes: null,
          createdAt: now,
        });
        if (queued) this.logger?.info('commission.audit.enqueued', { commissionId: current.id, reason });
      }

      tiers.push({
        tierLevel: node.tierLevel,
        referrerUserId: node.referrerUserId,
        amount,
        ruleId: rule.id,
        rateBreakdown,
        grantStatus,
        reviewStatus,
        status,
        validUntil,
        inserted,
      });
    }

    if (!tiers.length) {
      return { successful: false, reason: 'NO_MATCHING_RULE', tiers: [], details: null };
    }

    // 转化闭环：首付计佣落库后激活直接推荐关系（PENDING → ACTIVE）并累计 convertedCount（统计漏斗用）。
    // 仅 PENDING 时执行 → webhook 重放/复购不重复计数。
    // 条件是「这一单已有一级佣金」而不是「这次插入了一级佣金」:中断后重试时一级佣金早已落库，激活仍需补做。
    if (input.triggerScope === 'FIRST_PAYMENT' && tiers.some((t) => t.tierLevel === 1)) {
      const rel = await storage.getActiveReferrer(input.userId);
      if (rel && rel.status === 'PENDING') {
        await storage.setRelationshipStatus(rel.id, 'ACTIVE', now);
        await storage.incrementCodeStats(rel.originalCode, 'convertedCount');
        this.logger?.info('commission.referral.converted', {
          refereeUserId: input.userId,
          relationshipId: rel.id,
        });
      }
    }

    const totalCommission = tiers.reduce((sum, t) => sum + t.amount, 0);
    const netAmountForReport = Math.max(0, input.amountTotal - stripeFee);
    return {
      successful: true,
      tiers,
      details: {
        grossAmount: input.amountTotal,
        stripeFee,
        netAmount: netAmountForReport,
        totalCommission,
        platformRevenue: netAmountForReport - totalCommission,
      },
    };
  }
}
