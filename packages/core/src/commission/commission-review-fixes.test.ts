/**
 * 二次审查发现的问题的回归测试:打款结果不确定、退款追回时打款在途、计佣中断后重放、规则整体替换、调度器隔离等。
 */
import { describe, expect, it, vi } from 'vitest';
import { CommissionEngine } from './engine.js';
import { ManualPayoutProvider, PayoutService } from './payouts.js';
import { runScheduledPayouts } from './payout-scheduler.js';
import { PayoutProviderError, isDefinitiveRejection } from './provider-errors.js';
import { ReferralService } from './referrals.js';
import { InMemoryCommissionStorage } from './storage-memory.js';
import type { CommissionConfig, CommissionRuleRow, PayoutProvider, PayoutStatus } from './types.js';

const CASH_RULE: CommissionRuleRow = {
  id: 'rule_cash',
  programId: 'default',
  planKey: null,
  triggerScope: 'FIRST_PAYMENT',
  tierLevel: null,
  components: [{ componentType: 'CASH_PERCENT', valueMode: 'FIXED', fixedValue: 0.2 }],
  commissionBase: 'GROSS_BASED',
  platformFeeHandlingMode: 'CONSUMED_BY_PLATFORM',
  holdPeriodDays: 30,
  autoApproveUnderCents: null,
  requireReviewOverCents: null,
  isActive: true,
  priority: 0,
};

function setup(opts?: { provider?: PayoutProvider; rule?: Partial<CommissionRuleRow>; config?: Partial<CommissionConfig> }) {
  const storage = new InMemoryCommissionStorage();
  const referrals = new ReferralService({ storage });
  const config: CommissionConfig = { programId: 'default', storage, ...opts?.config };
  const engine = new CommissionEngine({ config });
  storage.addRule({ ...CASH_RULE, ...opts?.rule });
  const payouts = new PayoutService({ engine, provider: opts?.provider ?? new ManualPayoutProvider() });
  return { storage, referrals, engine, payouts, config };
}
type S = ReturnType<typeof setup>;

/** 为某推荐人产生一笔佣金(10000 × 20% = 2000),返回佣金 ID */
async function seed(s: S, orderId: string, referrer = 'referrer'): Promise<string> {
  const code = (await s.referrals.getOrCreateCode(referrer)).code;
  await s.referrals.bindReferee(`buyer_${orderId}`, code);
  await s.engine.calculateCommissions({
    userId: `buyer_${orderId}`,
    orderId,
    planKey: 'pro',
    planType: 'one_time',
    triggerScope: 'FIRST_PAYMENT',
    amountTotal: 10000,
    currency: 'USD',
  });
  return s.storage.allCommissions().find((c) => c.orderId === orderId)!.id;
}

function provider(over: Partial<PayoutProvider>): PayoutProvider {
  return {
    name: 'STRIPE_CONNECT',
    isRecipientReady: async () => ({ ready: true }),
    createPayout: async (i) => ({ providerTransactionId: `tr_${i.payoutId}`, status: 'SUCCEEDED' as PayoutStatus }),
    getPayoutStatus: async () => 'SUCCEEDED' as PayoutStatus,
    handleProviderEvent: async () => null,
    listTransactions: async () => [],
    ...over,
  };
}

