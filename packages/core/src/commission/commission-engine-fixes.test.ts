/**
 * 佣金引擎修复项的回归测试:
 * 币种手续费 / 净额不为负 / 规则匹配具体度 / 审核阈值 / 产品奖励(审批后发放、幂等、可撤销)/
 * Level 1 自动审核接入绑定流程 / 本月转化口径 / 配置 Linter 与引擎同口径。
 */
import { describe, expect, it, vi } from 'vitest';
import { InMemoryCommissionStorage } from './storage-memory.js';
import { ReferralService } from './referrals.js';
import { CommissionEngine, calculateStripeFee, matchRule } from './engine.js';
import { lintCommissionConfig } from './config-linter.js';
import { withTablePrefix, pgCommissionStorage } from './storage-pg.js';
import type { CommissionConfig, CommissionRuleRow, RewardComponent } from './types.js';

function makeRule(storage: InMemoryCommissionStorage, overrides: Partial<CommissionRuleRow>): CommissionRuleRow {
  const rule: CommissionRuleRow = {
    id: overrides.id ?? `rule_${Math.random().toString(36).slice(2, 8)}`,
    programId: 'default',
    planKey: null,
    triggerScope: 'FIRST_PAYMENT',
    tierLevel: null,
    components: [],
    commissionBase: 'GROSS_BASED',
    platformFeeHandlingMode: 'CONSUMED_BY_PLATFORM',
    holdPeriodDays: 30,
    autoApproveUnderCents: null,
    requireReviewOverCents: null,
    isActive: true,
    priority: 0,
    ...overrides,
  };
  storage.addRule(rule);
  return rule;
}

const percent = (value: number, extra?: Partial<RewardComponent>): RewardComponent => ({
  componentType: 'CASH_PERCENT',
  valueMode: 'FIXED',
  fixedValue: value,
  ...extra,
});
const product = (ref = 'vip_month'): RewardComponent => ({ componentType: 'PRODUCT', valueMode: 'FIXED', fixedValue: 1, productRef: ref });

async function link(svc: ReferralService, referrer: string, referee: string) {
  const code = (await svc.getOrCreateCode(referrer)).code;
  const res = await svc.bindReferee(referee, code);
  if (!res.bound || !res.relationshipId) throw new Error(`bind failed: ${res.reason}`);
  return res.relationshipId;
}

function engineOf(storage: InMemoryCommissionStorage, over?: Partial<CommissionConfig>) {
  return new CommissionEngine({ config: { programId: 'default', storage, ...over } });
}

const order = (orderId: string, amountTotal = 10000, currency = 'USD') => ({
  userId: 'buyer',
  orderId,
  planKey: 'pro',
  planType: 'one_time' as const,
  triggerScope: 'FIRST_PAYMENT' as const,
  amountTotal,
  currency,
});

