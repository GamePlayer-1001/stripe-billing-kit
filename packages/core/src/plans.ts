import type Stripe from 'stripe';
import type { BillingContext, PlanDef } from './config.js';
import { SUBSCRIPTION_MODE_TYPES, TRIAL_TYPES } from './config.js';

export interface PriceLike {
  id: string;
  lookup_key?: string | null;
}

/** plan 的 ref 是否指向该 price(lookup_key 或 price id) */
export function planMatchesPrice(plan: PlanDef, price: PriceLike): boolean {
  const ref = plan.ref as { lookupKey?: string; priceId?: string } | undefined;
  if (!ref) return false;
  if (ref.lookupKey && price.lookup_key === ref.lookupKey) return true;
  if (ref.priceId && price.id === ref.priceId) return true;
  return false;
}

/**
 * 实际计费所用价格归属的 plan:设置了 trialConvertsTo 的试用套餐,价格取自转正套餐;
 * 其余取自身。
 */
export function pricePlanOf(ctx: Pick<BillingContext, 'plansByKey'>, plan: PlanDef): PlanDef {
  if (plan.trialConvertsTo) {
    const target = ctx.plansByKey.get(plan.trialConvertsTo);
    if (target) return target;
  }
  return plan;
}

export interface SubscriptionPlanInput {
  items: ReadonlyArray<{ price?: PriceLike | string | null }>;
  metadata?: Record<string, string> | null;
  status?: string;
}

/**
 * subscription → planKey 的唯一解析入口(sync / webhook 钩子 / 佣金共用,避免各处口径不一致)。
 *
 * 规则(按序):
 * 1. 订阅 metadata 声明的 plan(trialPlanKey ?? planKey)且其计费价格确实在订阅 items 里 → 采用它;
 *    试用套餐:trialing 期间返回试用套餐自身(用其 features),试用结束返回转正套餐。
 *    若声明的 plan 与实际价格不符(例如用户在 Customer Portal 换了套餐)→ 忽略 metadata。
 * 2. 按价格反查:遍历 plans,非试用类优先(试用套餐与正式套餐共享同一 price 时,以正式套餐为准)。
 * 3. 订阅的价格不属于任何已配置 plan(典型:改价 —— 新建 Price / 转移 lookup_key / 改了 ref.priceId,
 *    存量订阅仍挂着旧价格)→ 回退到 metadata 声明的 plan,存量订阅不会因改价丢权益。
 * 4. 仍无法判定返回 null。
 */
export function resolvePlanKey(ctx: Pick<BillingContext, 'plansByKey'>, input: SubscriptionPlanInput): string | null {
  const prices: PriceLike[] = input.items
    .map((i) => (typeof i.price === 'string' ? { id: i.price } : i.price))
    .filter((p): p is PriceLike => Boolean(p));
  const matches = (plan: PlanDef | undefined): boolean => !!plan && prices.some((p) => planMatchesPrice(plan, p));

  const meta = input.metadata ?? {};
  const declaredKey = meta['trialPlanKey'] ?? meta['planKey'];
  const declared = declaredKey ? ctx.plansByKey.get(declaredKey) : undefined;
  const declaredResult = (): string | null => {
    if (!declared) return null;
    if (TRIAL_TYPES.has(declared.type)) {
      const target = declared.trialConvertsTo ? ctx.plansByKey.get(declared.trialConvertsTo) : declared;
      return input.status === 'trialing' ? declared.key : (target ?? declared).key;
    }
    return declared.key;
  };
  if (declared && matches(TRIAL_TYPES.has(declared.type) ? pricePlanOf(ctx, declared) : declared)) {
    return declaredResult();
  }

  const plans = [...ctx.plansByKey.values()];
  const ordered = [...plans.filter((p) => !TRIAL_TYPES.has(p.type)), ...plans.filter((p) => TRIAL_TYPES.has(p.type))];
  for (const plan of ordered) {
    if (matches(plan)) return plan.key;
  }
  // 价格不属于任何 plan:相信套件自己在 Checkout 时写进订阅的 metadata(改价场景)
  return declaredResult();
}

/** Stripe.Subscription → planKey */
export function subscriptionPlanKey(ctx: Pick<BillingContext, 'plansByKey'>, sub: Stripe.Subscription): string | null {
  return resolvePlanKey(ctx, {
    items: sub.items.data,
    metadata: sub.metadata,
    status: sub.status,
  });
}

/** 套餐解锁的能力标签(未配置视为空) */
export function featuresOf(plan: PlanDef): string[] {
  return plan.features ?? [];
}

export function isSubscriptionModePlan(plan: PlanDef | undefined): boolean {
  return !!plan && SUBSCRIPTION_MODE_TYPES.has(plan.type);
}
