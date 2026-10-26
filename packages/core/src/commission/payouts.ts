/**
 * 打款腿结算服务（Phase 2；对应 docs/COMMISSION-SYSTEM-SPEC.md 4.1 Payout / 6.4 PayoutProvider）
 *
 * 防重复打款的两道闸（5.4.1）：
 * - Layer 3：逐笔佣金 APPROVED → PAID 条件流转，竞争失败的佣金被剔除出本次打款
 * - Layer 4：payout.id 即 idempotencyKey，透传给通道（同 key 重复调用不会重复付款）
 *
 * 状态回滚约定（由本服务统一执行，Provider 只汇报状态）：
 * FAILED / RETURNED → 关联佣金回滚 PAID → APPROVED（可重新提现）
 *
 * 提交通道时的异常分两类（见 provider-errors.ts）：通道明确拒绝 → 立即 FAILED 并回滚；
 * 结果不确定（超时 / 5xx / 落库失败）→ 保持 CREATED、佣金保持 PAID，由 resumeCreatedPayouts 用同一幂等键重提，
 * 绝不回滚后换新 payoutId 重付。
 */
import { randomUUID } from 'node:crypto';
import type { BillingLogger } from '../config.js';
import type { CommissionEngine } from './engine.js';
import { isDefinitiveRejection } from './provider-errors.js';
import type {
  CommissionRow,
  PayoutProvider,
  PayoutRow,
  PayoutStatus,
} from './types.js';

/** 打款状态机合法流转表（单向；重复回调/乱序回调一律拒绝） */
const PAYOUT_TRANSITIONS: Record<PayoutStatus, PayoutStatus[]> = {
  CREATED: ['PROCESSING', 'SUCCEEDED', 'FAILED'],
  PROCESSING: ['SUCCEEDED', 'FAILED', 'UNCLAIMED'],
  UNCLAIMED: ['SUCCEEDED', 'RETURNED'],
  // 已到账后仍可能被冲回(Stripe Connect transfer.reversed):RETURNED 把佣金放回 APPROVED 以便重新结算
  SUCCEEDED: ['RETURNED'],
  FAILED: [],
  RETURNED: [],
};

/** 终态失败：关联佣金需回滚为 APPROVED */
const ROLLBACK_STATUSES: PayoutStatus[] = ['FAILED', 'RETURNED'];

/**
 * 线下打款通道（开箱即用）：不对接任何外部 API，
 * createPayout 后停在 PROCESSING，由管理员线下转账后调用
 * PayoutService.applyProviderStatus 人工标记 SUCCEEDED / FAILED。
 */
export class ManualPayoutProvider implements PayoutProvider {
  readonly name = 'MANUAL' as const;

  async isRecipientReady(): Promise<{ ready: boolean; missingSteps?: string[] }> {
    return { ready: true };
  }

  async createPayout(input: { payoutId: string }): Promise<{ providerTransactionId: string; status: PayoutStatus }> {
    return { providerTransactionId: `manual_${input.payoutId}`, status: 'PROCESSING' };
  }

  async getPayoutStatus(): Promise<PayoutStatus> {
    return 'PROCESSING'; // 线下通道无侧状态，以内部记录为准
  }

  async handleProviderEvent(): Promise<null> {
    return null; // 线下通道无回调事件
  }

  async listTransactions(): Promise<never[]> {
    return []; // 线下通道无流水可对账
  }
}

export interface PayoutServiceOptions {
  engine: CommissionEngine;
  provider: PayoutProvider;
  logger?: BillingLogger;
}

export interface CreatePayoutInput {
  referrerUserId: string;
  /** 指定结算的佣金 ID；缺省结算该推荐人全部可结算的 APPROVED 佣金 */
  commissionIds?: string[];
  /** 通道手续费 cents（如 PayPal $0.25/笔），仅记账 */
  feeAmount?: number;
  /**
   * 传 true 时只结算已过冻结期（validUntil <= now，即退款观察期已满）的佣金，不碰还能被退款的订单。
   * 默认 false：手动结算是管理员的明确动作，不按冻结期过滤（定时结算 runScheduledPayouts 自带冻结期过滤）。
   */
  respectHoldPeriod?: boolean;
  now?: Date;
}

export interface CreatePayoutResult {
  /** true = 已落库并提交（含「结果不确定、待 resume」）；false = 没有产生有效打款 */
  created: boolean;
  reason?: 'RECIPIENT_NOT_READY' | 'NO_PAYABLE_COMMISSIONS' | 'PROVIDER_ERROR' | 'PROVIDER_UNCERTAIN';
  /** RECIPIENT_NOT_READY 时通道返回的补齐步骤（如 Connect onboarding 链接） */
  missingSteps?: string[];
  payout?: PayoutRow;
}

