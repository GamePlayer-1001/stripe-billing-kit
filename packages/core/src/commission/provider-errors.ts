/**
 * 打款通道错误分类。
 *
 * 「提交打款」这一步的异常有两种含义,处理方式完全不同:
 * - 通道明确拒绝(4xx 参数 / 鉴权 / 账户问题):钱没动 → 可以放心把佣金回滚为 APPROVED 以便重试;
 * - 结果不确定(超时 / 网络中断 / 5xx / 幂等冲突):通道可能已经付了款 → 绝不能回滚,
 *   否则下一轮会用新的 payoutId 再付一次。此时打款保持 CREATED,由 resumeCreatedPayouts 用同一幂等键重提。
 */

export class PayoutProviderError extends Error {
  /** true = 通道明确拒绝,资金没有动 */
  readonly definitive: boolean;
  readonly statusCode?: number;

  constructor(message: string, opts: { definitive: boolean; statusCode?: number; cause?: unknown }) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'PayoutProviderError';
    this.definitive = opts.definitive;
    this.statusCode = opts.statusCode;
  }
}

/** Stripe SDK 里「请求被拒绝、未执行」的错误类型;连接错误 / API 错误 / 幂等冲突不在其中(结果不确定) */
const STRIPE_REJECTION_TYPES: ReadonlySet<string> = new Set([
  'StripeInvalidRequestError',
  'StripeAuthenticationError',
  'StripePermissionError',
  'StripeRateLimitError',
  'StripeCardError',
]);

/** HTTP 状态码是否代表「请求被拒绝、未执行」:4xx,但 408(超时)与 409(冲突 / 幂等进行中)结果不确定 */
export function isRejectionStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 409;
}

/**
 * 通道抛出的错误是否为「明确拒绝」。无法判断的一律视为不确定(宁可停在 CREATED 等人工 / resume,也不重复付款)。
 */
export function isDefinitiveRejection(err: unknown): boolean {
  if (err instanceof PayoutProviderError) return err.definitive;
  if (!err || typeof err !== 'object') return false;
  const e = err as { type?: unknown; statusCode?: unknown; status?: unknown };
  if (typeof e.type === 'string' && e.type.startsWith('Stripe')) return STRIPE_REJECTION_TYPES.has(e.type);
  const status = typeof e.statusCode === 'number' ? e.statusCode : typeof e.status === 'number' ? e.status : undefined;
  return status !== undefined && isRejectionStatus(status);
}
