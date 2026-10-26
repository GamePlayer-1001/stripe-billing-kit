export interface CustomerRow {
  userId: string;
  stripeCustomerId: string;
}

export interface SubscriptionRow {
  stripeSubscriptionId: string;
  userId: string;
  planKey: string;
  status: string;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  raw: unknown;
}

/** 一次性购买的状态:paid 有效 / refunded 已全额退款 / disputed 拒付争议中 */
export type PurchaseStatus = 'paid' | 'refunded' | 'disputed';

export interface PurchaseRow {
  stripeSessionId: string;
  userId: string;
  planKey: string;
  amountTotal: number;
  currency: string;
  /** 购买(入账)时间。daily 有效期从它起算;存储层必须持久化 */
  createdAt?: Date;
  /** 扩展元数据(键值对),来自 Checkout Session metadata。约定 key:
   *  - 'dailyDays'    : 购买的天数（daily 模式）
   *  - 'creditAmount' : 本次购买的额度点数（credit_package 模式）
   *  - 'amountCents'  : 支付金额（credit_variable 模式）
   *  - 'quantity'     : 购买数量
   */
  metadata?: Record<string, string>;
  /** 默认 paid */
  status?: PurchaseStatus;
  /** 关联的 PaymentIntent(退款 / 争议事件据此回查购买记录) */
  paymentIntentId?: string | null;
  quantity?: number;
  /** credit_package:本次购买的总点数(creditAmount × quantity) */
  creditsTotal?: number;
  /** credit_package:已消耗点数(只由 consumeCredit 原子更新) */
  creditsUsed?: number;
}

/**
 * 持久化抽象:core 只依赖此接口。
 * 实现要求:
 * - claimEvent 必须原子(唯一约束/唯一键)。true = 本次认领成功,false = 已被处理或正在处理。
 *   认领后事件处于「处理中」:completeEvent 标记完成;releaseEvent 释放(处理失败时,让 Stripe 重试能重新进入);
 *   处理中超过 leaseSeconds 仍未完成(进程崩溃)的事件允许被重新认领。
 *   未实现 completeEvent/releaseEvent 的旧实现退化为「认领即永久去重」(失败的事件将不会被重试,不推荐)。
 * - insertPurchase 必须幂等(主键冲突时静默忽略),返回是否为新插入
 * - consumeCredit / getCreditBalance 使用额度包时必须实现(原子扣减),内置 pg/prisma/memory 均已实现
 */
export interface StorageAdapter {
  getCustomerByUserId(userId: string): Promise<CustomerRow | null>;
  getCustomerByStripeCustomerId(stripeCustomerId: string): Promise<CustomerRow | null>;
  upsertCustomer(row: CustomerRow): Promise<void>;
  claimEvent(eventId: string, type: string, opts?: { leaseSeconds?: number }): Promise<boolean>;
  /** 标记事件处理完成 */
  completeEvent?(eventId: string): Promise<void>;
  /** 释放事件(处理失败时调用,使其可被重新认领) */
  releaseEvent?(eventId: string): Promise<void>;
  upsertSubscription(row: SubscriptionRow): Promise<void>;
  insertPurchase(row: PurchaseRow): Promise<boolean | void>;
  getEntitlementRows(userId: string): Promise<{ subs: SubscriptionRow[]; purchases: PurchaseRow[] }>;
  /**
   * 退款 / 争议事件:按 PaymentIntent 更新购买状态,返回受影响条数。
   * `from` 给出时只更新当前状态在其中的记录(避免争议胜诉把已退款的购买恢复为 paid)。
   */
  setPurchaseStatusByPaymentIntent?(
    paymentIntentId: string,
    status: PurchaseStatus,
    from?: PurchaseStatus[],
  ): Promise<number>;
  /** 返回用户剩余可用额度(credit_package,仅统计 paid 购买)。未实现时 core 从 purchases 的 creditsTotal/creditsUsed 推算 */
  getCreditBalance?(userId: string): Promise<number | undefined>;
  /**
   * 原子扣减额度(先买先扣),返回扣减后余额;额度不足时 throw BillingError('insufficient_credits')且不得有任何部分扣减。
   * 使用 consumeUserCredit 时必须实现(core 不再提供非原子降级,避免并发超扣)。
   */
  consumeCredit?(userId: string, amount: number): Promise<number>;
  /**
   * 可选：分页列出全部 user ↔ customer 映射（reconcile 对账 cron 用）。
   * 实现要求排序稳定（如按 user_id），否则翻页会漏行。未实现时 reconcile() 直接报错。
   */
  listCustomers?(limit: number, offset: number): Promise<CustomerRow[]>;
}