describe('手续费按币种估算(USD / CNY)', () => {
  const cfg = (stripeFee?: CommissionConfig['stripeFee']) => ({ stripeFee });

  it('USD 默认 2.9% + 30¢;CNY 默认 2.9% + 0;币种大小写不敏感;未知币种回退 USD 默认', () => {
    expect(calculateStripeFee(10000, cfg())).toBe(320);
    expect(calculateStripeFee(10000, cfg(), 'usd')).toBe(320);
    expect(calculateStripeFee(10000, cfg(), 'USD')).toBe(320);
    expect(calculateStripeFee(10000, cfg(), 'cny')).toBe(290);
    expect(calculateStripeFee(10000, cfg(), 'CNY')).toBe(290);
    expect(calculateStripeFee(10000, cfg(), 'eur')).toBe(320);
  });

  it('可按币种覆盖(byCurrency),也可全局覆盖;byCurrency 优先', () => {
    const fee = { percentRate: 0.03, fixedCents: 10, byCurrency: { cny: { percentRate: 0.006, fixedCents: 0 } } } as const;
    expect(calculateStripeFee(10000, cfg(fee), 'cny')).toBe(60);
    expect(calculateStripeFee(10000, cfg(fee), 'usd')).toBe(310); // 全局覆盖
    expect(calculateStripeFee(10000, cfg({ byCurrency: { usd: { fixedCents: 50 } } }), 'usd')).toBe(340); // 只覆盖固定费,比例沿用内置
  });

  it('引擎按订单币种计算手续费与净额(CNY ¥100.00 → 手续费 ¥2.90)', async () => {
    const storage = new InMemoryCommissionStorage();
    const svc = new ReferralService({ storage });
    await link(svc, 'referrer', 'buyer');
    makeRule(storage, { commissionBase: 'NET_BASED', components: [percent(0.2)] });

    const result = await engineOf(storage).calculateCommissions(order('o_cny', 10000, 'CNY'));
    expect(result.details?.stripeFee).toBe(290);
    expect(result.details?.netAmount).toBe(9710);
    expect(result.tiers[0]?.amount).toBe(Math.floor(9710 * 0.2));
  });

  it('小额订单手续费超过金额:净额与佣金都不为负', async () => {
    const storage = new InMemoryCommissionStorage();
    const svc = new ReferralService({ storage });
    await link(svc, 'referrer', 'buyer');
    makeRule(storage, { commissionBase: 'NET_BASED', components: [percent(0.2), { componentType: 'CASH_FIXED', valueMode: 'FIXED', fixedValue: -50 }] });

    const result = await engineOf(storage).calculateCommissions(order('o_tiny', 20)); // 20 美分 < 30¢ 固定费
    expect(result.details?.netAmount).toBe(0);
    expect(result.details?.platformRevenue).toBeGreaterThanOrEqual(0);
    expect(result.tiers[0]?.amount).toBe(0);
    expect(result.tiers[0]?.rateBreakdown.every((e) => e.cashContributionCents >= 0)).toBe(true);
  });
});

describe('matchRule: 具体度优先,priority 只在同具体度内裁决', () => {
  const rule = (over: Partial<CommissionRuleRow>): CommissionRuleRow => ({
    id: 'r', programId: 'default', planKey: null, triggerScope: 'FIRST_PAYMENT', tierLevel: null, components: [],
    commissionBase: 'NET_BASED', platformFeeHandlingMode: 'CONSUMED_BY_PLATFORM', holdPeriodDays: 30,
    autoApproveUnderCents: null, requireReviewOverCents: null, isActive: true, priority: 0, ...over,
  });
  const scope = { planKey: 'pro', triggerScope: 'FIRST_PAYMENT' as const, tierLevel: 1 };

  it('高 priority 的全局规则不会压过套餐专属规则', () => {
    const hit = matchRule(
      [rule({ id: 'global_vip', priority: 100 }), rule({ id: 'plan_specific', planKey: 'pro', priority: 0 })],
      scope,
    );
    expect(hit?.id).toBe('plan_specific');
  });

  it('planKey 一致时 tierLevel 精确优先;具体度也一致时按 priority', () => {
    expect(
      matchRule([rule({ id: 'any_tier', planKey: 'pro', priority: 50 }), rule({ id: 'tier1', planKey: 'pro', tierLevel: 1, priority: 0 })], scope)?.id,
    ).toBe('tier1');
    expect(
      matchRule([rule({ id: 'low', planKey: 'pro', priority: 1 }), rule({ id: 'high', planKey: 'pro', priority: 9 })], scope)?.id,
    ).toBe('high');
  });

  it('planKey / tierLevel / triggerScope 不匹配的规则被排除', () => {
    expect(matchRule([rule({ planKey: 'other' })], scope)).toBeNull();
    expect(matchRule([rule({ tierLevel: 2 })], scope)).toBeNull();
    expect(matchRule([rule({ triggerScope: 'RECURRING_PAYMENT' })], scope)).toBeNull();
  });
});

