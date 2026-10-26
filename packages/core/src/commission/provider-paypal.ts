/**
 * PayPal Payouts 打款通道（对应 docs/COMMISSION-SYSTEM-SPEC.md 6.4 / Phase 3）。
 *
 * 零额外依赖：直接用全局 fetch 调 PayPal REST API（Node 18+）。
 * - 推荐人 → PayPal 收款邮箱映射由产品侧注入（resolveReceiverEmail）；
 * - 幂等：sender_batch_id = payoutId（PayPal 侧同 batch id 不重复打款，Layer 4）；
 * - PayPal Payouts 为异步：PENDING/PROCESSING → SUCCESS/FAILED/UNCLAIMED；
 *   UNCLAIMED（邮箱未认领）30 天后自动退回 → RETURNED，
 *   PayoutService 收到后自动把关联佣金回滚为 APPROVED；
 * - 税务提示：走 PayPal 时平台需自行收集 W-9/W-8BEN（美国 $600/年 门槛）。
 */
import type { PayoutProvider, PayoutStatus, ProviderTransaction } from './types.js';
import { PayoutProviderError, isRejectionStatus } from './provider-errors.js';

export interface PayPalProviderOptions {
  clientId: string;
  clientSecret: string;
  /** sandbox 走 api-m.sandbox.paypal.com，live 走 api-m.paypal.com */
  mode: 'sandbox' | 'live';
  /** 推荐人 → PayPal 收款邮箱；未填写返回 null（isRecipientReady 提示补邮箱） */
  resolveReceiverEmail(referrerUserId: string): Promise<string | null>;
  /** 打款邮件主题（默认中文通用文案） */
  emailSubject?: string;
  /**
   * PayPal 开发者后台里该 webhook 的 ID。配置后 handleProviderEvent 会调用 PayPal 的验签接口校验事件真伪;
   * 未配置时 handleProviderEvent 直接拒绝(绝不处理未验签的事件 —— 伪造的 FAILED 事件会把佣金回滚后重复打款)。
   */
  webhookId?: string;
  /** 测试注入用；缺省用全局 fetch */
  fetchImpl?: typeof fetch;
}

/** 适配器把 PayPal webhook 的原始请求交给 handleProviderEvent 的形态(验签需要原始 body 与签名头) */
export interface PayPalWebhookRequest {
  headers: Record<string, string | undefined>;
  rawBody: string;
}

/** PayPal transaction_status / batch_status → 内部打款状态 */
export function mapPayPalStatus(status: string): PayoutStatus {
  switch (status.toUpperCase()) {
    case 'SUCCESS':
      return 'SUCCEEDED';
    case 'UNCLAIMED':
      return 'UNCLAIMED';
    case 'RETURNED':
    case 'REFUNDED':
    case 'REVERSED':
      return 'RETURNED';
    case 'FAILED':
    case 'DENIED':
    case 'BLOCKED':
    case 'CANCELED':
      return 'FAILED';
    // PENDING / PROCESSING / ONHOLD / NEW 等中间态
    default:
      return 'PROCESSING';
  }
}

/** PayPal webhook 事件类型 → 内部打款状态（无关事件返回 null） */
const PAYPAL_EVENT_STATUS: Record<string, PayoutStatus> = {
  'PAYMENT.PAYOUTS-ITEM.SUCCEEDED': 'SUCCEEDED',
  'PAYMENT.PAYOUTS-ITEM.FAILED': 'FAILED',
  'PAYMENT.PAYOUTS-ITEM.DENIED': 'FAILED',
  'PAYMENT.PAYOUTS-ITEM.BLOCKED': 'FAILED',
  'PAYMENT.PAYOUTS-ITEM.CANCELED': 'FAILED',
  'PAYMENT.PAYOUTS-ITEM.UNCLAIMED': 'UNCLAIMED',
  'PAYMENT.PAYOUTS-ITEM.RETURNED': 'RETURNED',
  'PAYMENT.PAYOUTS-ITEM.REFUNDED': 'RETURNED',
};

export class PayPalProvider implements PayoutProvider {
  readonly name = 'PAYPAL' as const;
  private readonly opts: PayPalProviderOptions;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  /** OAuth token 缓存（过期前 60 秒刷新） */
  private token: { value: string; expiresAt: number } | null = null;

