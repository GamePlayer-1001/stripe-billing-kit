'use client';

import { Fragment, useMemo, useState } from 'react';
import { useBillingStatus, useCheckout, usePlans, usePortal, type CheckoutExtra } from './hooks.js';
import { formatMoney, toMinorUnits } from './format.js';
import type { CatalogPlan } from './types.js';

// ──────────────────────────────────────────────────────────────────────
// Headless core + default Tailwind styles (drop-in)
// ──────────────────────────────────────────────────────────────────────

/** Render props passed to renderPlan */
export interface PricingSectionRenderProps {
  checkout: (planKey: string, quantity?: number, extra?: CheckoutExtra) => Promise<void>;
  isPending: boolean;
}

/** 默认渲染器的文案(可整体或部分覆盖,用于多语言) */
export interface PricingLabels {
  subscribe: string;
  buy: string;
  startTrial: string;
  topUp: string;
  processing: string;
  quantity: string;
  days: string;
  amount: string;
  freeTrialDays: (days: number) => string;
  perInterval: (interval: 'day' | 'week' | 'month' | 'year', count: number) => string;
  credits: (n: number) => string;
  payAsYouGo: string;
}

const DEFAULT_LABELS: PricingLabels = {
  subscribe: '立即订阅',
  buy: '立即购买',
  startTrial: '开始免费试用',
  topUp: '立即充值',
  processing: '跳转中…',
  quantity: '数量',
  days: '天数',
  amount: '充值金额',
  freeTrialDays: (d) => `${d} 天免费试用`,
  perInterval: (interval, count) => {
    const unit = { day: '日', week: '周', month: '月', year: '年' }[interval];
    return count > 1 ? `/每 ${count} ${unit}` : `/${unit}`;
  },
  credits: (n) => `含 ${n} 点额度`,
  payAsYouGo: '按用量计费',
};

export interface PricingSectionProps {
  /**
   * headless mode: you define the markup for each plan.
   * If not provided, a built-in Tailwind renderer will be used automatically.
   */
  renderPlan?: (plan: CatalogPlan, actions: PricingSectionRenderProps) => React.ReactNode;
  renderLoading?: () => React.ReactNode;
  renderError?: (error: Error) => React.ReactNode;
  /** 外层容器标签(默认 div) */
  as?: keyof HTMLElementTagNameMap;
  className?: string;
  /** 内置渲染器的布局:cards = 响应式网格(默认),list = 纵向列表 */
  variant?: 'cards' | 'list';
  /** 隐藏当前用户已用过的一次性试用等不可再购买的套餐(默认 true;未登录时显示全部) */
  hideUnavailable?: boolean;
  /** 内置渲染器的文案覆盖 */
  labels?: Partial<PricingLabels>;
  /** 货币格式化 locale,默认取浏览器语言 */
  locale?: string;
}

function actionLabel(plan: CatalogPlan, labels: PricingLabels): string {
  switch (plan.type) {
    case 'subscription':
    case 'metered':
      return labels.subscribe;
    case 'trial_then_subscribe':
    case 'trial_no_convert':
    case 'first_trial':
      return labels.startTrial;
    case 'credit_variable':
      return labels.topUp;
    default:
      return labels.buy; // one_time / credit_package / daily
  }
}

/** 内置套餐卡片:按套餐类型渲染价格 / 试用徽标 / 数量或金额输入 */
function DefaultPlanCard({
  plan,
  labels,
  locale,
  isPending,
  onCheckout,
}: {
  plan: CatalogPlan;
  labels: PricingLabels;
  locale?: string;
  isPending: boolean;
  onCheckout: (planKey: string, quantity?: number, extra?: CheckoutExtra) => void;
}) {
  const variable = plan.type === 'credit_variable' ? plan.variable : null;
  const hasQuantity = plan.type === 'credit_package' || plan.type === 'daily';
  const [quantity, setQuantity] = useState(1);
  // 预填 10.00(夹在 [min, max] 内),而不是可能低至 0.01 的下限
  const [amountMajor, setAmountMajor] = useState<number>(
    variable ? Math.min(variable.max, Math.max(variable.min, 1000)) / 100 : 0,
  );

  const amountMinor = toMinorUnits(amountMajor);
  const amountValid = !variable || (amountMinor >= variable.min && amountMinor <= variable.max);

  const priceNode = (() => {
    if (variable) {
      return (
        <span className="text-xl font-semibold text-slate-900">
          {formatMoney(variable.min, variable.currency, locale)} – {formatMoney(variable.max, variable.currency, locale)}
        </span>
      );
    }
    if (plan.price.unitAmount === null) {
      return <span className="text-lg font-semibold text-slate-900">{labels.payAsYouGo}</span>;
    }
    return (
      <>
        <span className="text-3xl font-bold text-slate-900">
          {formatMoney(plan.price.unitAmount, plan.price.currency, locale)}
        </span>
        {plan.price.interval && (
          <span className="text-sm text-slate-600">
            {labels.perInterval(plan.price.interval, plan.price.intervalCount ?? 1)}
          </span>
        )}
      </>
    );
  })();

  return (
    <div className="rounded-lg border border-slate-200 p-6 shadow-sm hover:shadow-md transition-shadow bg-white">
      <h3 className="text-lg font-semibold text-slate-900">{plan.product.name}</h3>
      {plan.trialDays ? (
        <span className="mt-1 inline-block rounded bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">
          {labels.freeTrialDays(plan.trialDays)}
        </span>
      ) : null}
      <p className="mt-2 text-sm text-slate-600 min-h-[40px]">{plan.product.description ?? ''}</p>
      <div className="mt-4 flex items-baseline gap-2">{priceNode}</div>
      <ul className="mt-4 space-y-2 text-sm text-slate-700">
        {plan.creditAmount ? <li>✓ {labels.credits(plan.creditAmount)}</li> : null}
        {plan.product.marketingFeatures.slice(0, 6).map((f) => (
          <li key={f}>✓ {f}</li>
        ))}
      </ul>

      {hasQuantity && (
        <label className="mt-4 block text-sm text-slate-700">
          {plan.type === 'daily' ? labels.days : labels.quantity}
          <input
            type="number"
            min={1}
            step={1}
            value={quantity}
            onChange={(e) => setQuantity(Math.max(1, Math.floor(Number(e.target.value) || 1)))}
            className="mt-1 block w-24 rounded border border-slate-300 px-2 py-1"
          />
        </label>
      )}
      {variable && (
        <label className="mt-4 block text-sm text-slate-700">
          {labels.amount} ({variable.currency.toUpperCase()})
          <input
            type="number"
            min={variable.min / 100}
            max={variable.max / 100}
            step={0.01}
            value={amountMajor}
            onChange={(e) => setAmountMajor(Number(e.target.value))}
            className="mt-1 block w-32 rounded border border-slate-300 px-2 py-1"
          />
        </label>
      )}

      <button
        type="button"
        onClick={() => onCheckout(plan.key, hasQuantity ? quantity : undefined, variable ? { amount: amountMinor } : undefined)}
        disabled={isPending || !amountValid}
        className="mt-6 w-full inline-flex justify-center items-center px-4 py-2.5 rounded-md bg-indigo-600 text-sm font-medium text-white hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-indigo-500 disabled:opacity-50"
      >
        {isPending ? labels.processing : actionLabel(plan, labels)}
      </button>
    </div>
  );
}

