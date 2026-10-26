/**
 * metered.ts
 * 按量计费（Stripe Meter）相关操作：
 *   - reportUsage  : 上报一次用量事件（每次消耗时调用）
 *   - getMeterUsage: 查询当前计费周期累计用量
 *
 * Stripe Meter 工作原理：
 *   1. 在 Stripe Dashboard > Billing > Meters 创建一个 Meter，取得 meterEventName
 *   2. PlanDef.meterEventName 对应此 Meter 的 event_name
 *   3. 每次用户消耗资源，调用 reportUsage 上报
 *   4. Stripe 月底按 Meter 汇总值出账
 */
import type { BillingContext } from './config.js';
import { createHash } from 'node:crypto';
import { BillingError, wrapStripeError } from './errors.js';
import { getOrCreateCustomer } from './customers.js';
import { listAll } from './paging.js';

export interface ReportUsageInput {
  /** 你系统的用户 ID */
  userId: string;
  /** config.plans 中对应的 planKey（metered 类型） */
  planKey: string;
  /** 本次消耗量（正整数，如 token 数、API 调用次数、字节数） */
  value: number;
  /**
   * 事件时间戳（Unix 秒）。留空表示当前时间；补报历史数据时填实际发生时间
   * （Stripe 允许最多 35 天内的历史事件，且不能超前超过 5 分钟）。
   */
  timestamp?: number;
  /** 额外维度标签（可选，用于 Stripe Meter 分组分析）；不能使用 value / customer 映射等保留 key */
  dimensions?: Record<string, string>;
  /**
   * 事件唯一标识(强烈建议传:如业务侧的请求 id / 账单行 id)。
   * 同一 identifier 的事件 Stripe 只计一次 —— 这是网络重试时防重复上报的正确手段。
   * 不传则每次调用都是一次独立的用量事件(并发的两次调用会各计一次)。
   */
  identifier?: string;
}

export interface ReportUsageResult {
  /** Stripe MeterEvent ID */
  eventId: string;
  /** 实际上报的时间戳（Unix 秒） */
  timestamp: number;
}

/**
 * 上报一次用量事件到 Stripe Meter。
 * 每次用户消耗资源（如调用 AI API、发一条消息、下载一份文件）时调用。
 */
export async function reportUsage(ctx: BillingContext, input: ReportUsageInput): Promise<ReportUsageResult> {
  const plan = ctx.plansByKey.get(input.planKey);
  if (!plan) throw new BillingError('invalid_plan', `未知 planKey: ${input.planKey}`);
  if (plan.type !== 'metered') {
    throw new BillingError('config', `planKey ${input.planKey} 不是 metered 类型，不能上报用量`);
  }
  if (!plan.meterEventName) {
    throw new BillingError('config', `planKey ${input.planKey} 未设置 meterEventName`);
  }
  if (!Number.isInteger(input.value) || input.value <= 0) {
    throw new BillingError('invalid_request', `reportUsage.value 必须是正整数，收到: ${input.value}`);
  }

  const valueKey = plan.meterValueKey ?? 'value';
  const customerKey = plan.meterCustomerKey ?? 'stripe_customer_id';
  for (const key of Object.keys(input.dimensions ?? {})) {
    if (key === valueKey || key === customerKey) {
      throw new BillingError('invalid_request', `dimensions 不能使用保留 key「${key}」`);
    }
  }

  // 时间窗口(过去 35 天 / 未来 5 分钟)由 Stripe 校验,这里只保证是合法的 Unix 秒。
  // 调用方没传 timestamp 时不发给 Stripe(Stripe 默认取接收时刻):请求参数因此在重试间保持一致,
  // 同一 identifier 的网络重试才能命中幂等缓存,而不是因为「now」变了被判成参数冲突。
  const ts = input.timestamp ?? Math.floor(Date.now() / 1000);
  if (!Number.isInteger(ts) || ts < 0) {
    throw new BillingError('invalid_request', 'timestamp 必须是 Unix 秒(整数)');
  }

  const stripeCustomerId = await getCustomerIdForUser(ctx, input.userId);
  let event;
  try {
    event = await ctx.stripe.v2.billing.meterEvents.create(
      {
        event_name: plan.meterEventName,
        payload: {
          ...(input.dimensions ?? {}),
          [valueKey]: String(input.value),
          [customerKey]: stripeCustomerId,
        },
        ...(input.timestamp !== undefined ? { timestamp: new Date(ts * 1000).toISOString() } : {}),
        ...(input.identifier ? { identifier: input.identifier } : {}),
      },
      input.identifier ? { idempotencyKey: usageIdempotencyKey(input.identifier) } : undefined,
    );
  } catch (err) {
    throw wrapStripeError(err, '上报用量失败');
  }

  ctx.logger.info('billing.metered.reported', {
    userId: input.userId,
    planKey: input.planKey,
    value: input.value,
    eventId: event.identifier,
    timestamp: ts,
  });

  return { eventId: event.identifier, timestamp: ts };
}

