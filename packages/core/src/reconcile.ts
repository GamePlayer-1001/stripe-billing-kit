/**
 * reconcile.ts
 * 对账兜底(FR-17):全量比对 Stripe 与本地状态,修复 webhook 丢失导致的漂移。
 *
 * 1. 订阅:遍历 billing_customers 全表,对每个 stripeCustomerId 调 syncStripeToDb()
 *    (单一状态写入口,幂等)。Stripe 是唯一事实源,所以"对账"即"重新同步"。
 * 2. 一次性购买:订阅可由 customer 维度重建,但买断 / 额度包 / 日通行证只存在于 Checkout Session 里,
 *    所以额外扫描最近 N 天已完成的 Checkout Session,补录缺失的购买(幂等),并对「新补录」的购买补发
 *    onCheckoutCompleted 钩子(钩子语义为 at-least-once,须幂等)。
 *
 * 用法(产品侧挂 cron,如每天凌晨一次):
 *   const report = await reconcile(config);
 *   // { customers: 120, synced: 119, failed: 1, sessionsScanned: 40, purchasesRecovered: 1, durationMs: 8321 }
 */
import type { BillingContext } from './config.js';
import { BillingError } from './errors.js';
import { deliverCheckoutCompletedHook, recordPurchaseFromSession } from './purchases.js';
import { listAll } from './paging.js';
import { syncStripeToDb } from './sync.js';

export interface ReconcileOptions {
  /** 每页从存储层取多少个 customer,默认 100 */
  pageSize?: number;
  /** 相邻两个 customer 同步之间的间隔毫秒数,默认 50(控制 Stripe API 调用节奏) */
  delayMs?: number;
  /** 每同步完一个 customer 回调一次(可挂进度上报) */
  onProgress?: (done: number, failed: number) => void;
  /** 回扫最近多少天的 Checkout Session 补录一次性购买,默认 3(Stripe webhook 最长重试窗口);0 = 不扫 */
  recentSessionDays?: number;
  /** 只处理创建时间早于「现在 - N 分钟」的会话,避免与正在到达的 webhook 竞争,默认 30 */
  sessionMinAgeMinutes?: number;
  /** 补录购买后是否补发 onCheckoutCompleted 钩子,默认 true */
  replayHooks?: boolean;
}

export interface ReconcileReport {
  /** 扫描的 customer 总数 */
  customers: number;
  /** 成功同步数 */
  synced: number;
  /** 失败数(单个失败不中断全局,详情看日志) */
  failed: number;
  /** 回扫的已完成 Checkout Session 数 */
  sessionsScanned: number;
  /** 补录的一次性购买数(webhook 丢失被找回的) */
  purchasesRecovered: number;
  durationMs: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 全量对账。可重复调用(幂等);单个 customer 失败只记日志不中断。
 * 要求 storage 实现可选方法 listCustomers(内置 pg/prisma/memory 均已实现)。
 */
export async function reconcile(ctx: BillingContext, options?: ReconcileOptions): Promise<ReconcileReport> {
  if (!ctx.storage.listCustomers) {
    throw new BillingError('config', 'storage 未实现 listCustomers,无法执行 reconcile(内置 pg/prisma/memory 存储均支持,自定义存储请补实现)');
  }

  const pageSize = options?.pageSize ?? 100;
  const delayMs = options?.delayMs ?? 50;
  const startedAt = Date.now();

  let customers = 0;
  let synced = 0;
  let failed = 0;
  let offset = 0;

  ctx.logger.info('billing.reconcile.started', { pageSize, delayMs });

  for (;;) {
    const page = await ctx.storage.listCustomers(pageSize, offset);
    if (!page.length) break;
    offset += page.length;

    for (const customer of page) {
      customers += 1;
      try {
        await syncStripeToDb(ctx, customer.stripeCustomerId);
        synced += 1;
      } catch (err) {
        failed += 1;
        ctx.logger.error('billing.reconcile.customer_failed', {
          userId: customer.userId,
          stripeCustomerId: customer.stripeCustomerId,
          err: String(err),
        });
      }
      options?.onProgress?.(synced, failed);
      if (delayMs > 0) await sleep(delayMs);
    }

    // 最后一页(不满一页)→ 不用再翻
    if (page.length < pageSize) break;
  }

  const sessions = await reconcileRecentSessions(ctx, options);

  const report: ReconcileReport = {
    customers,
    synced,
    failed,
    sessionsScanned: sessions.scanned,
    purchasesRecovered: sessions.recovered,
    durationMs: Date.now() - startedAt,
  };
  ctx.logger.info('billing.reconcile.done', { ...report });
  return report;
}

async function reconcileRecentSessions(
  ctx: BillingContext,
  options?: ReconcileOptions,
): Promise<{ scanned: number; recovered: number }> {
  const days = options?.recentSessionDays ?? 3;
  if (days <= 0) return { scanned: 0, recovered: 0 };

  const nowSec = Math.floor(Date.now() / 1000);
  const gte = nowSec - days * 24 * 3600;
  const lte = nowSec - (options?.sessionMinAgeMinutes ?? 30) * 60;
  const replayHooks = options?.replayHooks ?? true;

  let scanned = 0;
  let recovered = 0;
  try {
    const sessions = await listAll(
      (startingAfter) =>
        ctx.stripe.checkout.sessions.list({
          created: { gte, lte },
          status: 'complete',
          limit: 100,
          ...(startingAfter ? { starting_after: startingAfter } : {}),
        }),
      5000,
    );
    for (const session of sessions) {
      scanned += 1;
      if (session.mode !== 'payment') continue;
      try {
        const result = await recordPurchaseFromSession(ctx, session);
        if (!result) continue;
        if (result.recorded) {
          recovered += 1;
          ctx.logger.warn('billing.reconcile.purchase_recovered', { sessionId: session.id });
        }
        // 钩子按会话只投递一次:即使购买行已被成功回跳页(sync)补录、webhook 却丢了,这里也会补发
        if (replayHooks && (await deliverCheckoutCompletedHook(ctx, session))) {
          ctx.logger.warn('billing.reconcile.hook_replayed', { sessionId: session.id });
        }
      } catch (err) {
        ctx.logger.error('billing.reconcile.session_failed', { sessionId: session.id, err: String(err) });
      }
    }
  } catch (err) {
    // 例如 Restricted Key 没有 Checkout Sessions 读权限:订阅对账不应因此失败
    ctx.logger.error('billing.reconcile.sessions_list_failed', { err: String(err) });
  }
  return { scanned, recovered };
}