type ProviderReceipt = { providerTransactionId: string; status: PayoutStatus };

export class PayoutService {
  private engine: CommissionEngine;
  private provider: PayoutProvider;
  private logger?: BillingLogger;

  constructor(opts: PayoutServiceOptions) {
    this.engine = opts.engine;
    this.provider = opts.provider;
    this.logger = opts.logger;
  }

  get providerName() {
    return this.provider.name;
  }

  /**
   * 发起一次批量结算打款。
   * 流程：账户就绪检查 → 收集可结算佣金 → 逐笔 Layer 3 流转 PAID →
   * 落库 Payout（Layer 4 幂等键）→ 提交通道 → 按异常类别处理（明确拒绝才回滚）。
   */
  async createPayout(input: CreatePayoutInput): Promise<CreatePayoutResult> {
    const storage = this.engine.storage;
    const now = input.now ?? new Date();

    // 1. 收款账户就绪检查（通道接口异常不能让调用方整体崩掉）
    let readiness: { ready: boolean; missingSteps?: string[] };
    try {
      readiness = await this.provider.isRecipientReady(input.referrerUserId);
    } catch (err) {
      this.logger?.error('commission.payout.readiness_check_failed', {
        referrerUserId: input.referrerUserId,
        error: String(err),
      });
      return { created: false, reason: 'PROVIDER_ERROR' };
    }
    if (!readiness.ready) {
      return { created: false, reason: 'RECIPIENT_NOT_READY', missingSteps: readiness.missingSteps };
    }

    // 2. 收集候选佣金：显式指定或全部 APPROVED；校验归属，币种以首笔为准（混币种拆多次打款）
    const candidates = await this.collectCandidates(input, now);
    if (!candidates.length) {
      return { created: false, reason: 'NO_PAYABLE_COMMISSIONS' };
    }
    const currency = candidates[0]!.currency;
    const sameCurrency = candidates.filter((c) => c.currency === currency);

    // 3. Layer 3：逐笔 APPROVED → PAID，竞争失败（已在别的打款中/已退款）的剔除
    const locked: CommissionRow[] = [];
    for (const c of sameCurrency) {
      const ok = await this.engine.markCommissionPaid(c.id);
      if (ok) locked.push(c);
    }
    if (!locked.length) {
      return { created: false, reason: 'NO_PAYABLE_COMMISSIONS' };
    }

    // 4. 落库打款记录（idempotencyKey = payout.id，唯一约束防重复入账）；失败时释放已锁定的佣金
    const payoutId = randomUUID();
    const row: PayoutRow = {
      id: payoutId,
      referrerUserId: input.referrerUserId,
      commissionIds: locked.map((c) => c.id),
      amount: locked.reduce((sum, c) => sum + c.amount, 0),
      currency,
      feeAmount: input.feeAmount ?? 0,
      provider: this.provider.name,
      providerTransactionId: null,
      idempotencyKey: payoutId,
      status: 'CREATED',
      failureReason: null,
      createdAt: now,
      processedAt: null,
      settledAt: null,
    };
    let inserted: boolean;
    try {
      inserted = await storage.insertPayout(row);
    } catch (err) {
      await this.rollbackCommissions(row.commissionIds).catch(() => undefined);
      throw err;
    }
    if (!inserted) {
      // 理论不可达（uuid 冲突）；保守回滚已锁佣金
      await this.rollbackCommissions(row.commissionIds);
      return { created: false, reason: 'PROVIDER_ERROR' };
    }

    // 5. 提交通道（idempotencyKey 透传，Layer 4）
    let receipt: ProviderReceipt;
    try {
      receipt = await this.provider.createPayout({
        payoutId,
        referrerUserId: input.referrerUserId,
        amount: row.amount,
        currency,
      });
    } catch (err) {
      if (isDefinitiveRejection(err)) {
        // 通道明确拒绝(钱没动):打款 FAILED + 佣金回滚,可重新结算
        await this.failPayout(row, err, now);
        this.logger?.error('commission.payout.provider_rejected', { payoutId, error: String(err) });
        return { created: false, reason: 'PROVIDER_ERROR', payout: row };
      }
      // 结果不确定(超时 / 网络 / 5xx):通道可能已经付了款 —— 不回滚、不换 payoutId,保持 CREATED 等 resume 重提
      this.logger?.error('commission.payout.provider_uncertain', { payoutId, error: String(err) });
      return { created: true, reason: 'PROVIDER_UNCERTAIN', payout: row };
    }

    // 6. 落库回执（失败同样视为「已提交、回执未落库」→ 保持 CREATED，resume 用同一幂等键补上）
    let applied: boolean;
    try {
      applied = await this.recordSubmission(row, receipt, now);
    } catch (err) {
      this.logger?.error('commission.payout.receipt_not_recorded', { payoutId, error: String(err) });
      return { created: true, reason: 'PROVIDER_UNCERTAIN', payout: row };
    }
    if (!applied) {
      // 通道回调已先一步推进了状态:以库里的为准，不覆盖
      return { created: true, payout: (await storage.getPayout(payoutId)) ?? row };
    }
    if (ROLLBACK_STATUSES.includes(row.status)) {
      return { created: false, reason: 'PROVIDER_ERROR', payout: row };
    }
    this.logger?.info('commission.payout.created', {
      payoutId,
      amount: row.amount,
      commissionCount: row.commissionIds.length,
      provider: this.provider.name,
      status: row.status,
    });
    return { created: true, payout: row };
  }