describe('打款:通道结果不确定时不能回滚重付', () => {
  it('超时 / 网络错误 → 保持 CREATED、佣金保持 PAID;下一轮不会用新 payoutId 再付一次;resume 用同一幂等键补上', async () => {
    const calls: string[] = [];
    let healthy = false;
    const flaky = provider({
      createPayout: async (i) => {
        calls.push(i.payoutId);
        if (!healthy) throw new Error('socket hang up'); // 通道可能已经收到并付款
        return { providerTransactionId: 'tr_1', status: 'SUCCEEDED' as PayoutStatus };
      },
    });
    const s = setup({ provider: flaky });
    const c1 = await seed(s, 'o1');

    const first = await s.payouts.createPayout({ referrerUserId: 'referrer' });
    expect(first).toMatchObject({ created: true, reason: 'PROVIDER_UNCERTAIN' });
    expect(first.payout!.status).toBe('CREATED');
    expect(s.storage.getCommission(c1)!.status).toBe('PAID'); // 没有回滚

    // 佣金仍被锁在这笔打款里:再发起一次不会重复付款
    expect((await s.payouts.createPayout({ referrerUserId: 'referrer' })).reason).toBe('NO_PAYABLE_COMMISSIONS');
    expect(calls).toHaveLength(1);

    healthy = true;
    const resumed = await s.payouts.resumeCreatedPayouts({ olderThanMs: 0 });
    expect(resumed.resumed).toEqual([first.payout!.id]);
    expect(calls).toEqual([first.payout!.id, first.payout!.id]); // 同一个 payoutId = 同一个通道幂等键
    expect((await s.storage.getPayout(first.payout!.id))!.status).toBe('SUCCEEDED');
  });

  it('通道已受理但回执落库失败 → 同样保持 CREATED(不回滚),不是 FAILED', async () => {
    const s = setup({ provider: provider({}) });
    const c1 = await seed(s, 'o1');
    vi.spyOn(s.storage, 'updatePayoutStatus').mockRejectedValueOnce(new Error('db connection reset'));

    const result = await s.payouts.createPayout({ referrerUserId: 'referrer' });
    expect(result).toMatchObject({ created: true, reason: 'PROVIDER_UNCERTAIN' });
    expect(s.storage.getCommission(c1)!.status).toBe('PAID');
    expect((await s.storage.getPayout(result.payout!.id))!.status).toBe('CREATED');
  });

  it('通道明确拒绝(4xx / PayoutProviderError definitive)→ FAILED + 佣金回滚;分类函数', async () => {
    expect(isDefinitiveRejection(Object.assign(new Error('x'), { statusCode: 400 }))).toBe(true);
    expect(isDefinitiveRejection(Object.assign(new Error('x'), { statusCode: 429 }))).toBe(true);
    expect(isDefinitiveRejection(Object.assign(new Error('x'), { statusCode: 408 }))).toBe(false);
    expect(isDefinitiveRejection(Object.assign(new Error('x'), { statusCode: 409 }))).toBe(false);
    expect(isDefinitiveRejection(Object.assign(new Error('x'), { statusCode: 503 }))).toBe(false);
    expect(isDefinitiveRejection(Object.assign(new Error('x'), { type: 'StripeInvalidRequestError' }))).toBe(true);
    expect(isDefinitiveRejection(Object.assign(new Error('x'), { type: 'StripeConnectionError' }))).toBe(false);
    expect(isDefinitiveRejection(Object.assign(new Error('x'), { type: 'StripeIdempotencyError' }))).toBe(false);
    expect(isDefinitiveRejection(new PayoutProviderError('x', { definitive: true }))).toBe(true);
    expect(isDefinitiveRejection(new Error('plain'))).toBe(false);

    const s = setup({
      provider: provider({
        createPayout: async () => {
          throw new PayoutProviderError('bad recipient', { definitive: true });
        },
      }),
    });
    const c1 = await seed(s, 'o1');
    const result = await s.payouts.createPayout({ referrerUserId: 'referrer' });
    expect(result).toMatchObject({ created: false, reason: 'PROVIDER_ERROR' });
    expect(s.storage.getCommission(c1)!.status).toBe('APPROVED');
  });

  it('通道同步返回 FAILED → 佣金回滚(不会永远卡在 PAID)', async () => {
    const s = setup({
      provider: provider({
        createPayout: async (i) => ({ providerTransactionId: `tr_${i.payoutId}`, status: 'FAILED' as PayoutStatus }),
      }),
    });
    const c1 = await seed(s, 'o1');
    const result = await s.payouts.createPayout({ referrerUserId: 'referrer' });
    expect(result).toMatchObject({ created: false, reason: 'PROVIDER_ERROR' });
    expect(s.storage.getCommission(c1)!.status).toBe('APPROVED');
    expect((await s.storage.listPayouts())[0]!.status).toBe('FAILED');
  });

  it('insertPayout 抛错 → 已锁定的佣金被释放(不会留下没有打款记录的 PAID 佣金),错误照常抛出', async () => {
    const s = setup();
    const c1 = await seed(s, 'o1');
    vi.spyOn(s.storage, 'insertPayout').mockRejectedValueOnce(new Error('db down'));
    await expect(s.payouts.createPayout({ referrerUserId: 'referrer' })).rejects.toThrow('db down');
    expect(s.storage.getCommission(c1)!.status).toBe('APPROVED');
  });

  it('收款账户检查本身抛错 → PROVIDER_ERROR,不锁佣金、不整体崩溃', async () => {
    const s = setup({
      provider: provider({
        isRecipientReady: async () => {
          throw new Error('account deleted');
        },
      }),
    });
    const c1 = await seed(s, 'o1');
    expect(await s.payouts.createPayout({ referrerUserId: 'referrer' })).toMatchObject({ created: false, reason: 'PROVIDER_ERROR' });
    expect(s.storage.getCommission(c1)!.status).toBe('APPROVED');
  });

  it('resume:重提被通道明确拒绝 → 确认失败并释放佣金,而不是永远卡在 CREATED', async () => {
    let mode: 'timeout' | 'reject' = 'timeout';
    const s = setup({
      provider: provider({
        createPayout: async () => {
          if (mode === 'timeout') throw new Error('timeout');
          throw new PayoutProviderError('recipient gone', { definitive: true });
        },
      }),
    });
    const c1 = await seed(s, 'o1');
    const first = await s.payouts.createPayout({ referrerUserId: 'referrer' });
    mode = 'reject';
    const res = await s.payouts.resumeCreatedPayouts({ olderThanMs: 0 });
    expect(res.failed).toEqual([first.payout!.id]);
    expect((await s.storage.getPayout(first.payout!.id))!.status).toBe('FAILED');
    expect(s.storage.getCommission(c1)!.status).toBe('APPROVED');
  });

  it('已到账(SUCCEEDED)的打款被冲回 → RETURNED,佣金放回 APPROVED;Connect 部分冲回不触发', async () => {
    const s = setup({ provider: provider({}) });
    const c1 = await seed(s, 'o1');
    const { payout } = await s.payouts.createPayout({ referrerUserId: 'referrer' });
    expect(payout!.status).toBe('SUCCEEDED');
    expect(s.storage.getCommission(c1)!.status).toBe('PAID');

    expect(await s.payouts.applyProviderStatus(payout!.id, 'RETURNED')).toBe(true);
    expect(s.storage.getCommission(c1)!.status).toBe('APPROVED');
    expect(await s.payouts.applyProviderStatus(payout!.id, 'SUCCEEDED')).toBe(false); // RETURNED 是终态
  });

  it('respectHoldPeriod:只结算已过冻结期的佣金(默认不过滤,手动结算是管理员的明确动作)', async () => {
    const s = setup();
    const c1 = await seed(s, 'o1');
    const c2 = await seed(s, 'o2');
    const now = new Date();
    s.storage.getCommission(c1)!.validUntil = new Date(now.getTime() - 1000); // 已过冻结期
    s.storage.getCommission(c2)!.validUntil = new Date(now.getTime() + 86_400_000); // 仍在冻结期

    const result = await s.payouts.createPayout({ referrerUserId: 'referrer', respectHoldPeriod: true, now });
    expect(result.payout!.commissionIds).toEqual([c1]);
    expect(s.storage.getCommission(c2)!.status).toBe('APPROVED');

    const rest = await s.payouts.createPayout({ referrerUserId: 'referrer', now });
    expect(rest.payout!.commissionIds).toEqual([c2]);
  });
});

