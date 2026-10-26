export type BillingErrorCode =
  | 'config'
  | 'unauthorized'
  | 'forbidden'
  | 'invalid_plan'
  | 'invalid_request'
  | 'no_customer'
  | 'webhook_verification'
  | 'not_found'
  | 'stripe'
  | 'insufficient_credits'
  | 'already_subscribed'
  | 'trial_used'
  | 'busy';

const DEFAULT_STATUS: Record<BillingErrorCode, number> = {
  config: 500,
  unauthorized: 401,
  forbidden: 403,
  invalid_plan: 400,
  invalid_request: 400,
  no_customer: 404,
  webhook_verification: 400,
  not_found: 404,
  stripe: 502,
  insufficient_credits: 402,
  already_subscribed: 409,
  trial_used: 409,
  busy: 503,
};

export class BillingError extends Error {
  readonly code: BillingErrorCode;
  readonly status: number;

  constructor(code: BillingErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'BillingError';
    this.code = code;
    this.status = status ?? DEFAULT_STATUS[code];
  }
}

export function isBillingError(err: unknown): err is BillingError {
  return err instanceof BillingError;
}

/** stripe-node 抛出的错误(StripeError 家族)都带 `type: 'Stripe…Error'` */
export function isStripeError(err: unknown): err is Error & { type: string; code?: string; statusCode?: number } {
  if (!(err instanceof Error)) return false;
  const type = (err as unknown as { type?: unknown }).type;
  return typeof type === 'string' && type.startsWith('Stripe');
}

/**
 * 把 Stripe SDK 错误转成 BillingError(HTTP 层统一出口)。
 * Restricted Key(rk_)缺权限时 Stripe 的 message 已写明缺哪项权限,这里原样透出并加提示,
 * 方便测试阶段按提示补权限。
 */
export function wrapStripeError(err: unknown, context?: string): BillingError {
  const prefix = context ? `${context}:` : '';
  if (isStripeError(err)) {
    if (err.type === 'StripePermissionError') {
      return new BillingError(
        'stripe',
        `${prefix}Stripe Key 权限不足(使用 Restricted Key 时请在 Dashboard 为该 Key 勾选所需权限,清单见 docs/STRIPE-SETUP.md):${err.message}`,
      );
    }
    // 金额低于/高于 Stripe 允许范围是调用方输入问题(套件本身不设最低收款额,交给 Stripe 判定),按 400 返回并保留 Stripe 的原话
    if (err.code === 'amount_too_small' || err.code === 'amount_too_large') {
      return new BillingError('invalid_request', `${prefix}${err.message}`);
    }
    return new BillingError('stripe', `${prefix}${err.message}`);
  }
  return new BillingError('stripe', `${prefix}${String(err)}`);
}