  constructor(opts: PayPalProviderOptions) {
    this.opts = opts;
    this.baseUrl =
      opts.mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async getAccessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const basic = Buffer.from(`${this.opts.clientId}:${this.opts.clientSecret}`).toString('base64');
    const res = await this.fetchImpl(`${this.baseUrl}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    });
    if (!res.ok) {
      throw new PayoutProviderError(`PayPal OAuth 失败：HTTP ${res.status}`, {
        definitive: isRejectionStatus(res.status),
        statusCode: res.status,
      });
    }
    const data = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
    return this.token.value;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.getAccessToken();
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // sender_batch_id 重复 = 这个批次其实已经提交过(上次提交的响应丢了):结果不确定,不能当作失败回滚
      const duplicateBatch = /sender_batch_id|duplicate/i.test(text) && /already|duplicate|exist/i.test(text);
      throw new PayoutProviderError(`PayPal API 失败：${method} ${path} HTTP ${res.status} ${text}`, {
        definitive: isRejectionStatus(res.status) && !duplicateBatch,
        statusCode: res.status,
      });
    }
    return (await res.json()) as T;
  }

  /** 收款邮箱已填写即视为就绪（PayPal 无 onboarding 流程） */
  async isRecipientReady(referrerUserId: string): Promise<{ ready: boolean; missingSteps?: string[] }> {
    const email = await this.opts.resolveReceiverEmail(referrerUserId);
    return email ? { ready: true } : { ready: false, missingSteps: ['paypal_email'] };
  }

  async createPayout(input: {
    payoutId: string;
    referrerUserId: string;
    amount: number;
    currency: string;
  }): Promise<{ providerTransactionId: string; status: PayoutStatus }> {
    const email = await this.opts.resolveReceiverEmail(input.referrerUserId);
    if (!email) {
      throw new PayoutProviderError(`PayPal 收款邮箱未填写：${input.referrerUserId}`, { definitive: true });
    }
    // Layer 4：sender_batch_id = payoutId，PayPal 侧同 batch id 不重复打款
    const data = await this.request<{
      batch_header: { payout_batch_id: string; batch_status: string };
    }>('POST', '/v1/payments/payouts', {
      sender_batch_header: {
        sender_batch_id: input.payoutId,
        email_subject: this.opts.emailSubject ?? '您有一笔佣金到账',
      },
      items: [
        {
          recipient_type: 'EMAIL',
          receiver: email,
          amount: { value: (input.amount / 100).toFixed(2), currency: input.currency.toUpperCase() },
          sender_item_id: input.payoutId,
        },
      ],
    });
    return {
      providerTransactionId: data.batch_header.payout_batch_id,
      status: mapPayPalStatus(data.batch_header.batch_status),
    };
  }

  async getPayoutStatus(providerTransactionId: string): Promise<PayoutStatus> {
    const data = await this.request<{
      batch_header: { batch_status: string };
      items?: Array<{ transaction_status?: string }>;
    }>('GET', `/v1/payments/payouts/${providerTransactionId}`);
    // 单笔打款以 item 状态为准（UNCLAIMED 等只体现在 item 上），无 item 时退化用 batch 状态
    const itemStatus = data.items?.[0]?.transaction_status;
    return mapPayPalStatus(itemStatus ?? data.batch_header.batch_status);
  }

  /** 校验 PayPal webhook 签名(调用 PayPal verify-webhook-signature 接口) */
  private async verifyWebhook(req: PayPalWebhookRequest): Promise<boolean> {
    const h = (name: string) => req.headers[name] ?? req.headers[name.toUpperCase()];
    const result = await this.request<{ verification_status?: string }>(
      'POST',
      '/v1/notifications/verify-webhook-signature',
      {
        auth_algo: h('paypal-auth-algo'),
        cert_url: h('paypal-cert-url'),
        transmission_id: h('paypal-transmission-id'),
        transmission_sig: h('paypal-transmission-sig'),
        transmission_time: h('paypal-transmission-time'),
        webhook_id: this.opts.webhookId,
        webhook_event: JSON.parse(req.rawBody),
      },
    );
    return result.verification_status === 'SUCCESS';
  }

  /**
   * 处理 PayPal webhook（PAYMENT.PAYOUTS-ITEM.*）；sender_item_id 即 payoutId。
   * 入参必须是 PayPalWebhookRequest({ headers, rawBody }),先验签再解析;未配置 webhookId 或验签失败一律抛错。
   */
  async handleProviderEvent(rawEvent: unknown): Promise<{ payoutId: string; status: PayoutStatus } | null> {
    if (!this.opts.webhookId) {
      throw new Error('PayPalProvider 未配置 webhookId,拒绝处理未验签的 webhook 事件');
    }
    const req = rawEvent as PayPalWebhookRequest | null;
    if (!req || typeof req.rawBody !== 'string' || !req.headers) {
      throw new Error('PayPal webhook 需要传入 { headers, rawBody } 以便验签');
    }
    if (!(await this.verifyWebhook(req))) {
      throw new Error('PayPal webhook 验签失败');
    }
    const event = JSON.parse(req.rawBody) as {
      event_type?: string;
      resource?: { payout_item?: { sender_item_id?: string } };
    };
    const status = event.event_type ? PAYPAL_EVENT_STATUS[event.event_type] : undefined;
    const payoutId = event.resource?.payout_item?.sender_item_id;
    if (!status || !payoutId) return null;
    return { payoutId, status };
  }

  /**
   * 按批次号精确查询打款(对账用)。
   * 不用 Transaction Search:它返回的 transaction_id 与创建打款时拿到的 payout_batch_id 不是同一个 ID,无法匹配。
   */
  async lookupTransactions(providerTransactionIds: string[]): Promise<ProviderTransaction[]> {
    const out: ProviderTransaction[] = [];
    for (const id of providerTransactionIds) {
      const data = await this.request<{
        batch_header: {
          payout_batch_id: string;
          batch_status: string;
          amount?: { value: string; currency: string };
          time_created?: string;
        };
        items?: Array<{ transaction_status?: string }>;
      }>('GET', `/v1/payments/payouts/${encodeURIComponent(id)}`);
      const amount = data.batch_header.amount;
      out.push({
        providerTransactionId: data.batch_header.payout_batch_id,
        amount: amount ? Math.round(Number(amount.value) * 100) : 0,
        currency: (amount?.currency ?? 'USD').toLowerCase(),
        status: mapPayPalStatus(data.items?.[0]?.transaction_status ?? data.batch_header.batch_status),
        createdAt: data.batch_header.time_created ? new Date(data.batch_header.time_created) : new Date(),
      });
    }
    return out;
  }

  /**
   * 对账请使用 lookupTransactions(reconcilePayouts 会自动选用)。
   * Transaction Search 的 transaction_id 与 payout_batch_id 不同源,这里不再返回它以免误报。
   */
  async listTransactions(): Promise<ProviderTransaction[]> {
    return [];
  }
}