describe('审核阈值', () => {
  async function calc(overrides: Partial<CommissionRuleRow>, amountTotal = 10000) {
    const storage = new InMemoryCommissionStorage();
    const svc = new ReferralService({ storage });
    await link(svc, 'referrer', 'buyer');
    makeRule(storage, { components: [percent(0.2)], ...overrides }); // 佣金 = 20%
    return engineOf(storage).calculateCommissions(order('o_rv', amountTotal));
  }

  it('autoApproveUnderCents:佣金低于该值自动通过,达到该值走人工审核', async () => {
    expect((await calc({ autoApproveUnderCents: 2500 })).tiers[0]).toMatchObject({ amount: 2000, status: 'APPROVED', reviewStatus: 'AUTO_APPROVED' });
    expect((await calc({ autoApproveUnderCents: 2000 })).tiers[0]).toMatchObject({ amount: 2000, status: 'PENDING', reviewStatus: 'MANUAL_REVIEW' });
  });

  it('两个阈值同时配置时取更严格者', async () => {
    // 佣金 2000:低于 autoApprove(3000) 但高于 requireReviewOver(1500) → 仍需人工审核
    expect((await calc({ autoApproveUnderCents: 3000, requireReviewOverCents: 1500 })).tiers[0]?.reviewStatus).toBe('MANUAL_REVIEW');
    // 佣金 2000:低于两个阈值 → 自动通过
    expect((await calc({ autoApproveUnderCents: 3000, requireReviewOverCents: 2500 })).tiers[0]?.reviewStatus).toBe('AUTO_APPROVED');
  });

  it('需人工审核的佣金自动入队,理由 HIGH_AMOUNT', async () => {
    const storage = new InMemoryCommissionStorage();
    const svc = new ReferralService({ storage });
    await link(svc, 'referrer', 'buyer');
    makeRule(storage, { components: [percent(0.5)], requireReviewOverCents: 1000 });
    await engineOf(storage).calculateCommissions(order('o_q'));
    const item = storage.getAuditItem(storage.allCommissions()[0]!.id);
    expect(item).toMatchObject({ reason: 'HIGH_AMOUNT', status: 'PENDING', riskFactors: ['high_amount'] });
  });
});