describe('退款追回:打款在途 / 产品奖励撤销重放', () => {
  it('退款时打款还在 PROCESSING → 佣金直接置 REFUNDED;该打款之后失败也不会被放回 APPROVED 重付', async () => {
    const s = setup();
    const c1 = await seed(s, 'o1');
    const { payout } = await s.payouts.createPayout({ referrerUserId: 'referrer' });
    expect(payout!.status).toBe('PROCESSING');

    const result = await s.engine.clawbackByOrder('o1');
    expect(result.paidRequiresManual).toEqual([]);
    expect(result.inFlightReversed).toEqual([{ commissionId: c1, payoutId: payout!.id }]);
    expect(s.storage.getCommission(c1)!.status).toBe('REFUNDED');

    await s.payouts.applyProviderStatus(payout!.id, 'FAILED');
    expect(s.storage.getCommission(c1)!.status).toBe('REFUNDED'); // 没有复活
  });

  it('退款时打款已到账 → 仍列入 paidRequiresManual(需人工追回)', async () => {
    const s = setup();
    const c1 = await seed(s, 'o1');
    const { payout } = await s.payouts.createPayout({ referrerUserId: 'referrer' });
    await s.payouts.applyProviderStatus(payout!.id, 'SUCCEEDED');

    const result = await s.engine.clawbackByOrder('o1');
    expect(result.paidRequiresManual).toEqual([c1]);
    expect(result.inFlightReversed).toBeUndefined();
    expect(s.storage.getCommission(c1)!.status).toBe('PAID');
  });

  it('产品奖励撤销 hook 失败后,同一个退款 webhook 重放能把撤销补上(refundedCount=0 也要重试)', async () => {
    const revoke = vi.fn().mockRejectedValueOnce(new Error('inventory down')).mockResolvedValue(undefined);
    const grant = vi.fn().mockResolvedValue({ granted: true });
    const s = setup({
      rule: { components: [{ componentType: 'PRODUCT', valueMode: 'FIXED', fixedValue: 2, productRef: 'sku_gift' }] },
      config: { hooks: { onProductRewardGrant: grant, onProductRewardRevoke: revoke } },
    });
    const c1 = await seed(s, 'o1');
    expect(s.storage.getCommission(c1)!.grantStatus).toBe('GRANTED');

    const first = await s.engine.clawbackByOrder('o1');
    expect(first.refundedCount).toBe(1);
    expect(s.storage.getCommission(c1)!.grantStatus).toBe('GRANTED'); // 撤销失败,保持待撤销

    const replay = await s.engine.clawbackByOrder('o1');
    expect(replay.refundedCount).toBe(0);
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(s.storage.getCommission(c1)!.grantStatus).toBe('REVOKED');
  });
});

