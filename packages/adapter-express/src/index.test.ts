/**
 * Express 适配器集成测试:真实起一个 express 应用,用 fetch 打到本机临时端口。
 * 覆盖:raw body 验签路径 / Content-Type 强制 / 公开路由不解析登录态 / 产品回调抛错不挂起请求 / 用户资料透传。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createBillingContext } from '@billing-kit/core';
import type { BillingConfig } from '@billing-kit/core';
import { testConfig } from '../../core/src/testing.js';
import { createExpressBillingRouter, type ExpressAdapterOptions } from './index.js';

const servers: Array<{ close(cb: () => void): unknown }> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined)))));
});

async function start(options?: Partial<ExpressAdapterOptions>, config: BillingConfig = testConfig()) {
  const ctx = createBillingContext(config);
  ctx.stripe.prices.list = vi.fn().mockResolvedValue({ data: [] }) as never;
  ctx.stripe.prices.retrieve = vi.fn().mockRejectedValue(new Error('nope')) as never;

  const resolveUser = vi.fn(async () => 'u1' as string | null);
  const resolveAdmin = vi.fn(async () => false);
  const app = express();
  app.use('/api/billing', createExpressBillingRouter(config, { resolveUser, resolveAdmin, ...options }));
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/billing`;
  return { base, ctx, resolveUser, resolveAdmin };
}

const postJson = (url: string, body: unknown) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('createExpressBillingRouter', () => {
  it('GET catalog 是公开路由:不解析登录态', async () => {
    const s = await start();
    const res = await fetch(`${s.base}/catalog`);
    expect(res.status).toBe(200);
    expect(s.resolveUser).not.toHaveBeenCalled();
    expect(s.resolveAdmin).not.toHaveBeenCalled();
  });

  it('webhook:拿到未被改写的原始字节(Buffer),且不解析用户 / 不要求 JSON', async () => {
    const s = await start();
    const construct = vi.fn().mockResolvedValue({ id: 'evt_x', type: 'customer.created', data: { object: {} } });
    s.ctx.stripe.webhooks.constructEventAsync = construct as never;

    const raw = '{"id":"evt_x",   "spacing":"preserved"}';
    const res = await fetch(`${s.base}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=abc' },
      body: raw,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, ignored: true });

    const [body, sig] = construct.mock.calls[0]!;
    expect(Buffer.isBuffer(body)).toBe(true);
    expect((body as Buffer).toString('utf8')).toBe(raw);
    expect(sig).toBe('t=1,v1=abc');
    expect(s.resolveUser).not.toHaveBeenCalled();
  });

  it('非 raw 的 POST 必须是 application/json,否则 415;JSON 正常走业务', async () => {
    const s = await start();
    const plain = await fetch(`${s.base}/admin/commissions/c1/review`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"action":"approve"}' });
    expect(plain.status).toBe(415);
    const noType = await fetch(`${s.base}/portal`, { method: 'POST' });
    expect(noType.status).toBe(415);
    expect(s.resolveUser).not.toHaveBeenCalled();

    const ok = await postJson(`${s.base}/checkout`, { planKey: '' });
    expect(ok.status).toBe(400);

    // 声明了 JSON 但 body 为空的 POST 也算合法(与 Next 适配器一致),不是 415
    const emptyJson = await fetch(`${s.base}/portal`, { method: 'POST', headers: { 'content-type': 'application/json' } });
    expect(emptyJson.status).not.toBe(415);
  });

  it('产品回调(resolveUser)抛错 → 返回 500 JSON,不挂起请求', async () => {
    const s = await start({ resolveUser: async () => { throw new Error('session store down'); } });
    const res = await postJson(`${s.base}/checkout`, { planKey: 'lifetime' });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'internal', message: '服务器内部错误' });
  });

  it('resolveProfile 的邮箱 / 姓名随首次建 customer 传给 Stripe', async () => {
    const s = await start({ resolveProfile: async () => ({ email: 'a@b.com', name: 'Alice' }) });
    s.ctx.stripe.customers.create = vi.fn().mockResolvedValue({ id: 'cus_1' }) as never;
    s.ctx.stripe.checkout.sessions.create = vi.fn().mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe.com/c/cs_1' }) as never;

    const res = await postJson(`${s.base}/checkout`, { planKey: 'lifetime' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: 'https://checkout.stripe.com/c/cs_1' });
    expect((s.ctx.stripe.customers.create as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toEqual({
      metadata: { userId: 'u1' }, email: 'a@b.com', name: 'Alice',
    });
  });

  it('未登录 401;SSE 未启用 404', async () => {
    const s = await start({ resolveUser: async () => null });
    expect((await postJson(`${s.base}/portal`, {})).status).toBe(401);
    expect((await fetch(`${s.base}/me`)).status).toBe(401);
    expect((await fetch(`${s.base}/referrals/stream`)).status).toBe(404);
  });

  it('非法 JSON / 超长请求体 → 4xx,不是 500', async () => {
    const s = await start();
    const bad = await fetch(`${s.base}/portal`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: 'invalid_request' });

    const big = await fetch(`${s.base}/portal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(200_000) }),
    });
    expect(big.status).toBe(413);
  });

  it('webhook 体超过 Express 默认的 100kb 也能收下(Stripe 事件可能很大),上限可配', async () => {
    const s = await start();
    const construct = vi.fn().mockResolvedValue({ id: 'evt_big', type: 'customer.created', data: { object: {} } });
    s.ctx.stripe.webhooks.constructEventAsync = construct as never;
    const body = JSON.stringify({ id: 'evt_big', pad: 'x'.repeat(150_000) });
    const res = await fetch(`${s.base}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=abc' },
      body,
    });
    expect(res.status).toBe(200);
    expect((construct.mock.calls[0]![0] as Buffer).length).toBe(body.length);

    const small = await start({ rawBodyLimit: '10kb' });
    const tooBig = await fetch(`${small.base}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=abc' },
      body,
    });
    expect(tooBig.status).toBe(413);
  });

  it('未登录请求不会触发 resolveProfile / resolveAdmin(它们常直接读 session,没有会话时会抛错)', async () => {
    const resolveProfile = vi.fn(async () => {
      throw new Error('no session');
    });
    const s = await start({ resolveUser: async () => null, resolveProfile });
    expect((await postJson(`${s.base}/checkout`, { planKey: 'lifetime' })).status).toBe(401);
    expect(resolveProfile).not.toHaveBeenCalled();
    expect(s.resolveAdmin).not.toHaveBeenCalled();
  });

  it('rateLimit 钩子返回 false → 429', async () => {
    const rateLimit = vi.fn(async (_req: unknown, info: { path: string }) => info.path !== 'referrals/validate-code');
    const s = await start({ rateLimit });
    const limited = await postJson(`${s.base}/referrals/validate-code`, { code: 'ABC' });
    expect(limited.status).toBe(429);
    expect((await fetch(`${s.base}/catalog`)).status).toBe(200);
  });
});
