/**
 * diagnostics.ts
 * 密钥权限自检。使用 Restricted Key(rk_)时,在上线 / 联调前调用一次,确认该 Key 对套件用到的 Stripe 资源
 * 有读权限;写权限无法在不产生副作用的前提下探测,以 requiredWrites 清单给出(配置到 Dashboard 即可)。
 *
 *   const report = await checkStripePermissions(billingConfig);
 *   console.table(report.checks);
 */
import type { BillingConfig } from './config.js';
import { createBillingContext } from './config.js';

export interface PermissionCheck {
  /** Dashboard 里该 Key 权限对应的资源名 */
  resource: string;
  /** 本套件在当前配置下是否必需 */
  required: boolean;
  /** 读探测是否通过 */
  ok: boolean;
  error?: string;
}

export interface PermissionReport {
  livemode: boolean;
  keyType: 'secret' | 'restricted';
  /** 所有必需项的读探测都通过 */
  ok: boolean;
  checks: PermissionCheck[];
  /** 当前配置下 Key 还需要的写权限(无法无副作用探测,请对照 Dashboard 勾选) */
  requiredWrites: string[];
}

export async function checkStripePermissions(config: BillingConfig): Promise<PermissionReport> {
  const ctx = createBillingContext(config);
  const hasType = (...types: string[]) => config.plans.some((p) => types.includes(p.type));
  const subscriptionPlans = hasType('subscription', 'trial_then_subscribe', 'trial_no_convert', 'first_trial', 'metered');
  const commission = !!config.commission;
  const connect = commission && config.commission?.payouts?.providerName === 'STRIPE_CONNECT';

  const probes: Array<{ resource: string; required: boolean; run: () => Promise<unknown> }> = [
    { resource: 'Prices (read)', required: true, run: () => ctx.stripe.prices.list({ limit: 1 }) },
    { resource: 'Products (read)', required: true, run: () => ctx.stripe.products.list({ limit: 1 }) },
    { resource: 'Customers (read)', required: true, run: () => ctx.stripe.customers.list({ limit: 1 }) },
    { resource: 'Checkout Sessions (read)', required: true, run: () => ctx.stripe.checkout.sessions.list({ limit: 1 }) },
    { resource: 'Subscriptions (read)', required: subscriptionPlans, run: () => ctx.stripe.subscriptions.list({ limit: 1 }) },
    { resource: 'Invoices (read)', required: commission && subscriptionPlans, run: () => ctx.stripe.invoices.list({ limit: 1 }) },
    { resource: 'Charges (read)', required: commission, run: () => ctx.stripe.charges.list({ limit: 1 }) },
    {
      resource: 'Customer portal (read)',
      required: subscriptionPlans,
      run: () => ctx.stripe.billingPortal.configurations.list({ limit: 1 }),
    },
    { resource: 'Billing meters (read)', required: hasType('metered'), run: () => ctx.stripe.billing.meters.list({ limit: 1 }) },
    { resource: 'Transfers (read)', required: connect, run: () => ctx.stripe.transfers.list({ limit: 1 }) },
    // 可选:迟到处理(故障恢复后事件乱序)时回查支付 / 争议状态。没有权限只是少一层保护，不影响主流程
    { resource: 'PaymentIntents (read)', required: false, run: () => ctx.stripe.paymentIntents.list({ limit: 1 }) },
    { resource: 'Disputes (read)', required: false, run: () => ctx.stripe.disputes.list({ limit: 1 }) },
  ];

  const checks: PermissionCheck[] = [];
  for (const probe of probes) {
    if (!probe.required) {
      checks.push({ resource: probe.resource, required: false, ok: true });
      continue;
    }
    try {
      await probe.run();
      checks.push({ resource: probe.resource, required: true, ok: true });
    } catch (err) {
      checks.push({ resource: probe.resource, required: true, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  const requiredWrites = ['Customers (write)', 'Checkout Sessions (write)'];
  if (subscriptionPlans) requiredWrites.push('Customer portal (write)');
  if (hasType('metered')) requiredWrites.push('Billing meter events (write)');
  if (connect) requiredWrites.push('Transfers (write)', 'Connected accounts (read)');

  return {
    livemode: ctx.livemode,
    keyType: config.stripe.secretKey.startsWith('rk_') ? 'restricted' : 'secret',
    ok: checks.every((c) => !c.required || c.ok),
    checks,
    requiredWrites,
  };
}
