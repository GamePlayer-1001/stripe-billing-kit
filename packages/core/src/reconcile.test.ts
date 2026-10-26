import { describe, expect, it, vi } from 'vitest';
import { createBillingContext } from './config.js';
import { deliverCheckoutCompletedHook, recordPurchaseFromSession } from './purchases.js';
import { reconcile } from './reconcile.js';
import { testConfig } from './testing.js';
import type { BillingConfig } from './config.js';

/** 构造带 N 个已落库 customer 的 ctx,并 mock subscriptions.list / checkout.sessions.list */
async function setup(customerCount: number, overrides?: Partial<BillingConfig>) {
  const ctx = createBillingContext(testConfig(overrides));
  for (let i = 0; i < customerCount; i++) {
    await ctx.storage.upsertCustomer({ userId: `u${String(i).padStart(3, '0')}`, stripeCustomerId: `cus_${i}` });
  }
  const subscriptionsList = vi.fn().mockImplementation((params: { customer: string }) =>
    Promise.resolve({
      data: [
        {
          id: `sub_for_${params.customer}`,
          status: 'active',
          cancel_at_period_end: false,
          metadata: { planKey: 'pro_monthly' },
          items: { data: [{ current_period_end: 1_800_000_000, price: { id: 'price_x', lookup_key: 'pro_monthly' } }] },
        },
      ],
      has_more: false,
    }),
  );
  ctx.stripe.subscriptions.list = subscriptionsList as never;
  const sessionsList = vi.fn().mockResolvedValue({ data: [], has_more: false });
  ctx.stripe.checkout.sessions.list = sessionsList as never;
  return { ctx, subscriptionsList, sessionsList };
}

describe('reconcile: 订阅对账', () => {
  it('遍历全部 customer 并把 Stripe 订阅真相写回本地', async () => {
    const { ctx, subscriptionsList } = await setup(3);
    const report = await reconcile(ctx, { delayMs: 0 });

    expect(report.customers).toBe(3);
    expect(report.synced).toBe(3);
    expect(report.failed).toBe(0);
    expect(subscriptionsList).toHaveBeenCalledTimes(3);

    // 漂移已修复:本地能查到 active 订阅
    const rows = await ctx.storage.getEntitlementRows('u001');
    expect(rows.subs[0]?.status).toBe('active');
    expect(rows.subs[0]?.planKey).toBe('pro_monthly');
  });

  it('分页遍历不漏行(pageSize 小于总数)', async () => {
    const { ctx } = await setup(5);
    const report = await reconcile(ctx, { pageSize: 2, delayMs: 0 });
    expect(report.customers).toBe(5);
    expect(report.synced).toBe(5);
  });

  it('单个 customer 失败不中断,计入 failed', async () => {
    const { ctx, subscriptionsList } = await setup(3);
    subscriptionsList.mockRejectedValueOnce(new Error('stripe boom'));

    const report = await reconcile(ctx, { delayMs: 0 });
    expect(report.customers).toBe(3);
    expect(report.synced).toBe(2);
    expect(report.failed).toBe(1);
  });

  it('onProgress 每个 customer 回调一次', async () => {
    const { ctx } = await setup(2);
    const onProgress = vi.fn();
    await reconcile(ctx, { delayMs: 0, onProgress });
    expect(onProgress).toHaveBeenCalledTimes(2);
    expect(onProgress).toHaveBeenLastCalledWith(2, 0);
  });

  it('storage 未实现 listCustomers 时报 config 错', async () => {
    const config = testConfig();
    delete (config.storage as { listCustomers?: unknown }).listCustomers;
    const ctx = createBillingContext(config);
    await expect(reconcile(ctx)).rejects.toMatchObject({ code: 'config' });
  });
});

