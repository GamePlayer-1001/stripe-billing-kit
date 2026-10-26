import type { BillingContext } from './config.js';
import { TRIAL_TYPES } from './config.js';
import { BillingError } from './errors.js';
import { featuresOf } from './plans.js';
import type { PurchaseRow, SubscriptionRow } from './storage/types.js';

export interface Entitlement {
  planKey: string;
  features: string[];
  source: 'subscription' | 'purchase';
  status: 'active' | 'trialing' | 'past_due' | 'canceled' | 'none';
  /** ISO 时间;买断为 null(永久);daily 通行证为到期时间 */
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  /** credit_package:当前购买剩余额度 */
  creditsRemaining?: number;
}

export interface BillingStatus {
  entitlements: Entitlement[];
  hasAccess: Record<string, boolean>;
  /**
   * 该用户当前不可再购买的套餐 key(已用过的一次性试用等)。
   * 前端定价页据此隐藏「只能订阅一次」的套餐(first_trial:订阅后不再显示)。
   */
  unavailablePlans: string[];
}

const DAY_MS = 24 * 3600 * 1000;

function narrowStatus(status: string): Entitlement['status'] {
  return status === 'active' || status === 'trialing' || status === 'past_due' || status === 'canceled'
    ? status
    : 'none';
}

/**
 * 订阅行是否授予权益。
 * - active / trialing:有效,但周期结束已超过宽限期(默认 24h)说明本地行陈旧(webhook 丢失),不授予;
 * - past_due:Stripe 扣款重试期。状态本身是权威(重试耗尽后 Stripe 会转 canceled/unpaid),
 *   不再叠加 period_end 截止,避免重试期内权益被提前切断。可用 pastDueKeepsAccess=false 关闭。
 */
export function subscriptionGrantsAccess(
  ctx: Pick<BillingContext, 'config'>,
  sub: Pick<SubscriptionRow, 'status' | 'currentPeriodEnd'>,
  now: number = Date.now(),
): boolean {
  if (sub.status === 'past_due') return ctx.config.pastDueKeepsAccess ?? true;
  if (sub.status !== 'active' && sub.status !== 'trialing') return false;
  const graceMs = (ctx.config.entitlementGraceHours ?? 24) * 3600 * 1000;
  if (sub.currentPeriodEnd && sub.currentPeriodEnd.getTime() < now - graceMs) return false;
  return true;
}

/** daily 通行证到期时间(createdAt + dailyDays × 24h);缺入账时间返回 null */
export function dailyPassExpiry(purchase: PurchaseRow): Date | null {
  if (!purchase.createdAt) return null;
  const days = Number(purchase.metadata?.['dailyDays'] ?? purchase.quantity ?? 1);
  return new Date(purchase.createdAt.getTime() + (Number.isFinite(days) && days > 0 ? days : 1) * DAY_MS);
}

function subMetadata(sub: SubscriptionRow): Record<string, unknown> {
  const raw = sub.raw as { metadata?: Record<string, unknown> } | null | undefined;
  return raw?.metadata ?? {};
}

/** 订阅行是否与某个 planKey 相关(当前套餐、metadata 声明的购买套餐、试用套餐) */
function subscriptionMentionsPlan(sub: SubscriptionRow, planKey: string): boolean {
  const meta = subMetadata(sub);
  return sub.planKey === planKey || meta['planKey'] === planKey || meta['trialPlanKey'] === planKey;
}

/** 纯读本地表,不打 Stripe API(性能关键路径) */
export async function getEntitlements(ctx: BillingContext, userId: string): Promise<BillingStatus> {
  const { subs, purchases } = await ctx.storage.getEntitlementRows(userId);
  const now = Date.now();
  const entitlements: Entitlement[] = [];

  for (const sub of subs) {
    const plan = ctx.plansByKey.get(sub.planKey);
    if (!plan) continue;
    if (!subscriptionGrantsAccess(ctx, sub, now)) continue;
    entitlements.push({
      planKey: plan.key,
      features: featuresOf(plan),
      source: 'subscription',
      status: narrowStatus(sub.status),
      currentPeriodEnd: sub.currentPeriodEnd?.toISOString() ?? null,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
    });
  }

  for (const purchase of purchases) {
    // 已退款 / 争议中的购买不授予权益
    if ((purchase.status ?? 'paid') !== 'paid') continue;
    const plan = ctx.plansByKey.get(purchase.planKey);
    if (!plan) continue;

    switch (plan.type) {
      case 'one_time':
        entitlements.push({
          planKey: plan.key,
          features: featuresOf(plan),
          source: 'purchase',
          status: 'active',
          currentPeriodEnd: null,
          cancelAtPeriodEnd: false,
        });
        break;
      case 'daily': {
        const expiry = dailyPassExpiry(purchase);
        if (!expiry || expiry.getTime() <= now) break;
        entitlements.push({
          planKey: plan.key,
          features: featuresOf(plan),
          source: 'purchase',
          status: 'active',
          currentPeriodEnd: expiry.toISOString(),
          cancelAtPeriodEnd: true,
        });
        break;
      }
      case 'credit_package': {
        const remaining = (purchase.creditsTotal ?? 0) - (purchase.creditsUsed ?? 0);
        if (remaining <= 0) break;
        entitlements.push({
          planKey: plan.key,
          features: featuresOf(plan),
          source: 'purchase',
          status: 'active',
          currentPeriodEnd: null,
          cancelAtPeriodEnd: false,
          creditsRemaining: remaining,
        });
        break;
      }
      // credit_variable:点数换算由业务代码在 onCheckoutCompleted 里完成,套件不授予 features
      default:
        break;
    }
  }

  const hasAccess: Record<string, boolean> = {};
  for (const plan of ctx.config.plans) {
    for (const feature of featuresOf(plan)) hasAccess[feature] ??= false;
  }
  for (const ent of entitlements) {
    for (const feature of ent.features) hasAccess[feature] = true;
  }

  const unavailablePlans = ctx.config.plans
    .filter((p) => TRIAL_TYPES.has(p.type) && !p.allowRepeatTrial && subs.some((s) => subscriptionMentionsPlan(s, p.key)))
    .map((p) => p.key);

  return { entitlements, hasAccess, unavailablePlans };
}