describe('产品奖励(PRODUCT 组件)', () => {
  function setup(hooks: CommissionConfig['hooks'], rule?: Partial<CommissionRuleRow>) {
    const storage = new InMemoryCommissionStorage();
    const svc = new ReferralService({ storage });
    makeRule(storage, { components: [product()], ...rule });
    return { storage, svc, engine: engineOf(storage, { hooks }) };
  }

  it('自动通过的佣金:落库后立即发放,幂等键 = commissionId:productRef;重放不二次发放', async () => {
    const grant = vi.fn(async () => ({ granted: true }));
    const s = setup({ onProductRewardGrant: grant });
    await link(s.svc, 'referrer', 'buyer');

    const first = await s.engine.calculateCommissions(order('o_p1'));
    expect(first.tiers[0]).toMatchObject({ grantStatus: 'GRANTED', status: 'APPROVED' });
    expect(grant).toHaveBeenCalledTimes(1);
    const row = s.storage.allCommissions()[0]!;
    expect(grant).toHaveBeenCalledWith({
      referrerUserId: 'referrer', productRef: 'vip_month', quantity: 1, commissionId: row.id, idempotencyKey: `${row.id}:vip_month`,
    });
    expect(row.grantStatus).toBe('GRANTED');

    // webhook 重放 / 并发重复投递:唯一键命中,不再发放
    const replay = await s.engine.calculateCommissions(order('o_p1'));
    expect(replay.tiers[0]?.inserted).toBe(false);
    expect(grant).toHaveBeenCalledTimes(1);
  });

  it('需人工审核的佣金:审批通过前不发放;通过后才发放;拒绝则永不发放', async () => {
    const grant = vi.fn(async () => ({ granted: true }));
    const s = setup({ onProductRewardGrant: grant }, { requireReviewOverCents: -1 }); // 任何金额都进人工审核
    await link(s.svc, 'referrer', 'buyer');
    await s.engine.calculateCommissions(order('o_p2'));
    const id = s.storage.allCommissions()[0]!.id;
    expect(s.storage.getCommission(id)).toMatchObject({ status: 'PENDING', grantStatus: 'PENDING_GRANT' });
    expect(grant).not.toHaveBeenCalled();

    expect(await s.engine.approveCommission(id)).toBe(true);
    expect(grant).toHaveBeenCalledTimes(1);
    expect(s.storage.getCommission(id)?.grantStatus).toBe('GRANTED');

    // 另一笔:拒绝
    const s2 = setup({ onProductRewardGrant: grant }, { requireReviewOverCents: -1 });
    await link(s2.svc, 'referrer', 'buyer');
    await s2.engine.calculateCommissions(order('o_p3'));
    const id2 = s2.storage.allCommissions()[0]!.id;
    await s2.engine.rejectCommission(id2, '刷单');
    expect(grant).toHaveBeenCalledTimes(1); // 仍是 1 次
    expect(s2.storage.getCommission(id2)?.grantStatus).toBe('PENDING_GRANT');
  });

  it('发放失败(抛错 / granted=false)→ GRANT_FAILED,可 retryProductGrant 重试,成功后 GRANTED 且不再重复发放', async () => {
    const grant = vi.fn().mockRejectedValueOnce(new Error('inventory down')).mockResolvedValue({ granted: true });
    const s = setup({ onProductRewardGrant: grant });
    await link(s.svc, 'referrer', 'buyer');

    const first = await s.engine.calculateCommissions(order('o_p4'));
    expect(first.tiers[0]?.grantStatus).toBe('GRANT_FAILED');
    const id = s.storage.allCommissions()[0]!.id;

    expect(await s.engine.retryProductGrant(id)).toBe('GRANTED');
    expect(grant).toHaveBeenCalledTimes(2);
    expect(await s.engine.retryProductGrant(id)).toBe('GRANTED'); // 已发放:不再调用
    expect(grant).toHaveBeenCalledTimes(2);
    expect(await s.engine.retryProductGrant('missing')).toBeNull();
  });

  it('未注册发放 hook:保持 PENDING_GRANT,等 hook 接入后可重试', async () => {
    const s = setup(undefined);
    await link(s.svc, 'referrer', 'buyer');
    const result = await s.engine.calculateCommissions(order('o_p5'));
    expect(result.tiers[0]?.grantStatus).toBe('PENDING_GRANT');
  });

  it('退款追回:已发放的产品奖励通过 onProductRewardRevoke 撤销并置 REVOKED;无 revoke hook 时保持 GRANTED 并告警', async () => {
    const grant = vi.fn(async () => ({ granted: true }));
    const revoke = vi.fn(async () => undefined);
    const s = setup({ onProductRewardGrant: grant, onProductRewardRevoke: revoke });
    await link(s.svc, 'referrer', 'buyer');
    await s.engine.calculateCommissions(order('o_p6'));
    const id = s.storage.allCommissions()[0]!.id;

    await s.engine.clawbackByOrder('o_p6');
    expect(revoke).toHaveBeenCalledWith(expect.objectContaining({ commissionId: id, productRef: 'vip_month', idempotencyKey: `${id}:vip_month` }));
    expect(s.storage.getCommission(id)).toMatchObject({ status: 'REFUNDED', grantStatus: 'REVOKED' });

    // 重复 clawback 不会二次撤销
    await s.engine.clawbackByOrder('o_p6');
    expect(revoke).toHaveBeenCalledTimes(1);

    const noRevokeHook = setup({ onProductRewardGrant: grant });
    await link(noRevokeHook.svc, 'referrer', 'buyer');
    await noRevokeHook.engine.calculateCommissions(order('o_p7'));
    await noRevokeHook.engine.clawbackByOrder('o_p7');
    expect(noRevokeHook.storage.allCommissions()[0]?.grantStatus).toBe('GRANTED');
  });

  it('现金 + 产品混合规则:现金照常计,产品单独发放', async () => {
    const grant = vi.fn(async () => ({ granted: true }));
    const s = setup({ onProductRewardGrant: grant }, { components: [percent(0.1), product('credits_50')] });
    await link(s.svc, 'referrer', 'buyer');
    const result = await s.engine.calculateCommissions(order('o_p8'));
    expect(result.tiers[0]).toMatchObject({ amount: 1000, grantStatus: 'GRANTED' });
    expect(grant).toHaveBeenCalledWith(expect.objectContaining({ productRef: 'credits_50' }));
  });
});