describe('调度器:隔离、翻页、无隐藏上限', () => {
  it('某个推荐人的收款账户检查抛错,不影响排在后面的人', async () => {
    const s = setup({
      provider: provider({
        isRecipientReady: async (id: string) => {
          if (id === 'r_bad') throw new Error('Connect account deleted');
          return { ready: true };
        },
      }),
    });
    await seed(s, 'o_bad', 'r_bad'); // 先产生 → 排在最前
    await seed(s, 'o_ok', 'r_ok');

    const report = await runScheduledPayouts({ payouts: s.payouts, storage: s.storage, minPayoutThresholdCents: 0, respectHoldPeriod: false });
    expect(report.created.map((p) => p.referrerUserId)).toEqual(['r_ok']);
    expect(report.skipped).toEqual([expect.objectContaining({ referrerUserId: 'r_bad', reason: 'PROVIDER_ERROR' })]);
  });

  it('createPayout 直接抛错(如数据库故障)也只影响该分组', async () => {
    const s = setup();
    await seed(s, 'o1', 'r1');
    await seed(s, 'o2', 'r2');
    const real = s.payouts.createPayout.bind(s.payouts);
    vi.spyOn(s.payouts, 'createPayout').mockImplementation(async (input) => {
      if (input.referrerUserId === 'r1') throw new Error('db down');
      return real(input);
    });
    const report = await runScheduledPayouts({ payouts: s.payouts, storage: s.storage, minPayoutThresholdCents: 0, respectHoldPeriod: false });
    expect(report.created.map((p) => p.referrerUserId)).toEqual(['r2']);
    expect(report.skipped.map((x) => x.referrerUserId)).toEqual(['r1']);
  });

  it('存储层把单页上限压得比 pageSize 小也能扫完全部;默认一轮不限制打款笔数', async () => {
    const s = setup();
    for (let i = 0; i < 25; i += 1) await seed(s, `o${i}`, `r${i}`);
    const orig = s.storage.listCommissionsSince.bind(s.storage);
    s.storage.listCommissionsSince = async (since, opts) => orig(since, { ...opts, limit: Math.min(opts?.limit ?? 20, 7) });

    const report = await runScheduledPayouts({
      payouts: s.payouts,
      storage: s.storage,
      minPayoutThresholdCents: 0,
      respectHoldPeriod: false,
      pageSize: 50,
    });
    expect(report.scannedCommissions).toBe(25);
    expect(report.created).toHaveLength(25); // 旧默认一轮最多 20 笔
  });
});