/** 业务代码的唯一付费墙入口:feature 传能力标签(如 'pro') */
export async function hasAccess(ctx: BillingContext, userId: string, feature: string): Promise<boolean> {
  const status = await getEntitlements(ctx, userId);
  return status.hasAccess[feature] === true;
}

// ══════════════════════════════════════════════════════════════
// 额度包（credit_package）工具函数
// ══════════════════════════════════════════════════════════════

/**
 * 查询用户剩余可用额度(仅统计已付款、未退款的额度包)。
 * 优先走 storage.getCreditBalance(内置 pg/prisma/memory 均为精确值);
 * 自定义存储未实现时,从 purchases 的 creditsTotal / creditsUsed 汇总。
 */
export async function getCreditBalance(ctx: BillingContext, userId: string): Promise<number> {
  if (ctx.storage.getCreditBalance) {
    const bal = await ctx.storage.getCreditBalance(userId);
    if (bal !== undefined) return bal;
  }
  const { purchases } = await ctx.storage.getEntitlementRows(userId);
  return purchases
    .filter((p) => (p.status ?? 'paid') === 'paid')
    .reduce((sum, p) => sum + Math.max(0, (p.creditsTotal ?? 0) - (p.creditsUsed ?? 0)), 0);
}

/**
 * 消耗用户额度（通常在每次 AI 调用 / 功能使用前调用），返回消耗后剩余余额；
 * 额度不足时 throw BillingError('insufficient_credits')。
 *
 * 扣减必须原子:由 storage.consumeCredit 实现(内置 pg/prisma/memory 已实现)。
 * 自定义存储若未实现会直接报 config 错误,而不是降级成非原子扣减 —— 并发下超扣 / 漏扣比报错更糟。
 */
export async function consumeUserCredit(ctx: BillingContext, userId: string, amount: number): Promise<number> {
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new BillingError('invalid_request', 'consumeUserCredit amount 必须是正整数');
  }
  if (!ctx.storage.consumeCredit) {
    throw new BillingError('config', 'storage 未实现 consumeCredit(原子扣减),无法使用额度包;请使用内置 pg/prisma 存储或自行实现');
  }
  return ctx.storage.consumeCredit(userId, amount);
}

// ══════════════════════════════════════════════════════════════
// 日付通行证（daily）工具函数
// ══════════════════════════════════════════════════════════════

/**
 * 检查用户的日付通行证是否仍在有效期内(购买时刻起算 dailyDays × 24h)。
 * @param planKey  对应 daily 类型的 planKey
 */
export async function isDailyPassActive(ctx: BillingContext, userId: string, planKey: string): Promise<boolean> {
  const plan = ctx.plansByKey.get(planKey);
  if (plan?.type !== 'daily') return false;

  const { purchases } = await ctx.storage.getEntitlementRows(userId);
  const now = Date.now();
  return purchases.some((p) => {
    if (p.planKey !== planKey || (p.status ?? 'paid') !== 'paid') return false;
    const expiry = dailyPassExpiry(p);
    return expiry !== null && now < expiry.getTime();
  });
}

// ══════════════════════════════════════════════════════════════
// 试用套餐工具函数
// ══════════════════════════════════════════════════════════════

/**
 * 用户是否订阅过(或参加过试用的)指定套餐。
 * 判定覆盖:订阅当前套餐、订阅 metadata 声明的购买套餐、试用套餐标记 —— 因此试用转正后依然能识别「用过该试用」。
 */
export async function hasSubscribedPlan(ctx: BillingContext, userId: string, planKey: string): Promise<boolean> {
  const { subs } = await ctx.storage.getEntitlementRows(userId);
  return subs.some((s) => subscriptionMentionsPlan(s, planKey));
}

/**
 * 用户是否已使用过指定的一次性试用套餐(first_trial 等)。
 * 依据订阅 metadata 的 trialPlanKey / isFirstTrial 标记(sync 落库的 raw 为完整 Stripe subscription)。
 */
export async function hasUsedFirstTrial(ctx: BillingContext, userId: string, planKey: string): Promise<boolean> {
  const { subs } = await ctx.storage.getEntitlementRows(userId);
  return subs.some((s) => {
    const meta = subMetadata(s);
    const raw = s.raw as { isFirstTrial?: unknown } | undefined;
    if (meta['trialPlanKey'] === planKey) return true;
    const flagged = meta['isFirstTrial'] === 'true' || raw?.isFirstTrial === 'true';
    return flagged && (meta['planKey'] === planKey || s.planKey === planKey);
  });
}

export { subscriptionMentionsPlan };