describe('Level 1 自动审核接入绑定流程(ReferralService.autoReview)', () => {
  const profile = (over: Record<string, unknown> = {}) => ({ email: 'ref@example.com', emailVerified: true, registeredAt: new Date(Date.now() - 30 * 86400_000), ...over });

  it('命中阻断规则(一次性邮箱 / 邮箱未验证 / 注册冷却期)→ 不绑定,注册照常(bound=false)', async () => {
    const storage = new InMemoryCommissionStorage();
    const profiles: Record<string, ReturnType<typeof profile>> = {
      tempref: profile({ email: 'x@tempmail.com' }),
      unverified: profile({ emailVerified: false }),
      fresh: profile({ registeredAt: new Date() }),
    };
    const svc = new ReferralService({
      storage,
      autoReview: {
        rules: { blockedEmailDomains: ['tempmail.com'], requireVerifiedEmail: true, cooldownHoursAfterRegistration: 24 },
        resolveProfile: (id) => profiles[id]!,
      },
    });
    for (const [referrer, factor] of [['tempref', 'blocked_email_domain'], ['unverified', 'email_unverified'], ['fresh', 'registration_cooldown']] as const) {
      const code = (await svc.getOrCreateCode(referrer)).code;
      const res = await svc.bindReferee(`newbie_${referrer}`, code);
      expect(res).toMatchObject({ bound: false, reason: 'BLOCKED_BY_REVIEW' });
      expect(res.riskFactors).toContain(factor);
      expect(await storage.getActiveReferrer(`newbie_${referrer}`)).toBeNull();
    }
  });

  it('命中标记规则(邀请数暴增 / 同设备集群)→ 绑定,但该关系的佣金一律走人工审核并入队(理由来自风控)', async () => {
    const storage = new InMemoryCommissionStorage();
    const svc = new ReferralService({
      storage,
      autoReview: {
        rules: { maxInvitesPerDay: 5, sameDeviceThreshold: 3 },
        resolveProfile: () => profile({ invitesToday: 12 }),
      },
    });
    const code = (await svc.getOrCreateCode('referrer')).code;
    expect((await svc.bindReferee('buyer', code)).bound).toBe(true);
    const rel = await storage.getActiveReferrer('buyer');
    expect(rel?.metadata).toMatchObject({ flagged: true, trigger: 'RAPID_GROWTH', riskFactors: ['rapid_growth'] });

    makeRule(storage, { components: [percent(0.2)] }); // 没有任何金额阈值
    const result = await engineOf(storage).calculateCommissions(order('o_flag'));
    expect(result.tiers[0]).toMatchObject({ status: 'PENDING', reviewStatus: 'MANUAL_REVIEW' });
    const item = storage.getAuditItem(storage.allCommissions()[0]!.id);
    expect(item).toMatchObject({ reason: 'RAPID_GROWTH', status: 'PENDING' });
    expect(item?.riskFactors).toContain('rapid_growth');
  });

  it('未被标记的关系不受影响;changeReferrer 被拦截时不会丢掉原有推荐关系', async () => {
    const storage = new InMemoryCommissionStorage();
    const blocked = new Set<string>();
    const svc = new ReferralService({
      storage,
      autoReview: {
        rules: { requireVerifiedEmail: true },
        resolveProfile: (id) => profile({ emailVerified: !blocked.has(id) }),
      },
    });
    const codeA = (await svc.getOrCreateCode('A')).code;
    const codeB = (await svc.getOrCreateCode('B')).code;
    expect((await svc.bindReferee('user', codeA)).bound).toBe(true);
    expect((await storage.getActiveReferrer('user'))?.metadata?.['flagged']).toBeUndefined();

    blocked.add('B');
    const res = await svc.changeReferrer('user', codeB);
    expect(res).toMatchObject({ bound: false, reason: 'BLOCKED_BY_REVIEW' });
    expect((await storage.getActiveReferrer('user'))?.referrerUserId).toBe('A'); // 原关系仍在
  });
});

