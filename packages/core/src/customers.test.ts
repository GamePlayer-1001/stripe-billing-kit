import { describe, expect, it, vi } from 'vitest';
import { createBillingContext } from './config.js';
import { getOrCreateCustomer, resolveUserByCustomerId } from './customers.js';
import { testConfig } from './testing.js';

function setup() {
  const ctx = createBillingContext(testConfig());
  const create = vi.fn().mockResolvedValue({ id: 'cus_new' });
  const retrieve = vi.fn();
  ctx.stripe.customers.create = create as never;
  ctx.stripe.customers.retrieve = retrieve as never;
  return { ctx, create, retrieve };
}

describe('getOrCreateCustomer', () => {
  it('首次创建:写入 metadata.userId 与可选的邮箱 / 姓名,落库映射;再次调用直接复用', async () => {
    const { ctx, create } = setup();
    expect(await getOrCreateCustomer(ctx, 'u1', { email: ' a@b.com ', name: 'Alice' })).toBe('cus_new');
    expect(create.mock.calls[0]![0]).toEqual({ metadata: { userId: 'u1' }, email: 'a@b.com', name: 'Alice' });
    expect(await ctx.storage.getCustomerByUserId('u1')).toEqual({ userId: 'u1', stripeCustomerId: 'cus_new' });

    expect(await getOrCreateCustomer(ctx, 'u1', { email: 'other@b.com' })).toBe('cus_new');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('无资料时不传 email / name;空白串视为无', async () => {
    const { ctx, create } = setup();
    await getOrCreateCustomer(ctx, 'u2', { email: '  ', name: '' });
    expect(create.mock.calls[0]![0]).toEqual({ metadata: { userId: 'u2' } });
  });

  it('幂等 key 带资料摘要:资料变化不会触发「同 key 不同参数」,同资料重试 key 相同', async () => {
    const a = setup();
    await getOrCreateCustomer(a.ctx, 'u3', { email: 'x@y.com' });
    const b = setup();
    await getOrCreateCustomer(b.ctx, 'u3', { email: 'x@y.com' });
    const c = setup();
    await getOrCreateCustomer(c.ctx, 'u3', { email: 'z@y.com' });
    const key = (s: ReturnType<typeof setup>) => s.create.mock.calls[0]![1].idempotencyKey as string;
    expect(key(a)).toBe(key(b));
    expect(key(a)).not.toBe(key(c));
    expect(key(a)).toMatch(/^bk:customer:u3:[0-9a-f]{8}$/);
  });
});

describe('resolveUserByCustomerId', () => {
  it('库里有映射直接返回,不回查 Stripe', async () => {
    const { ctx, retrieve } = setup();
    await ctx.storage.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_1' });
    expect(await resolveUserByCustomerId(ctx, 'cus_1')).toBe('u1');
    expect(retrieve).not.toHaveBeenCalled();
  });

  it('库里没有:回查 Stripe metadata.userId 并建立映射', async () => {
    const { ctx, retrieve } = setup();
    retrieve.mockResolvedValue({ id: 'cus_2', metadata: { userId: 'u2' } });
    expect(await resolveUserByCustomerId(ctx, 'cus_2')).toBe('u2');
    expect(await ctx.storage.getCustomerByStripeCustomerId('cus_2')).toEqual({ userId: 'u2', stripeCustomerId: 'cus_2' });
  });

  it('metadata.userId 已绑定了另一个 customer:不覆盖现有映射(防同账号下手工建的 customer 劫持)', async () => {
    const { ctx, retrieve } = setup();
    await ctx.storage.upsertCustomer({ userId: 'u3', stripeCustomerId: 'cus_real' });
    retrieve.mockResolvedValue({ id: 'cus_rogue', metadata: { userId: 'u3' } });

    expect(await resolveUserByCustomerId(ctx, 'cus_rogue')).toBeNull();
    expect(await ctx.storage.getCustomerByUserId('u3')).toEqual({ userId: 'u3', stripeCustomerId: 'cus_real' });
  });

  it('已删除 / 无 metadata / 查询失败 → null', async () => {
    const { ctx, retrieve } = setup();
    retrieve.mockResolvedValueOnce({ id: 'cus_d', deleted: true });
    expect(await resolveUserByCustomerId(ctx, 'cus_d')).toBeNull();
    retrieve.mockResolvedValueOnce({ id: 'cus_n', metadata: {} });
    expect(await resolveUserByCustomerId(ctx, 'cus_n')).toBeNull();
    retrieve.mockRejectedValueOnce(new Error('network'));
    expect(await resolveUserByCustomerId(ctx, 'cus_e')).toBeNull();
  });
});