/** Pricing section: headless (renderPlan) or built-in cards */
export function PricingSection({
  renderPlan,
  renderLoading,
  renderError,
  as,
  className,
  variant = 'cards',
  hideUnavailable = true,
  labels,
  locale,
}: PricingSectionProps) {
  const { plans, isLoading, error } = usePlans();
  const { checkout, isPending, error: checkoutError } = useCheckout();
  const { status } = useBillingStatus();
  const Tag = (as ?? 'div') as 'div';
  const mergedLabels = useMemo(() => ({ ...DEFAULT_LABELS, ...labels }), [labels]);

  const visiblePlans = useMemo(() => {
    const unavailable = new Set(hideUnavailable ? (status?.unavailablePlans ?? []) : []);
    return plans.filter((p) => !unavailable.has(p.key));
  }, [plans, status, hideUnavailable]);

  if (isLoading) return <>{renderLoading?.() ?? null}</>;
  if (error) return <>{renderError?.(error) ?? null}</>;

  // checkout 会 reject(以便 headless 调用方处理);内置按钮在此统一吞掉并展示错误
  const safeCheckout = (planKey: string, quantity?: number, extra?: CheckoutExtra) => {
    checkout(planKey, quantity, extra).catch(() => undefined);
  };

  // Pure headless
  if (renderPlan) {
    return (
      <Tag className={className}>
        {visiblePlans.map((plan) => (
          <Fragment key={plan.key}>{renderPlan(plan, { checkout, isPending })}</Fragment>
        ))}
      </Tag>
    );
  }

  const layout = variant === 'list' ? 'flex flex-col gap-4' : 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6';
  return (
    <Tag className={className}>
      {checkoutError && (
        <p role="alert" className="mb-4 text-sm text-red-600">
          {checkoutError.message}
        </p>
      )}
      <div className={layout}>
        {visiblePlans.map((plan) => (
          <DefaultPlanCard
            key={plan.key}
            plan={plan}
            labels={mergedLabels}
            locale={locale}
            isPending={isPending}
            onCheckout={safeCheckout}
          />
        ))}
      </div>
    </Tag>
  );
}

// ──────────────────────────────────────────────────────────────────────
// Additional UI components
// ──────────────────────────────────────────────────────────────────────

export interface SubscriptionGateProps {
  feature: string;
  children: React.ReactNode;
  fallback?: React.ReactNode;
  loading?: React.ReactNode;
}

/** Frontend access gate (UX only; server must enforce with hasAccess too) */
export function SubscriptionGate({ feature, children, fallback, loading }: SubscriptionGateProps) {
  const { hasAccess, isLoading } = useBillingStatus();
  if (isLoading) return <>{loading ?? null}</>;
  return hasAccess(feature) ? <>{children}</> : <>{fallback ?? null}</>;
}

export interface BillingPortalButtonProps {
  children?: React.ReactNode;
  className?: string;
  onError?: (error: Error) => void;
}

/** "Manage subscription" button that opens Stripe Customer Portal */
export function BillingPortalButton({ children, className, onError }: BillingPortalButtonProps) {
  const { openPortal, isPending } = usePortal();
  return (
    <button
      type="button"
      className={className}
      disabled={isPending}
      onClick={() => openPortal().catch((err: Error) => onError?.(err))}
    >
      {children ?? '管理订阅'}
    </button>
  );
}