describe('getOrCreateCode: 并发首次生成', () => {
  it('唯一约束冲突(另一请求已写入)→ 回读已存在的码,而不是抛 500', async () => {
    const storage = new InMemoryCommissionStorage();
    const svc = new ReferralService({ storage });
    const realInsert = storage.insertReferralCode.bind(storage);
    storage.insertReferralCode = async (row) => {
      await realInsert({ ...row, code: 'WINNER99' }); // 另一个并发请求先写入
      throw new Error('duplicate key value violates unique constraint');
    };
    const result = await svc.getOrCreateCode('u1');
    expect(result.code).toBe('WINNER99');
  });

  it('确实写不进去(非并发冲突)→ 原样抛出', async () => {
    const storage = new InMemoryCommissionStorage();
    const svc = new ReferralService({ storage });
    storage.insertReferralCode = async () => {
      throw new Error('db down');
    };
    await expect(svc.getOrCreateCode('u2')).rejects.toThrow(/db down/);
  });
});

describe('本月转化数口径(REFERRER_MONTHLY_CONVERSIONS)', () => {
  it('= 本月被激活的推荐关系数:续费不重复计,不含正在计算的这一单', async () => {
    const storage = new InMemoryCommissionStorage();
    const svc = new ReferralService({ storage });
    makeRule(storage, {
      components: [
        {
          componentType: 'CASH_PERCENT',
          valueMode: 'DYNAMIC',
          dynamicConfig: {
            driverVariable: 'REFERRER_MONTHLY_CONVERSIONS',
            ladder: [
              { from: 0, to: 1, value: 0.1 },
              { from: 1, to: 2, value: 0.2 },
              { from: 2, to: null, value: 0.3 },
            ],
          },
        },
      ],
    });
    const engine = engineOf(storage);
    await link(svc, 'referrer', 'b1');
    await link(svc, 'referrer', 'b2');
    await link(svc, 'referrer', 'b3');

    const pay = (userId: string, orderId: string) => engine.calculateCommissions({ ...order(orderId), userId });
    expect((await pay('b1', 'o1')).tiers[0]?.amount).toBe(1000); // 此前 0 个转化 → 10%
    expect((await pay('b2', 'o2')).tiers[0]?.amount).toBe(2000); // 此前 1 个 → 20%
    expect((await pay('b3', 'o3')).tiers[0]?.amount).toBe(3000); // 此前 2 个 → 30%

    // b1 的复购(同一用户)不增加转化数
    expect(await storage.countMonthlyConversions('referrer', new Date(0))).toBe(3);
    await pay('b1', 'o1_again');
    expect(await storage.countMonthlyConversions('referrer', new Date(0))).toBe(3);
  });
});

