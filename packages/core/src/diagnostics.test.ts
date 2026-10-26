import { describe, expect, it, vi } from 'vitest';
import { createBillingContext } from './config.js';
import type { PlanDef } from './config.js';
import { checkStripePermissions } from './diagnostics.js';
import { testConfig } from './testing.js';

function stubAllReads(ctx: ReturnType<typeof createBillingContext>) {
  const ok = () => vi.fn().mockResolvedValue({ data: [] });
  ctx.stripe.prices.list = ok() as never;
  ctx.stripe.products.list = ok() as never;
  ctx.stripe.customers.list = ok() as never;
  ctx.stripe.checkout.sessions.list = ok() as never;
  ctx.stripe.subscriptions.list = ok() as never;
  ctx.stripe.invoices.list = ok() as never;
  ctx.stripe.charges.list = ok() as never;
  ctx.stripe.billingPortal.configurations.list = ok() as never;
  ctx.stripe.billing.meters.list = ok() as never;
  ctx.stripe.transfers.list = ok() as never;
}

describe('checkStripePermissions(Restricted Key 自检)', () => {
  it('rk_ 密钥:读探测全部通过 → ok,keyType=restricted,并列出需确认的写权限', async () => {
    const config = testConfig({ stripe: { secretKey: 'rk_test_abc', webhookSecret: 'whsec_1' } });
    const ctx = createBillingContext(config);
    stubAllReads(ctx);

    const report = await checkStripePermissions(config);
    expect(report.keyType).toBe('restricted');
    expect(report.livemode).toBe(false);
    expect(report.ok).toBe(true);
    expect(report.requiredWrites).toEqual(['Customers (write)', 'Checkout Sessions (write)', 'Customer portal (write)']);
  });

  it('缺权限的资源逐项列出(含 Stripe 返回的提示),且只把「当前配置必需」的算作失败', async () => {
    const config = testConfig({ stripe: { secretKey: 'rk_test_abc', webhookSecret: 'whsec_1' } });
    const ctx = createBillingContext(config);
    stubAllReads(ctx);
    ctx.stripe.subscriptions.list = vi.fn().mockRejectedValue(new Error("does not have the required permissions: 'rak_subscription_read'")) as never;
    ctx.stripe.invoices.list = vi.fn().mockRejectedValue(new Error('no invoice permission')) as never; // 未启用佣金 → 非必需

    const report = await checkStripePermissions(config);
    expect(report.ok).toBe(false);
    const sub = report.checks.find((c) => c.resource === 'Subscriptions (read)')!;
    expect(sub).toMatchObject({ required: true, ok: false });
    expect(sub.error).toContain('rak_subscription_read');
    const inv = report.checks.find((c) => c.resource === 'Invoices (read)')!;
    expect(inv).toMatchObject({ required: false, ok: true }); // 非必需项不探测,不影响结果
  });

  it('metered / 佣金 / Stripe Connect 打款会追加相应的必需项', async () => {
    const plans: PlanDef[] = [
      { key: 'm', type: 'metered', ref: { priceId: 'p' }, features: ['x'], meterEventName: 'e' },
      { key: 's', type: 'subscription', ref: { priceId: 'p2' }, features: ['x'] },
    ];
    const engineLike = { engine: {} as never, payouts: { providerName: 'STRIPE_CONNECT' } as never };
    const config = testConfig({ plans, commission: engineLike, stripe: { secretKey: 'sk_live_abc', webhookSecret: 'whsec_1' } });
    const ctx = createBillingContext(config);
    stubAllReads(ctx);

    const report = await checkStripePermissions(config);
    expect(report.keyType).toBe('secret');
    expect(report.livemode).toBe(true);
    const required = report.checks.filter((c) => c.required).map((c) => c.resource);
    expect(required).toEqual(
      expect.arrayContaining(['Billing meters (read)', 'Invoices (read)', 'Charges (read)', 'Transfers (read)']),
    );
    expect(report.requiredWrites).toEqual(
      expect.arrayContaining(['Billing meter events (write)', 'Transfers (write)', 'Connected accounts (read)']),
    );
  });
});