  /**
   * 应用通道侧状态变更（webhook 回调 / 轮询 / MANUAL 通道人工标记）。
   * 状态机把关：非法流转（重复回调/乱序）返回 false；FAILED/RETURNED 自动回滚佣金。
   */
  async applyProviderStatus(
    payoutId: string,
    status: PayoutStatus,
    opts?: { failureReason?: string; providerTransactionId?: string; now?: Date },
  ): Promise<boolean> {
    const storage = this.engine.storage;
    const payout = await storage.getPayout(payoutId);
    if (!payout) return false;
    if (!PAYOUT_TRANSITIONS[payout.status].includes(status)) {
      this.logger?.warn('commission.payout.transition_rejected', {
        payoutId,
        from: payout.status,
        to: status,
      });
      return false;
    }

    const now = opts?.now ?? new Date();
    // 条件更新:只有当前状态仍允许流转到目标状态才写入(并发回调 / 乱序回调的最后一道闸)
    const allowedFrom = (Object.keys(PAYOUT_TRANSITIONS) as PayoutStatus[]).filter((from) =>
      PAYOUT_TRANSITIONS[from].includes(status),
    );
    const updated = await storage.updatePayoutStatus(
      payoutId,
      {
        status,
        ...(opts?.providerTransactionId ? { providerTransactionId: opts.providerTransactionId } : {}),
        ...(opts?.failureReason ? { failureReason: opts.failureReason } : {}),
        ...(payout.processedAt ? {} : { processedAt: now }),
        ...(status === 'SUCCEEDED' ? { settledAt: now } : {}),
      },
      allowedFrom,
    );
    if (updated === false) {
      this.logger?.warn('commission.payout.transition_raced', { payoutId, to: status });
      return false;
    }

    if (ROLLBACK_STATUSES.includes(status)) {
      await this.rollbackCommissions(payout.commissionIds);
      this.logger?.warn('commission.payout.rolled_back', { payoutId, status });
    } else {
      this.logger?.info('commission.payout.status_updated', { payoutId, status });
      if (status === 'SUCCEEDED') await this.engine.publishPayoutSucceeded(payout.commissionIds);
    }
    return true;
  }

  /** 处理通道回调事件（Connect webhook / PayPal IPN）；无关事件返回 null */
  async handleProviderEvent(rawEvent: unknown): Promise<{ payoutId: string; status: PayoutStatus } | null> {
    const change = await this.provider.handleProviderEvent(rawEvent);
    if (!change) return null;
    await this.applyProviderStatus(change.payoutId, change.status);
    return change;
  }

  /**
   * 恢复卡在 CREATED 的打款(进程在「锁定佣金 / 落库」之后、「提交通道」之前崩溃,或提交结果不确定)。
   * 用同一个 payoutId(= 通道幂等键)重新提交:通道不会重复付款。
   * 超过 maxAgeMs(默认 20 小时,小于 Stripe 24h 幂等窗口)的不自动重提,交人工核对通道侧流水后用
   * applyProviderStatus 标记结果。产品侧 cron 周期调用即可。
   */
  async resumeCreatedPayouts(opts?: {
    olderThanMs?: number;
    maxAgeMs?: number;
    now?: Date;
  }): Promise<{ resumed: string[]; failed: string[]; needsManualReview: string[] }> {
    const storage = this.engine.storage;
    const now = opts?.now ?? new Date();
    const olderThanMs = opts?.olderThanMs ?? 5 * 60_000;
    const maxAgeMs = opts?.maxAgeMs ?? 20 * 3600_000;
    const result = { resumed: [] as string[], failed: [] as string[], needsManualReview: [] as string[] };

    const created = await storage.listPayouts({ status: 'CREATED', limit: 100 });
    for (const payout of created) {
      if (payout.provider !== this.provider.name) continue;
      const age = now.getTime() - payout.createdAt.getTime();
      if (age < olderThanMs) continue;
      if (age > maxAgeMs) {
        result.needsManualReview.push(payout.id);
        continue;
      }
      let receipt: ProviderReceipt;
      try {
        receipt = await this.provider.createPayout({
          payoutId: payout.id,
          referrerUserId: payout.referrerUserId,
          amount: payout.amount,
          currency: payout.currency,
        });
      } catch (err) {
        this.logger?.error('commission.payout.resume_failed', { payoutId: payout.id, error: String(err) });
        // 重提也被通道明确拒绝(比如收款账户已失效):确认失败并释放佣金，而不是永远卡在 CREATED
        if (isDefinitiveRejection(err)) await this.failPayout(payout, err, now).catch(() => undefined);
        result.failed.push(payout.id);
        continue;
      }
      try {
        if (!(await this.recordSubmission(payout, receipt, now))) continue; // 已被别的流程推进
        result.resumed.push(payout.id);
      } catch (err) {
        this.logger?.error('commission.payout.resume_failed', { payoutId: payout.id, error: String(err) });
        result.failed.push(payout.id);
      }
    }
    return result;
  }