describe('计佣:中断后重放要补做收尾,而不是跳过', () => {
  it('审核入队抛错(进程在落库之后崩溃)→ 重试时补入队并激活推荐关系', async () => {
    const s = setup({ rule: { requireReviewOverCents: 100 } }); // 2000 > 100 → 人工审核
    const code = (await s.referrals.getOrCreateCode('referrer')).code;
    await s.referrals.bindReferee('buyer', code);
    const calc = () =>
      s.engine.calculateCommissions({
        userId: 'buyer',
        orderId: 'o1',
        planKey: 'pro',
        planType: 'one_time',
        triggerScope: 'FIRST_PAYMENT',
        amountTotal: 10000,
        currency: 'USD',
      });

    vi.spyOn(s.storage, 'insertAuditQueueItem').mockRejectedValueOnce(new Error('crash'));
    await expect(calc()).rejects.toThrow('crash');
    expect(s.storage.allCommissions()).toHaveLength(1); // 佣金已落库,收尾没做完

    const retry = await calc();
    expect(retry.tiers[0]!.inserted).toBe(false);
    const commissionId = s.storage.allCommissions()[0]!.id;
    expect(s.storage.getAuditItem(commissionId)).toMatchObject({ commissionId, status: 'PENDING' }); // 补入队了
    expect((await s.storage.getActiveReferrer('buyer'))!.status).toBe('ACTIVE'); // 关系也补激活了
  });

  it('自动通过但当时没配产品发放 hook(PENDING_GRANT)→ 配好后重放即发放,且只发一次', async () => {
    const config: Partial<CommissionConfig> = {};
    const s = setup({
      rule: { components: [{ componentType: 'PRODUCT', valueMode: 'FIXED', fixedValue: 1, productRef: 'sku_gift' }] },
      config,
    });
    const c1 = await seed(s, 'o1');
    expect(s.storage.getCommission(c1)!.grantStatus).toBe('PENDING_GRANT');

    const grant = vi.fn().mockResolvedValue({ granted: true });
    s.config.hooks = { onProductRewardGrant: grant };
    const input = {
      userId: 'buyer_o1', orderId: 'o1', planKey: 'pro', planType: 'one_time' as const,
      triggerScope: 'FIRST_PAYMENT' as const, amountTotal: 10000, currency: 'USD',
    };
    await s.engine.calculateCommissions(input);
    expect(grant).toHaveBeenCalledTimes(1);
    expect(s.storage.getCommission(c1)!.grantStatus).toBe('GRANTED');
    await s.engine.calculateCommissions(input);
    expect(grant).toHaveBeenCalledTimes(1);
  });

  it('实时推送(events.publish)抛错不会让已落库的计佣整体失败', async () => {
    const s = setup({ config: { events: { publish: () => { throw new Error('bus down'); }, subscribe: () => () => {} } as never } });
    await expect(seed(s, 'o1')).resolves.toBeTruthy();
  });
});