describe('配置 Linter 与引擎同口径', () => {
  const rule = (over: Partial<CommissionRuleRow>): CommissionRuleRow => ({
    id: `r_${Math.random().toString(36).slice(2, 7)}`, programId: 'default', planKey: null, triggerScope: 'FIRST_PAYMENT', tierLevel: 1,
    components: [percent(0.2)], commissionBase: 'NET_BASED', platformFeeHandlingMode: 'CONSUMED_BY_PLATFORM', holdPeriodDays: 30,
    autoApproveUnderCents: null, requireReviewOverCents: null, isActive: true, priority: 0, ...over,
  });
  const SAFE = {
    autoReviewRules: { requireVerifiedEmail: true, maxInvitesPerDay: 10 },
    payout: { provider: 'PAYPAL' as const, minPayoutThresholdCents: 5000 },
    hasProductGrantHook: true,
  };
  const codes = (rules: CommissionRuleRow[], extra: object = {}) =>
    lintCommissionConfig({ rules, ...SAFE, ...extra }).issues.map((i) => i.code);

  it('互斥的套餐专属规则不会被相加:3 个套餐各 40% 的一级规则 → 没有 RATE_SUM 误报', () => {
    const rules = ['a', 'b', 'c'].map((planKey) => rule({ planKey, components: [percent(0.4)] }));
    const c = codes(rules);
    expect(c).not.toContain('RATE_SUM_GTE_100');
    expect(c).not.toContain('NEGATIVE_PROFIT');
  });

  it('套餐专属规则覆盖全局规则:引擎只会命中专属那条,不应把两条相加', () => {
    // 全局 L1 60% + 套餐 pro 专属 L1 30%:pro 只吃 30%,其它套餐只吃 60%,都不 ≥ 100%
    expect(codes([rule({ components: [percent(0.6)] }), rule({ planKey: 'pro', components: [percent(0.3)] })])).not.toContain('RATE_SUM_GTE_100');
  });

  it('同一套餐的多级佣金确实会叠加:L1 60% + L2 50% → ERROR', () => {
    const c = codes([
      rule({ planKey: 'pro', tierLevel: 1, components: [percent(0.6)] }),
      rule({ planKey: 'pro', tierLevel: 2, components: [percent(0.5)] }),
    ]);
    expect(c).toContain('RATE_SUM_GTE_100');
    expect(c).toContain('NEGATIVE_PROFIT');
  });

  it('全局规则覆盖的「其它套餐」也会被检查;maxTierLevels 与引擎一致(只算前 N 级)', () => {
    const rules = [
      rule({ tierLevel: 1, components: [percent(0.6)] }),
      rule({ tierLevel: 2, components: [percent(0.5)] }),
      rule({ tierLevel: 3, components: [percent(0.5)] }),
    ];
    expect(codes(rules)).toContain('RATE_SUM_GTE_100');
    expect(codes(rules, { maxTierLevels: 1 })).not.toContain('RATE_SUM_GTE_100'); // 只算 L1
  });

  it('CNY 样本订单用 CNY 手续费估算', () => {
    const rules = [rule({ components: [percent(0.97)], commissionBase: 'GROSS_BASED' })];
    // 97% 毛额佣金 + CNY 手续费 2.9% = 99.9% → 平台仍剩 ¥0.10;USD 还要再加 30¢ 固定费 → 亏损 20 美分
    expect(lintCommissionConfig({ rules, ...SAFE, currency: 'cny' }).issues.map((i) => i.code)).not.toContain('NEGATIVE_PROFIT');
    expect(lintCommissionConfig({ rules, ...SAFE, currency: 'usd' }).issues.map((i) => i.code)).toContain('NEGATIVE_PROFIT');
  });
});

describe('pgCommissionStorage: tablePrefix', () => {
  it('统一给 8 张佣金表加前缀,不误伤 commission_id / commission_ids 等列名', async () => {
    const seen: string[] = [];
    const db = {
      query: async (text: string) => {
        seen.push(text.replace(/\s+/g, ' '));
        return { rows: [], rowCount: 0 };
      },
    };
    const prefixed = withTablePrefix(db, 'billing_');
    await prefixed.query('SELECT * FROM commissions c JOIN payouts p ON p.referrer_user_id = c.referrer_user_id WHERE c.id = $1');
    await prefixed.query('UPDATE audit_queue_items SET status = $2 WHERE commission_id = $1');
    await prefixed.query('INSERT INTO commission_jobs (id) VALUES ($1)');
    await prefixed.query('SELECT commission_ids FROM payouts');
    expect(seen[0]).toBe('SELECT * FROM billing_commissions c JOIN billing_payouts p ON p.referrer_user_id = c.referrer_user_id WHERE c.id = $1');
    expect(seen[1]).toBe('UPDATE billing_audit_queue_items SET status = $2 WHERE commission_id = $1');
    expect(seen[2]).toBe('INSERT INTO billing_commission_jobs (id) VALUES ($1)');
    expect(seen[3]).toBe('SELECT commission_ids FROM billing_payouts');

    // 默认无前缀:原样透传
    expect(withTablePrefix(db, '')).toBe(db);
    expect(() => withTablePrefix(db, 'bad prefix;')).toThrow(/tablePrefix/);
  });

  it('pgCommissionStorage(db, { tablePrefix }) 生效', async () => {
    const seen: string[] = [];
    const db = { query: async (text: string) => { seen.push(text); return { rows: [], rowCount: 0 }; } };
    await pgCommissionStorage(db, { tablePrefix: 'x_' }).getCommissionById('c1');
    expect(seen[0]).toContain('FROM x_commissions');
  });
});