describe('reconcile: 回扫 Checkout Session 补录丢失的一次性购买', () => {
  const lostSession = (over: Record<string, unknown> = {}) => ({
    id: 'cs_lost',
    mode: 'payment',
    status: 'complete',
    payment_status: 'paid',
    customer: 'cus_0',
    client_reference_id: 'u000',
    metadata: { userId: 'u000', planKey: 'lifetime', quantity: '1' },
    amount_total: 39900,
    currency: 'usd',
    payment_intent: 'pi_lost',
    ...over,
  });

  it('webhook 丢失的买断被补录,并补发 onCheckoutCompleted;再跑一次不重复', async () => {
    const hook = vi.fn();
    const { ctx, sessionsList } = await setup(1, { hooks: { onCheckoutCompleted: hook } });
    sessionsList.mockResolvedValue({ data: [lostSession()], has_more: false });

    const first = await reconcile(ctx, { delayMs: 0 });
    expect(first.sessionsScanned).toBe(1);
    expect(first.purchasesRecovered).toBe(1);
    expect(hook).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'cs_lost', planKey: 'lifetime' }));
    expect((await ctx.storage.getEntitlementRows('u000')).purchases).toHaveLength(1);

    const second = await reconcile(ctx, { delayMs: 0 });
    expect(second.purchasesRecovered).toBe(0);
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it('成功回跳页(sync)已补录购买、webhook 却丢了:reconcile 仍补发钩子,且只补发一次', async () => {
    const hook = vi.fn();
    const { ctx, sessionsList } = await setup(1, { hooks: { onCheckoutCompleted: hook } });
    const session = lostSession();
    sessionsList.mockResolvedValue({ data: [session], has_more: false });
    await recordPurchaseFromSession(ctx, session as never); // 模拟 sync 先落了库

    const first = await reconcile(ctx, { delayMs: 0 });
    expect(first.purchasesRecovered).toBe(0); // 购买不是 reconcile 补的
    expect(hook).toHaveBeenCalledTimes(1); // 但钩子没人发过,这里补上(credit_variable 的入账全靠它)
    expect(hook).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'cs_lost' }));

    await reconcile(ctx, { delayMs: 0 });
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it('webhook 已经投递过钩子 → reconcile 不会重复投递', async () => {
    const hook = vi.fn();
    const { ctx, sessionsList } = await setup(1, { hooks: { onCheckoutCompleted: hook } });
    const session = lostSession();
    sessionsList.mockResolvedValue({ data: [session], has_more: false });
    await deliverCheckoutCompletedHook(ctx, session as never); // webhook 路径
    await reconcile(ctx, { delayMs: 0 });
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it('钩子抛错 → 不记为已投递,下一次 reconcile 会重试', async () => {
    const hook = vi.fn().mockRejectedValueOnce(new Error('crm down')).mockResolvedValue(undefined);
    const { ctx, sessionsList } = await setup(1, { hooks: { onCheckoutCompleted: hook } });
    sessionsList.mockResolvedValue({ data: [lostSession()], has_more: false });
    await reconcile(ctx, { delayMs: 0 });
    await reconcile(ctx, { delayMs: 0 });
    expect(hook).toHaveBeenCalledTimes(2);
    await reconcile(ctx, { delayMs: 0 });
    expect(hook).toHaveBeenCalledTimes(2);
  });

  it('只扫描「最近 N 天、且早于 sessionMinAgeMinutes」的会话;分页翻完', async () => {
    const { ctx, sessionsList } = await setup(1);
    sessionsList
      .mockResolvedValueOnce({ data: [lostSession({ id: 'cs_a' })], has_more: true })
      .mockResolvedValueOnce({ data: [lostSession({ id: 'cs_b', metadata: { userId: 'u000', planKey: 'lifetime' } })], has_more: false });

    const report = await reconcile(ctx, { delayMs: 0, recentSessionDays: 2, sessionMinAgeMinutes: 10 });
    expect(report.sessionsScanned).toBe(2);
    const q = sessionsList.mock.calls[0]![0];
    const nowSec = Math.floor(Date.now() / 1000);
    expect(q.status).toBe('complete');
    expect(Math.abs(q.created.gte - (nowSec - 2 * 86400))).toBeLessThan(5);
    expect(Math.abs(q.created.lte - (nowSec - 600))).toBeLessThan(5);
    expect(sessionsList.mock.calls[1]![0]).toMatchObject({ starting_after: 'cs_a' });
  });

  it('延迟支付尚未到账 / 订阅模式 的会话不补录;replayHooks=false 不补发钩子;recentSessionDays=0 不扫描', async () => {
    const hook = vi.fn();
    const { ctx, sessionsList } = await setup(1, { hooks: { onCheckoutCompleted: hook } });
    sessionsList.mockResolvedValue({
      data: [lostSession({ id: 'cs_unpaid', payment_status: 'unpaid' }), lostSession({ id: 'cs_sub', mode: 'subscription' })],
      has_more: false,
    });
    const report = await reconcile(ctx, { delayMs: 0 });
    expect(report.sessionsScanned).toBe(2);
    expect(report.purchasesRecovered).toBe(0);

    sessionsList.mockResolvedValue({ data: [lostSession({ id: 'cs_quiet' })], has_more: false });
    const quiet = await reconcile(ctx, { delayMs: 0, replayHooks: false });
    expect(quiet.purchasesRecovered).toBe(1);
    expect(hook).not.toHaveBeenCalled();

    sessionsList.mockClear();
    const skipped = await reconcile(ctx, { delayMs: 0, recentSessionDays: 0 });
    expect(sessionsList).not.toHaveBeenCalled();
    expect(skipped.sessionsScanned).toBe(0);
  });

  it('会话列表读取失败(如 Restricted Key 无 Checkout Sessions 读权限)不影响订阅对账结果', async () => {
    const { ctx, sessionsList } = await setup(2);
    sessionsList.mockRejectedValue(new Error('permission denied'));
    const report = await reconcile(ctx, { delayMs: 0 });
    expect(report.synced).toBe(2);
    expect(report.sessionsScanned).toBe(0);
  });
});
