import type { BillingContext } from './config.js';

/**
 * 两阶段幂等执行:认领 →(成功)标记完成 /(失败)释放认领并抛错,让 Stripe 重试时能重新进入。
 * 返回 'duplicate' 表示该阶段已经处理完成(或正由另一个实例处理)。
 */
export async function runOnce(
  ctx: BillingContext,
  claimKey: string,
  type: string,
  work: () => Promise<void>,
): Promise<'done' | 'duplicate'> {
  const claimed = await ctx.storage.claimEvent(claimKey, type, {
    leaseSeconds: ctx.config.webhookLeaseSeconds ?? 300,
  });
  if (!claimed) {
    ctx.logger.info('billing.webhook.duplicate_skipped', { eventId: claimKey, type });
    return 'duplicate';
  }
  try {
    await work();
  } catch (err) {
    try {
      await ctx.storage.releaseEvent?.(claimKey);
    } catch (releaseErr) {
      ctx.logger.error('billing.webhook.release_failed', { eventId: claimKey, err: String(releaseErr) });
    }
    throw err;
  }
  await ctx.storage.completeEvent?.(claimKey);
  return 'done';
}
