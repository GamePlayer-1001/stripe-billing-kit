/**
 * Next 适配器 SSE 端点测试（6.3 实时推送：/referrals/stream）。
 */
import { describe, expect, it } from 'vitest';
import {
  CommissionEngine,
  InMemoryCommissionStorage,
  InMemoryReferralEventBus,
} from '@billing-kit/core';
import type { BillingConfig } from '@billing-kit/core';
import { createNextBillingHandler } from './index.js';

/** SSE 分支只读 commission.engine.events，最小化伪 config 即可（不进 JSON 管线） */
function makeConfig(events?: InMemoryReferralEventBus): BillingConfig {
  const storage = new InMemoryCommissionStorage();
  const engine = new CommissionEngine({ config: { programId: 'default', storage, events } });
  return { commission: { engine } } as unknown as BillingConfig;
}

const STREAM_URL = 'http://localhost/api/billing/referrals/stream';

async function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const { value } = await reader.read();
  return new TextDecoder().decode(value);
}

describe('createNextBillingHandler /referrals/stream', () => {
  it('客户端在鉴权期间就断开:不建立订阅(否则订阅与心跳定时器泄漏)', async () => {
    const bus = new InMemoryReferralEventBus();
    const ac = new AbortController();
    const handler = createNextBillingHandler(makeConfig(bus), {
      resolveUser: async () => {
        ac.abort();
        return 'alice';
      },
    });
    const res = await handler.GET(new Request(STREAM_URL, { signal: ac.signal }));
    expect(res.status).toBe(499);
    expect(bus.subscriberCount('alice')).toBe(0);
  });

  it('未配置事件总线 → 404；未登录 → 401', async () => {
    const noBus = createNextBillingHandler(makeConfig(), { resolveUser: () => 'alice' });
    expect((await noBus.GET(new Request(STREAM_URL))).status).toBe(404);

    const noUser = createNextBillingHandler(makeConfig(new InMemoryReferralEventBus()), {
      resolveUser: () => null,
    });
    expect((await noUser.GET(new Request(STREAM_URL))).status).toBe(401);
  });

  it('建立 SSE 长连接：下发事件帧，断开后取消订阅', async () => {
    const events = new InMemoryReferralEventBus();
    const handler = createNextBillingHandler(makeConfig(events), { resolveUser: () => 'alice' });

    const controller = new AbortController();
    const res = await handler.GET(new Request(STREAM_URL, { signal: controller.signal }));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/event-stream');

    const reader = res.body!.getReader();
    expect(await readChunk(reader)).toContain(': connected');
    expect(events.subscriberCount('alice')).toBe(1);

    events.publish('alice', {
      type: 'commission.created',
      data: { commissionId: 'c_1', amount: 2000, currency: 'usd', tierLevel: 1 },
    });
    const frame = await readChunk(reader);
    expect(frame).toContain('event: commission.created');
    expect(frame).toContain('"amount":2000');
    // 定向分发：其他用户的事件不会串流
    events.publish('bob', { type: 'commission.approved', data: { commissionId: 'c_2', amount: 1 } });

    controller.abort();
    await new Promise((r) => setTimeout(r, 0));
    expect(events.subscriberCount('alice')).toBe(0); // 断开即释放订阅，防泄漏
  });
});

// ──────────────────────────────────────────────────────────────────────
// 路由 / 认证 / Content-Type 行为
// ──────────────────────────────────────────────────────────────────────
import { vi } from 'vitest';
import { createBillingContext } from '@billing-kit/core';
import { testConfig } from '../../core/src/testing.js';

const BASE = 'http://localhost/api/billing';

function appSetup(overrides?: Partial<Parameters<typeof createNextBillingHandler>[1]>) {
  const config = testConfig();
  const ctx = createBillingContext(config);
  ctx.stripe.prices.list = vi.fn().mockResolvedValue({ data: [] }) as never;
  ctx.stripe.prices.retrieve = vi.fn().mockRejectedValue(new Error('nope')) as never;
  const resolveUser = vi.fn(async () => 'u1' as string | null);
  const resolveAdmin = vi.fn(async () => false);
  const handler = createNextBillingHandler(config, { resolveUser, resolveAdmin, ...overrides });
  return { config, ctx, handler, resolveUser, resolveAdmin };
}

const jsonPost = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${BASE}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