describe('计佣金额', () => {
  it('浮点误差不再少给 1 分:100 × 0.29 = 29', async () => {
    const s = setup({ rule: { components: [{ componentType: 'CASH_PERCENT', valueMode: 'FIXED', fixedValue: 0.29 }] } });
    const code = (await s.referrals.getOrCreateCode('referrer')).code;
    await s.referrals.bindReferee('buyer', code);
    const res = await s.engine.calculateCommissions({
      userId: 'buyer', orderId: 'o1', planKey: 'pro', planType: 'one_time',
      triggerScope: 'FIRST_PAYMENT', amountTotal: 100, currency: 'USD',
    });
    expect(res.tiers[0]!.amount).toBe(29);
  });

  it('ORDER_AMOUNT 阶梯按订单毛额判档:刚好 $1000 的订单命中「$1000 以上」档(不因扣手续费落空)', async () => {
    const s = setup({
      rule: {
        commissionBase: 'NET_BASED',
        platformFeeHandlingMode: 'CONSUMED_BY_PLATFORM',
        components: [
          {
            componentType: 'CASH_PERCENT',
            valueMode: 'DYNAMIC',
            dynamicConfig: {
              driverVariable: 'ORDER_AMOUNT',
              ladder: [
                { from: 0, to: 100000, value: 0.1 },
                { from: 100000, to: null, value: 0.2 },
              ],
            },
          },
        ],
      },
    });
    const code = (await s.referrals.getOrCreateCode('referrer')).code;
    await s.referrals.bindReferee('buyer', code);
    const res = await s.engine.calculateCommissions({
      userId: 'buyer', orderId: 'o1', planKey: 'pro', planType: 'one_time',
      triggerScope: 'FIRST_PAYMENT', amountTotal: 100000, currency: 'USD',
    });
    expect(res.tiers[0]!.rateBreakdown[0]!.hitLadderStep).toBe(1);
  });

  it('PRODUCT 阶梯里取 0 的档位不送(以前仍按 1 份发放);FIXED 没填数量默认 1 份', async () => {
    const zero = setup({
      rule: {
        components: [
          {
            componentType: 'PRODUCT',
            valueMode: 'DYNAMIC',
            productRef: 'sku_gift',
            dynamicConfig: { driverVariable: 'PERIOD_INDEX', ladder: [{ from: 1, to: null, value: 0 }] },
          },
        ],
      },
    });
    const c0 = await seed(zero, 'o1');
    expect(zero.storage.getCommission(c0)!.grantStatus).toBe('NOT_APPLICABLE');

    const dflt = setup({ rule: { components: [{ componentType: 'PRODUCT', valueMode: 'FIXED', productRef: 'sku_gift' }] } });
    const c1 = await seed(dflt, 'o1');
    expect(dflt.storage.getCommission(c1)!.grantStatus).toBe('PENDING_GRANT');
  });
});

describe('规则整体替换(回滚配置版本)', () => {
  it('快照里的规则生效、不在快照里的停用但不删除;任何时刻都有规则可用', async () => {
    const s = setup();
    s.storage.addRule({ ...CASH_RULE, id: 'rule_extra', priority: 5 });
    await s.storage.replaceRules('default', [{ ...CASH_RULE, id: 'rule_snapshot', priority: 1 }]);

    const active = await s.storage.listActiveRules('default');
    expect(active.map((r) => r.id)).toEqual(['rule_snapshot']);
    // 不在快照里的规则被停用而不是删除(保留历史):内部 rules 数组里仍能找到
    const all = (s.storage as unknown as { rules: CommissionRuleRow[] }).rules;
    expect(all.find((r) => r.id === 'rule_extra')).toMatchObject({ isActive: false });
    expect(all.find((r) => r.id === 'rule_cash')).toMatchObject({ isActive: false });
  });
});