  /**
   * 通道已接受提交后落库回执（条件更新：仍是 CREATED 才写，避免盖掉更快到达的回调）。
   * FAILED / RETURNED 的同步回执会回滚佣金；SUCCEEDED 才通知推荐人。返回 false = 状态已被别的流程推进。
   */
  private async recordSubmission(payout: PayoutRow, receipt: ProviderReceipt, now: Date): Promise<boolean> {
    const settled = receipt.status === 'SUCCEEDED';
    const updated = await this.engine.storage.updatePayoutStatus(
      payout.id,
      {
        status: receipt.status,
        providerTransactionId: receipt.providerTransactionId,
        processedAt: now,
        ...(settled ? { settledAt: now } : {}),
      },
      ['CREATED'],
    );
    if (updated === false) return false;
    payout.status = receipt.status;
    payout.providerTransactionId = receipt.providerTransactionId;
    payout.processedAt = now;
    if (settled) payout.settledAt = now;

    if (ROLLBACK_STATUSES.includes(receipt.status)) {
      await this.rollbackCommissions(payout.commissionIds);
      this.logger?.warn('commission.payout.rolled_back', { payoutId: payout.id, status: receipt.status });
    } else if (settled) {
      await this.engine.publishPayoutSucceeded(payout.commissionIds); // 资金确已到账才通知推荐人
    }
    return true;
  }

  /** 通道明确拒绝：打款置 FAILED（条件更新），无论落库是否成功都释放佣金 */
  private async failPayout(payout: PayoutRow, err: unknown, now: Date): Promise<void> {
    try {
      await this.engine.storage.updatePayoutStatus(
        payout.id,
        { status: 'FAILED', failureReason: String(err), processedAt: now },
        ['CREATED'],
      );
      payout.status = 'FAILED';
      payout.failureReason = String(err);
    } finally {
      await this.rollbackCommissions(payout.commissionIds);
    }
  }

  /** 打款失败/退回：关联佣金回滚 PAID → APPROVED（条件流转，天然幂等；已被退款追回的佣金不在 PAID，不会被复活） */
  private async rollbackCommissions(commissionIds: string[]): Promise<void> {
    for (const id of commissionIds) {
      await this.engine.storage.transitionCommissionStatus(id, ['PAID'], 'APPROVED');
    }
  }

  /** 收集候选佣金：显式 ID 逐条回查校验；缺省翻页取该推荐人全部 APPROVED（respectHoldPeriod 时再按冻结期过滤） */
  private async collectCandidates(input: CreatePayoutInput, now: Date): Promise<CommissionRow[]> {
    const storage = this.engine.storage;
    const settleable = (c: CommissionRow) =>
      c.status === 'APPROVED' && (!input.respectHoldPeriod || c.validUntil.getTime() <= now.getTime());

    if (input.commissionIds?.length) {
      const rows: CommissionRow[] = [];
      for (const id of input.commissionIds) {
        const row = await storage.getCommissionById(id);
        // 归属与状态(与冻结期，如开启)校验：不属于该推荐人 / 非 APPROVED / 仍在冻结期的静默剔除
        if (row && row.referrerUserId === input.referrerUserId && settleable(row)) rows.push(row);
      }
      return rows;
    }
    // 翻页直到取空(存储层可能把单页上限压得比请求的小,不能用「页不满」判断结束)
    const pageSize = 100;
    const out: CommissionRow[] = [];
    for (let offset = 0, pages = 0; pages < 10_000; offset += pageSize, pages += 1) {
      const page = await storage.listCommissionsByReferrer(input.referrerUserId, { limit: pageSize, offset });
      if (page.length === 0) break;
      out.push(...page.filter(settleable));
    }
    return out;
  }
}