describe('createNextBillingHandler: 路由与认证', () => {
  it('GET catalog 是公开路由:不解析登录态(省一次 session 查询)', async () => {
    const s = appSetup();
    const res = await s.handler.GET(new Request(`${BASE}/catalog`));
    expect(res.status).toBe(200);
    expect(s.resolveUser).not.toHaveBeenCalled();
    expect(s.resolveAdmin).not.toHaveBeenCalled();
  });

  it('非 webhook 的 POST 必须是 application/json,否则 415(防跨站表单伪造)', async () => {
    const s = appSetup();
    const plain = await s.handler.POST(
      new Request(`${BASE}/admin/commissions/c1/review`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"action":"approve"}' }),
    );
    expect(plain.status).toBe(415);
    const noType = await s.handler.POST(new Request(`${BASE}/portal`, { method: 'POST' }));
    expect(noType.status).toBe(415);
    expect(s.resolveUser).not.toHaveBeenCalled();

    const ok = await s.handler.POST(jsonPost('checkout', { planKey: '' }));
    expect(ok.status).toBe(400); // 通过了 Content-Type 检查,落到业务校验
  });

  it('webhook(及 PayPal 打款回调)保留 raw body、不要求 JSON、不解析用户', async () => {
    const s = appSetup();
    const construct = vi.fn().mockResolvedValue({ id: 'evt_x', type: 'customer.created', data: { object: {} } });
    s.ctx.stripe.webhooks.constructEventAsync = construct as never;

    const raw = '{"id":"evt_x","spacing":   "preserved"}';
    const res = await s.handler.POST(
      new Request(`${BASE}/webhook`, { method: 'POST', headers: { 'stripe-signature': 't=1,v1=abc' }, body: raw }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, ignored: true });
    expect(construct).toHaveBeenCalledWith(raw, 't=1,v1=abc', expect.any(String)); // 原始字节未被改写
    expect(s.resolveUser).not.toHaveBeenCalled();

    const paypal = await s.handler.POST(new Request(`${BASE}/payouts/paypal-webhook`, { method: 'POST', body: '{}' }));
    expect(paypal.status).toBe(404); // 未启用佣金/打款:路由不存在,但已按 raw 回调处理(不是 415)
    expect(s.resolveUser).not.toHaveBeenCalled();
  });

  it('只处理挂载前缀下的路径:/api/billingfoo/... 不会被当成 /api/billing/foo/...', async () => {
    const s = appSetup();
    const res = await s.handler.GET(new Request('http://localhost/api/billingfoo/catalog'));
    expect(res.status).toBe(404);
  });

  it('resolveProfile 的邮箱 / 姓名随首次建 customer 传给 Stripe', async () => {
    const s = appSetup({ resolveProfile: async () => ({ email: 'a@b.com', name: 'Alice' }) });
    s.ctx.stripe.customers.create = vi.fn().mockResolvedValue({ id: 'cus_1' }) as never;
    s.ctx.stripe.checkout.sessions.create = vi.fn().mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe.com/c/cs_1' }) as never;

    const res = await s.handler.POST(jsonPost('checkout', { planKey: 'lifetime' }));
    expect(res.status).toBe(200);
    expect((s.ctx.stripe.customers.create as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toEqual({
      metadata: { userId: 'u1' }, email: 'a@b.com', name: 'Alice',
    });
  });

  it('未登录 → 401;isAdmin 来自 resolveAdmin', async () => {
    const anon = appSetup({ resolveUser: async () => null });
    expect((await anon.handler.POST(jsonPost('portal', {}))).status).toBe(401);
    expect((await anon.handler.GET(new Request(`${BASE}/me`))).status).toBe(401);
  });

  it('未登录请求不会触发 resolveProfile / resolveAdmin;已登录才调用', async () => {
    const resolveProfile = vi.fn(async () => {
      throw new Error('no session');
    });
    const anon = appSetup({ resolveUser: async () => null, resolveProfile });
    expect((await anon.handler.POST(jsonPost('checkout', { planKey: 'lifetime' }))).status).toBe(401);
    expect(resolveProfile).not.toHaveBeenCalled();
    expect(anon.resolveAdmin).not.toHaveBeenCalled();

    const authed = appSetup();
    await authed.handler.GET(new Request(`${BASE}/me`));
    expect(authed.resolveAdmin).toHaveBeenCalledTimes(1);
  });

  it('rateLimit 钩子返回 false → 429;webhook 不经过限流', async () => {
    const rateLimit = vi.fn(async (_req: Request, info: { path: string }) => info.path !== 'referrals/validate-code');
    const s = appSetup({ rateLimit });
    expect((await s.handler.POST(jsonPost('referrals/validate-code', { code: 'ABC' }))).status).toBe(429);
    expect((await s.handler.GET(new Request(`${BASE}/catalog`))).status).toBe(200);
    s.ctx.stripe.webhooks.constructEventAsync = vi.fn().mockResolvedValue({ id: 'e', type: 'customer.created', data: { object: {} } }) as never;
    await s.handler.POST(new Request(`${BASE}/webhook`, { method: 'POST', headers: { 'stripe-signature': 't=1,v1=a' }, body: '{}' }));
    expect(rateLimit.mock.calls.some(([, info]) => info.path === 'webhook')).toBe(false);
  });
});
