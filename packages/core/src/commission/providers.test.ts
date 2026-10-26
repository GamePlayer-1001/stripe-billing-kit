/**
 * 打款通道单元测试（StripeConnectProvider + PayPalProvider）。
 * 通道 API 全部打桩：Stripe 用假 SDK 对象，PayPal 注入 fetchImpl。
 */
import { describe, expect, it, vi } from 'vitest';
import type Stripe from 'stripe';
import { StripeConnectProvider } from './provider-stripe-connect.js';
import { PayPalProvider, mapPayPalStatus } from './provider-paypal.js';

// ────────────── Stripe Connect ──────────────

function makeFakeStripe(overrides?: {
  account?: Partial<Stripe.Account>;
  transfer?: Partial<Stripe.Transfer>;
}) {
  const transfersCreate = vi.fn(async () => ({ id: 'tr_1', reversed: false, ...overrides?.transfer }));
  const listed: Array<Record<string, unknown>> = [];
  const stripe = {
    accounts: {
      retrieve: vi.fn(async () => ({
        payouts_enabled: true,
        details_submitted: true,
        ...overrides?.account,
      })),
    },
    transfers: {
      create: transfersCreate,
      // for await 用的异步可迭代对象
      list: () => ({
        async *[Symbol.asyncIterator]() {
          for (const t of listed) yield t;
        },
      }),
    },
  } as unknown as Stripe;
  return { stripe, transfersCreate, listed };
}

describe('StripeConnectProvider', () => {
  it('无 Connected Account → 未就绪，提示 onboarding', async () => {
    const { stripe } = makeFakeStripe();
    const provider = new StripeConnectProvider({ stripe, resolveAccountId: async () => null });
    expect(await provider.isRecipientReady('u1')).toEqual({
      ready: false,
      missingSteps: ['connect_onboarding'],
    });
  });

  it('payouts 未启用 → 未就绪并列出缺失步骤', async () => {
    const { stripe } = makeFakeStripe({ account: { payouts_enabled: false } });
    const provider = new StripeConnectProvider({ stripe, resolveAccountId: async () => 'acct_1' });
    expect(await provider.isRecipientReady('u1')).toEqual({
      ready: false,
      missingSteps: ['payouts_enabled'],
    });
  });

  it('createPayout 透传 idempotencyKey=payoutId（Layer 4）并返回 SUCCEEDED', async () => {
    const { stripe, transfersCreate } = makeFakeStripe();
    const provider = new StripeConnectProvider({ stripe, resolveAccountId: async () => 'acct_1' });
    const result = await provider.createPayout({
      payoutId: 'po_1',
      referrerUserId: 'u1',
      amount: 5000,
      currency: 'usd',
    });
    expect(result).toEqual({ providerTransactionId: 'tr_1', status: 'SUCCEEDED' });
    expect(transfersCreate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 5000, currency: 'usd', destination: 'acct_1' }),
      { idempotencyKey: 'po_1' },
    );
  });

  it('createPayout:币种一律小写传给 Stripe(佣金行里是大写 USD / CNY)', async () => {
    const { stripe, transfersCreate } = makeFakeStripe();
    const provider = new StripeConnectProvider({ stripe, resolveAccountId: async () => 'acct_1' });
    await provider.createPayout({ payoutId: 'po_2', referrerUserId: 'u1', amount: 1000, currency: 'CNY' });
    expect(transfersCreate).toHaveBeenCalledWith(expect.objectContaining({ currency: 'cny' }), { idempotencyKey: 'po_2' });
  });

  it('listTransactions 只返回本系统发起的转账(带 payoutId 元数据),平台上其它转账不参与对账', async () => {
    const { stripe, listed } = makeFakeStripe();
    listed.push(
      { id: 'tr_ours', amount: 5000, currency: 'usd', reversed: false, created: 1_800_000_000, metadata: { payoutId: 'po_1' } },
      { id: 'tr_other', amount: 999, currency: 'usd', reversed: false, created: 1_800_000_000, metadata: {} },
    );
    const provider = new StripeConnectProvider({ stripe, resolveAccountId: async () => 'acct_1' });
    const txs = await provider.listTransactions(new Date(0), new Date());
    expect(txs.map((t) => t.providerTransactionId)).toEqual(['tr_ours']);
  });

  it('transfer.reversed 事件 → RETURNED；无关事件 → null', async () => {
    const { stripe } = makeFakeStripe();
    const provider = new StripeConnectProvider({ stripe, resolveAccountId: async () => 'acct_1' });
    const reversed = await provider.handleProviderEvent({
      type: 'transfer.reversed',
      data: { object: { id: 'tr_1', reversed: true, metadata: { payoutId: 'po_1' } } },
    });
    expect(reversed).toEqual({ payoutId: 'po_1', status: 'RETURNED' });
    // 部分冲回(reversed=false)推荐人仍收到了大头,不算打款退回
    expect(
      await provider.handleProviderEvent({
        type: 'transfer.reversed',
        data: { object: { id: 'tr_1', reversed: false, amount_reversed: 100, metadata: { payoutId: 'po_1' } } },
      }),
    ).toBeNull();
    expect(await provider.handleProviderEvent({ type: 'invoice.paid', data: { object: {} } })).toBeNull();
  });
});