export interface GetMeterUsageInput {
  userId: string;
  planKey: string;
  /** 查询周期起始（ISO string 或 Unix 秒）；不填则取当前订阅周期开始(取不到时回退到 30 天前) */
  periodStart?: string | number;
  /** 查询周期结束（ISO string 或 Unix 秒）；不填则取当前时间 */
  periodEnd?: string | number;
}

export interface GetMeterUsageResult {
  /** 周期内累计用量 */
  totalUsage: number;
  periodStart: string;
  periodEnd: string;
}

/**
 * 查询用户在当前计费周期内的累计用量。
 * 用于向用户展示"已用 N/M tokens"之类的用量仪表盘。
 */
export async function getMeterUsage(ctx: BillingContext, input: GetMeterUsageInput): Promise<GetMeterUsageResult> {
  const plan = ctx.plansByKey.get(input.planKey);
  if (!plan) throw new BillingError('invalid_plan', `未知 planKey: ${input.planKey}`);
  if (plan.type !== 'metered') {
    throw new BillingError('config', `planKey ${input.planKey} 不是 metered 类型`);
  }
  if (!plan.meterId) {
    throw new BillingError('config', `planKey ${input.planKey} 未设置 meterId，无法查询用量`);
  }

  const customerId = await getCustomerIdForUser(ctx, input.userId);
  const now = Math.floor(Date.now() / 1000);
  const explicitStart = toUnixSec(input.periodStart);
  const start = floorToMinute(explicitStart ?? (await currentPeriodStart(ctx, input.userId, input.planKey)) ?? now - 30 * 24 * 3600);
  const end = floorToMinute(toUnixSec(input.periodEnd) ?? now);

  let totalUsage = 0;
  try {
    // 汇总结果分页返回:翻完所有页再求和
    const summaries = await listAll((startingAfter) =>
      ctx.stripe.billing.meters.listEventSummaries(plan.meterId!, {
        customer: customerId,
        start_time: start,
        end_time: end,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
    for (const summary of summaries) totalUsage += summary.aggregated_value;
  } catch (err) {
    throw wrapStripeError(err, '查询用量失败');
  }

  return {
    totalUsage,
    periodStart: new Date(start * 1000).toISOString(),
    periodEnd: new Date(end * 1000).toISOString(),
  };
}

// ── 内部工具函数 ──────────────────────────────────────────────────────────────

/** Stripe 幂等 key 上限 255 字符:超长 identifier 退化为哈希 */
function usageIdempotencyKey(identifier: string): string {
  const raw = `bk:usage:${identifier}`;
  return raw.length <= 240 ? raw : `bk:usage:${createHash('sha256').update(identifier).digest('hex')}`;
}

/** 从本地订阅副本(raw 为完整 Stripe subscription)取当前周期起点 */
async function currentPeriodStart(ctx: BillingContext, userId: string, planKey: string): Promise<number | undefined> {
  const { subs } = await ctx.storage.getEntitlementRows(userId);
  let latest: number | undefined;
  for (const sub of subs) {
    if (sub.planKey !== planKey || (sub.status !== 'active' && sub.status !== 'trialing' && sub.status !== 'past_due')) continue;
    const items = (sub.raw as { items?: { data?: Array<{ current_period_start?: number }> } } | undefined)?.items?.data ?? [];
    for (const item of items) {
      if (item.current_period_start && (latest === undefined || item.current_period_start > latest)) {
        latest = item.current_period_start;
      }
    }
  }
  return latest;
}

/** 从 storage 拿缓存的 Stripe customer ID（避免每次都打 getOrCreateCustomer） */
async function getCustomerIdForUser(ctx: BillingContext, userId: string): Promise<string> {
  const row = await ctx.storage.getCustomerByUserId(userId);
  if (row) return row.stripeCustomerId;
  // fallback：走完整创建流程
  return getOrCreateCustomer(ctx, userId);
}

/** Meter 汇总接口要求时间对齐到分钟 */
function floorToMinute(sec: number): number {
  return Math.floor(sec / 60) * 60;
}

/** 把 ISO string 或 Unix 秒统一转成 Unix 秒 */
function toUnixSec(v: string | number | undefined): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v === 'number') return v;
  return Math.floor(new Date(v).getTime() / 1000);
}