// ────────────── PayPal ──────────────

/** 按 URL 前缀路由的 fetch 打桩 */
function makeFakeFetch(routes: Array<{ match: string; body: unknown }>) {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request) => {
    const u = String(url);
    calls.push(u);
    const route = routes.find((r) => u.includes(r.match));
    if (!route) throw new Error(`未打桩的请求：${u}`);
    return {
      ok: true,
      status: 200,
      json: async () => route.body,
      text: async () => JSON.stringify(route.body),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const TOKEN_ROUTE = { match: '/v1/oauth2/token', body: { access_token: 'tok', expires_in: 3600 } };

function makePayPal(
  routes: Array<{ match: string; body: unknown }>,
  email: string | null = 'a@b.com',
  extra: { webhookId?: string } = {},
) {
  const { fetchImpl, calls } = makeFakeFetch([TOKEN_ROUTE, ...routes]);
  const provider = new PayPalProvider({
    clientId: 'cid',
    clientSecret: 'secret',
    mode: 'sandbox',
    resolveReceiverEmail: async () => email,
    fetchImpl,
    ...extra,
  });
  return { provider, calls };
}

const PAYPAL_HEADERS = {
  'paypal-auth-algo': 'SHA256withRSA',
  'paypal-cert-url': 'https://api.sandbox.paypal.com/cert',
  'paypal-transmission-id': 'tid',
  'paypal-transmission-sig': 'sig',
  'paypal-transmission-time': '2026-10-25T00:00:00Z',
};
const VERIFY_OK = { match: '/v1/notifications/verify-webhook-signature', body: { verification_status: 'SUCCESS' } };
const VERIFY_FAIL = { match: '/v1/notifications/verify-webhook-signature', body: { verification_status: 'FAILURE' } };

describe('PayPalProvider', () => {
  it('未填收款邮箱 → 未就绪提示 paypal_email', async () => {
    const { provider } = makePayPal([], null);
    expect(await provider.isRecipientReady('u1')).toEqual({
      ready: false,
      missingSteps: ['paypal_email'],
    });
  });

  it('createPayout：sender_batch_id=payoutId，PENDING 映射为 PROCESSING', async () => {
    const { provider } = makePayPal([
      {
        match: '/v1/payments/payouts',
        body: { batch_header: { payout_batch_id: 'batch_1', batch_status: 'PENDING' } },
      },
    ]);
    const result = await provider.createPayout({
      payoutId: 'po_1',
      referrerUserId: 'u1',
      amount: 2050,
      currency: 'usd',
    });
    expect(result).toEqual({ providerTransactionId: 'batch_1', status: 'PROCESSING' });
  });

  it('getPayoutStatus 以 item 状态为准：UNCLAIMED；token 只取一次（缓存）', async () => {
    const { provider, calls } = makePayPal([
      {
        match: '/v1/payments/payouts/batch_1',
        body: {
          batch_header: { batch_status: 'SUCCESS' },
          items: [{ transaction_status: 'UNCLAIMED' }],
        },
      },
    ]);
    expect(await provider.getPayoutStatus('batch_1')).toBe('UNCLAIMED');
    expect(await provider.getPayoutStatus('batch_1')).toBe('UNCLAIMED');
    expect(calls.filter((u) => u.includes('/v1/oauth2/token'))).toHaveLength(1);
  });

  it('createPayout:金额按最小货币单位 ÷100 保留两位(USD / CNY 同为 2 位小数)', async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      calls.push({ url: u, body: String(init?.body ?? '') });
      const body = u.includes('oauth2') ? { access_token: 't', expires_in: 3600 } : { batch_header: { payout_batch_id: 'b', batch_status: 'PENDING' } };
      return { ok: true, status: 200, json: async () => body, text: async () => '' } as unknown as Response;
    }) as unknown as typeof fetch;
    const provider = new PayPalProvider({ clientId: 'c', clientSecret: 's', mode: 'sandbox', resolveReceiverEmail: async () => 'a@b.com', fetchImpl });
    await provider.createPayout({ payoutId: 'po_9', referrerUserId: 'u1', amount: 123456, currency: 'cny' });
    const payload = JSON.parse(calls.find((c) => c.url.includes('/v1/payments/payouts'))!.body);
    expect(payload.items[0].amount).toEqual({ value: '1234.56', currency: 'CNY' });
    expect(payload.sender_batch_header.sender_batch_id).toBe('po_9');
    expect(payload.items[0].sender_item_id).toBe('po_9');
  });

  describe('webhook:必须验签后才解析', () => {
    const event = (type: string) => JSON.stringify({ event_type: type, resource: { payout_item: { sender_item_id: 'po_1' } } });

    it('未配置 webhookId → 一律拒绝(绝不处理未验签事件,防伪造 FAILED 把佣金回滚后重复打款)', async () => {
      const { provider, calls } = makePayPal([]);
      await expect(provider.handleProviderEvent({ headers: PAYPAL_HEADERS, rawBody: event('PAYMENT.PAYOUTS-ITEM.FAILED') })).rejects.toThrow(/webhookId/);
      // 旧用法:直接传已解析的事件对象 —— 同样拒绝,且没有任何网络请求
      await expect(provider.handleProviderEvent({ event_type: 'PAYMENT.PAYOUTS-ITEM.FAILED' })).rejects.toThrow(/webhookId/);
      expect(calls).toHaveLength(0);
    });

    it('验签通过:RETURNED / FAILED / SUCCEEDED 映射;无关事件 null;验签请求带齐签名头与 webhook_id', async () => {
      const { provider, calls } = makePayPal([VERIFY_OK], 'a@b.com', { webhookId: 'WH-1' });
      expect(await provider.handleProviderEvent({ headers: PAYPAL_HEADERS, rawBody: event('PAYMENT.PAYOUTS-ITEM.RETURNED') })).toEqual({ payoutId: 'po_1', status: 'RETURNED' });
      expect(await provider.handleProviderEvent({ headers: PAYPAL_HEADERS, rawBody: event('PAYMENT.PAYOUTS-ITEM.SUCCEEDED') })).toEqual({ payoutId: 'po_1', status: 'SUCCEEDED' });
      expect(await provider.handleProviderEvent({ headers: PAYPAL_HEADERS, rawBody: JSON.stringify({ event_type: 'CHECKOUT.ORDER.APPROVED' }) })).toBeNull();
      expect(calls.some((u) => u.includes('verify-webhook-signature'))).toBe(true);
    });

    it('验签请求体包含 auth_algo / cert_url / transmission_* / webhook_id / webhook_event', async () => {
      const bodies: unknown[] = [];
      const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('verify-webhook-signature')) bodies.push(JSON.parse(String(init?.body)));
        const body = u.includes('oauth2') ? { access_token: 't', expires_in: 3600 } : { verification_status: 'SUCCESS' };
        return { ok: true, status: 200, json: async () => body, text: async () => '' } as unknown as Response;
      }) as unknown as typeof fetch;
      const provider = new PayPalProvider({ clientId: 'c', clientSecret: 's', mode: 'sandbox', resolveReceiverEmail: async () => null, fetchImpl, webhookId: 'WH-9' });
      await provider.handleProviderEvent({ headers: PAYPAL_HEADERS, rawBody: event('PAYMENT.PAYOUTS-ITEM.FAILED') });
      expect(bodies[0]).toMatchObject({
        auth_algo: 'SHA256withRSA',
        cert_url: 'https://api.sandbox.paypal.com/cert',
        transmission_id: 'tid',
        transmission_sig: 'sig',
        transmission_time: '2026-10-25T00:00:00Z',
        webhook_id: 'WH-9',
        webhook_event: { event_type: 'PAYMENT.PAYOUTS-ITEM.FAILED' },
      });
    });

    it('验签失败 / 入参形态不对 → 抛错', async () => {
      const bad = makePayPal([VERIFY_FAIL], 'a@b.com', { webhookId: 'WH-1' });
      await expect(bad.provider.handleProviderEvent({ headers: PAYPAL_HEADERS, rawBody: event('PAYMENT.PAYOUTS-ITEM.FAILED') })).rejects.toThrow(/验签失败/);
      await expect(bad.provider.handleProviderEvent({ event_type: 'x' })).rejects.toThrow(/headers, rawBody/);
      await expect(bad.provider.handleProviderEvent(null)).rejects.toThrow(/headers, rawBody/);
    });
  });

  it('对账用 lookupTransactions(按 payout_batch_id 精确查询);listTransactions 不再返回(Transaction Search 的 ID 与批次号不同源)', async () => {
    const { provider } = makePayPal([
      {
        match: '/v1/payments/payouts/batch_1',
        body: {
          batch_header: { payout_batch_id: 'batch_1', batch_status: 'SUCCESS', amount: { value: '20.50', currency: 'USD' }, time_created: '2026-07-10T00:00:00Z' },
          items: [{ transaction_status: 'SUCCESS' }],
        },
      },
    ]);
    expect(await provider.lookupTransactions(['batch_1'])).toEqual([
      { providerTransactionId: 'batch_1', amount: 2050, currency: 'usd', status: 'SUCCEEDED', createdAt: new Date('2026-07-10T00:00:00Z') },
    ]);
    expect(await provider.listTransactions()).toEqual([]);
  });

  it('mapPayPalStatus 状态归一', () => {
    expect(mapPayPalStatus('SUCCESS')).toBe('SUCCEEDED');
    expect(mapPayPalStatus('DENIED')).toBe('FAILED');
    expect(mapPayPalStatus('REVERSED')).toBe('RETURNED');
    expect(mapPayPalStatus('ONHOLD')).toBe('PROCESSING');
  });
});
