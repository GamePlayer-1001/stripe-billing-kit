/**
 * StorageAdapter 契约测试:
 * - memory:行为契约(两阶段事件认领 / 购买状态 / 额度账本)
 * - pg:用脚本化的假 PgLike 验证 SQL 参数约定与额度扣减的「冲突回滚重试」算法
 * - pg(真实数据库,可选):设置 TEST_DATABASE_URL(并安装 pg)后对着真实 Postgres 跑同一套契约
 */
import { describe, expect, it, vi } from 'vitest';
import { memoryStorage } from './memory.js';
import { pgStorage, type PgLike } from './pg.js';
import type { PurchaseRow, StorageAdapter } from './types.js';

const purchase = (id: string, userId: string, over: Partial<PurchaseRow> = {}): PurchaseRow => ({
  stripeSessionId: id,
  userId,
  planKey: 'credits_100',
  amountTotal: 990,
  currency: 'usd',
  creditsTotal: 100,
  creditsUsed: 0,
  paymentIntentId: `pi_${id}`,
  ...over,
});

/** 对任意 StorageAdapter 实现跑同一套契约(memory 与真实 pg 共用) */
function adapterContract(name: string, make: () => Promise<StorageAdapter> | StorageAdapter, opts?: { sleep?: boolean }) {
  describe(`${name}: 契约`, () => {
    it('claimEvent 两阶段:认领 → 重复被拒 → complete 后永久去重', async () => {
      const s = await make();
      const id = `evt_${Math.random().toString(36).slice(2)}`;
      expect(await s.claimEvent(id, 'checkout.session.completed', { leaseSeconds: 300 })).toBe(true);
      expect(await s.claimEvent(id, 'checkout.session.completed', { leaseSeconds: 300 })).toBe(false); // 处理中
      await s.completeEvent!(id);
      expect(await s.claimEvent(id, 'checkout.session.completed', { leaseSeconds: 0 })).toBe(false); // 已处理:即使租约为 0 也不可重新认领
    });

    it('releaseEvent 使处理失败的事件可被重新认领;不影响已完成的事件', async () => {
      const s = await make();
      const failed = `evt_f_${Math.random().toString(36).slice(2)}`;
      const done = `evt_d_${Math.random().toString(36).slice(2)}`;
      await s.claimEvent(failed, 't');
      await s.releaseEvent!(failed);
      expect(await s.claimEvent(failed, 't')).toBe(true);

      await s.claimEvent(done, 't');
      await s.completeEvent!(done);
      await s.releaseEvent!(done); // 已完成的不允许被释放
      expect(await s.claimEvent(done, 't')).toBe(false);
    });

    if (opts?.sleep) {
      it('「处理中」超过租约后可被重新认领(进程崩溃恢复)', async () => {
        const s = await make();
        const id = `evt_l_${Math.random().toString(36).slice(2)}`;
        expect(await s.claimEvent(id, 't', { leaseSeconds: 1 })).toBe(true);
        await new Promise((r) => setTimeout(r, 1200));
        expect(await s.claimEvent(id, 't', { leaseSeconds: 1 })).toBe(true);
      });
    }

    it('insertPurchase 幂等并返回是否新插入;读回 metadata / 入账时间 / 状态 / 额度账本', async () => {
      const s = await make();
      const user = `u_${Math.random().toString(36).slice(2)}`;
      const sid = `cs_${Math.random().toString(36).slice(2)}`;
      expect(await s.insertPurchase(purchase(sid, user, { metadata: { creditAmount: '100', quantity: '1' }, quantity: 1 }))).toBe(true);
      expect(await s.insertPurchase(purchase(sid, user))).toBe(false);

      const { purchases } = await s.getEntitlementRows(user);
      expect(purchases).toHaveLength(1);
      expect(purchases[0]).toMatchObject({
        stripeSessionId: sid, status: 'paid', creditsTotal: 100, creditsUsed: 0, quantity: 1, paymentIntentId: `pi_${sid}`,
        metadata: { creditAmount: '100', quantity: '1' },
      });
      expect(purchases[0]!.createdAt).toBeInstanceOf(Date);
    });

    it('setPurchaseStatusByPaymentIntent:按 PaymentIntent 更新,from 过滤当前状态', async () => {
      const s = await make();
      const user = `u_${Math.random().toString(36).slice(2)}`;
      const sid = `cs_${Math.random().toString(36).slice(2)}`;
      await s.insertPurchase(purchase(sid, user));

      expect(await s.setPurchaseStatusByPaymentIntent!(`pi_${sid}`, 'disputed', ['paid'])).toBe(1);
      expect(await s.setPurchaseStatusByPaymentIntent!(`pi_${sid}`, 'paid', ['refunded'])).toBe(0); // 当前是 disputed,不在 from 内
      expect(await s.setPurchaseStatusByPaymentIntent!(`pi_${sid}`, 'refunded')).toBe(1);
      expect((await s.getEntitlementRows(user)).purchases[0]?.status).toBe('refunded');
      expect(await s.setPurchaseStatusByPaymentIntent!('pi_unknown', 'refunded')).toBe(0);
    });

    it('额度账本:先买先扣、不足不部分扣减、退款的购买不计、余额一致', async () => {
      const s = await make();
      const user = `u_${Math.random().toString(36).slice(2)}`;
      const a = `cs_a_${Math.random().toString(36).slice(2)}`;
      const b = `cs_b_${Math.random().toString(36).slice(2)}`;
      const r = `cs_r_${Math.random().toString(36).slice(2)}`;
      await s.insertPurchase(purchase(a, user, { creditsTotal: 100, creditsUsed: 90, createdAt: new Date(Date.now() - 2000) }));
      await s.insertPurchase(purchase(b, user, { creditsTotal: 100, createdAt: new Date(Date.now() - 1000) }));
      await s.insertPurchase(purchase(r, user, { creditsTotal: 500, status: 'refunded' }));

      expect(await s.getCreditBalance!(user)).toBe(110);
      expect(await s.consumeCredit!(user, 30)).toBe(80);
      const rows = (await s.getEntitlementRows(user)).purchases;
      expect(rows.find((p) => p.stripeSessionId === a)?.creditsUsed).toBe(100);
      expect(rows.find((p) => p.stripeSessionId === b)?.creditsUsed).toBe(20);

      await expect(s.consumeCredit!(user, 81)).rejects.toMatchObject({ code: 'insufficient_credits' });
      expect(await s.getCreditBalance!(user)).toBe(80);
      expect(await s.getCreditBalance!(`nobody_${user}`)).toBe(0);
    });

    it('并发扣减不超扣', async () => {
      const s = await make();
      const user = `u_${Math.random().toString(36).slice(2)}`;
      await s.insertPurchase(purchase(`cs_${Math.random().toString(36).slice(2)}`, user, { creditsTotal: 100 }));
      const results = await Promise.allSettled(Array.from({ length: 6 }, () => s.consumeCredit!(user, 30)));
      expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(3);
      expect(await s.getCreditBalance!(user)).toBe(10);
    });
  });
}

adapterContract('memoryStorage', () => memoryStorage());

describe('memoryStorage: 租约', () => {
  it('「处理中」超过租约后可被重新认领', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const s = memoryStorage();
      expect(await s.claimEvent('evt_x', 't', { leaseSeconds: 60 })).toBe(true);
      expect(await s.claimEvent('evt_x', 't', { leaseSeconds: 60 })).toBe(false);
      vi.setSystemTime(Date.now() + 61_000);
      expect(await s.claimEvent('evt_x', 't', { leaseSeconds: 60 })).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ──────────────────────────────────────────────────────────────────────
// pg:脚本化假 PgLike(只解释 pgStorage 用到的语句形状)
// ──────────────────────────────────────────────────────────────────────

interface FakePurchase { id: string; userId: string; status: string; total: number; used: number; at: number }

function makeFakePg(initial: FakePurchase[]) {
  const purchases = initial.map((p) => ({ ...p }));
  const log: string[] = [];
  const events = new Map<string, { status: string; claimedAt: Date }>();
  const hooks: { afterSelect?: () => void } = {};

  const query = vi.fn(async (text: string, values: unknown[] = []) => {
    const sql = text.replace(/\s+/g, ' ').trim();

    // ── 事件认领 ──
    if (sql.startsWith('INSERT INTO billing_events')) {
      const [id, , now, staleBefore] = values as [string, string, Date, Date];
      const cur = events.get(id);
      log.push('claim');
      if (!cur) { events.set(id, { status: 'processing', claimedAt: now }); return { rows: [], rowCount: 1 }; }
      if (cur.status === 'processing' && cur.claimedAt < staleBefore) { events.set(id, { status: 'processing', claimedAt: now }); return { rows: [], rowCount: 1 }; }
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('UPDATE billing_events SET status = \'processed\'')) {
      const cur = events.get(values[0] as string);
      if (cur) cur.status = 'processed';
      return { rows: [], rowCount: cur ? 1 : 0 };
    }
    if (sql.startsWith('DELETE FROM billing_events')) {
      const cur = events.get(values[0] as string);
      if (cur?.status === 'processing') { events.delete(values[0] as string); return { rows: [], rowCount: 1 }; }
      return { rows: [], rowCount: 0 };
    }

    // ── 额度扣减 ──
    if (sql.startsWith('SELECT stripe_session_id, credits_total - credits_used AS avail')) {
      log.push('select');
      const rows = purchases
        .filter((p) => p.userId === values[0] && p.status === 'paid' && p.total > p.used)
        .sort((x, y) => x.at - y.at)
        .map((p) => ({ stripe_session_id: p.id, avail: p.total - p.used }));
      const res = { rows, rowCount: rows.length };
      hooks.afterSelect?.();
      return res;
    }
    if (sql.includes('SET credits_used = credits_used + $2')) {
      const [id, take] = values as [string, number];
      const p = purchases.find((x) => x.id === id);
      if (p && p.status === 'paid' && p.used + take <= p.total) { p.used += take; log.push(`inc:${id}:${take}`); return { rows: [], rowCount: 1 }; }
      log.push(`conflict:${id}`);
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('SET credits_used = credits_used - $2')) {
      const [id, take] = values as [string, number];
      const p = purchases.find((x) => x.id === id);
      if (p) { p.used -= take; log.push(`dec:${id}:${take}`); }
      return { rows: [], rowCount: p ? 1 : 0 };
    }
    if (sql.includes('AS balance')) {
      const bal = purchases
        .filter((p) => p.userId === values[0] && p.status === 'paid' && p.total > p.used)
        .reduce((n, p) => n + p.total - p.used, 0);
      return { rows: [{ balance: String(bal) }], rowCount: 1 };
    }
    throw new Error(`假 PgLike 未覆盖的语句: ${sql}`);
  });

  return { db: { query } as unknown as PgLike, purchases, log, events, hooks, query };
}

describe('pgStorage(脚本化 PgLike)', () => {
  it('claimEvent:认领参数顺序 [id, type, now, staleBefore];已处理 / 处理中租约内 → false;release 仅删除「处理中」', async () => {
    const f = makeFakePg([]);
    const s = pgStorage(f.db);
    expect(await s.claimEvent('evt_1', 'x', { leaseSeconds: 300 })).toBe(true);
    const [, params] = f.query.mock.calls[0]!;
    expect(params![2]).toBeInstanceOf(Date); // now
    expect((params![2] as Date).getTime() - (params![3] as Date).getTime()).toBe(300_000); // staleBefore = now - lease

    expect(await s.claimEvent('evt_1', 'x', { leaseSeconds: 300 })).toBe(false);
    await s.completeEvent!('evt_1');
    await s.releaseEvent!('evt_1');
    expect(await s.claimEvent('evt_1', 'x', { leaseSeconds: 0 })).toBe(false);

    await s.claimEvent('evt_2', 'x');
    await s.releaseEvent!('evt_2');
    expect(await s.claimEvent('evt_2', 'x')).toBe(true);
  });

  it('consumeCredit 遇并发扣减冲突:回滚本轮已扣部分后重读;重读发现额度不足则抛 insufficient_credits 且状态复原', async () => {
    const f = makeFakePg([
      { id: 'a', userId: 'u', status: 'paid', total: 10, used: 0, at: 1 },
      { id: 'b', userId: 'u', status: 'paid', total: 100, used: 0, at: 2 },
    ]);
    const s = pgStorage(f.db);

    // 第一次 SELECT 之后,另一个请求把 b 扣到只剩 5:本请求按旧快照要扣 b 的 10 → 冲突
    let injected = false;
    f.hooks.afterSelect = () => {
      if (injected) return;
      injected = true;
      f.purchases.find((p) => p.id === 'b')!.used = 95;
    };

    await expect(s.consumeCredit!('u', 20)).rejects.toMatchObject({ code: 'insufficient_credits' }); // a:10 + b:5 = 15 < 20
    expect(f.log).toContain('conflict:b');
    expect(f.log).toContain('dec:a:10'); // a 上已扣的 10 被回滚
    expect(f.purchases.map((p) => p.used)).toEqual([0, 95]); // 没有任何部分扣减残留
  });

  it('consumeCredit 冲突后重读重试成功(期间有新购买入账)→ 返回新余额', async () => {
    const f = makeFakePg([
      { id: 'a', userId: 'u', status: 'paid', total: 10, used: 0, at: 1 },
      { id: 'b', userId: 'u', status: 'paid', total: 100, used: 0, at: 2 },
    ]);
    const s = pgStorage(f.db);

    // 第一次 SELECT 之后:b 被并发扣到只剩 1,同时用户又买了一份额度包 c
    let injected = false;
    f.hooks.afterSelect = () => {
      if (injected) return;
      injected = true;
      f.purchases.find((p) => p.id === 'b')!.used = 99;
      f.purchases.push({ id: 'c', userId: 'u', status: 'paid', total: 50, used: 0, at: 3 });
    };

    const balance = await s.consumeCredit!('u', 12); // 重读后:a 10 + b 1 + c 1
    expect(balance).toBe(49);
    expect(f.log).toContain('conflict:b');
    expect(f.log).toContain('dec:a:10');
    expect(f.log.filter((l) => l === 'select')).toHaveLength(2);
    expect(f.purchases.map((p) => [p.id, p.used])).toEqual([['a', 10], ['b', 100], ['c', 1]]);
  });

  it('consumeCredit:额度不足直接抛 insufficient_credits,不触发任何 UPDATE', async () => {
    const f = makeFakePg([{ id: 'a', userId: 'u', status: 'paid', total: 10, used: 5, at: 1 }]);
    const s = pgStorage(f.db);
    await expect(s.consumeCredit!('u', 6)).rejects.toMatchObject({ code: 'insufficient_credits' });
    expect(f.log.filter((l) => l.startsWith('inc'))).toHaveLength(0);
  });

  it('consumeCredit 的 UPDATE 自带原子护栏:只扣 paid 且不超过 credits_total 的行(并发超扣由数据库兜底)', async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const db: PgLike = {
      query: async (sql, values = []) => {
        const flat = sql.replace(/\s+/g, ' ');
        calls.push({ sql: flat, values });
        if (/^\s*SELECT/i.test(flat)) return { rows: [{ stripe_session_id: 'cs_a', avail: 10 }], rowCount: 1 };
        if (/SUM\(/i.test(flat)) return { rows: [{ balance: '7' }], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      },
    };
    await pgStorage(db).consumeCredit!('u', 3);
    const update = calls.find((c) => /^\s*UPDATE/i.test(c.sql));
    expect(update).toBeDefined();
    expect(update!.sql).toContain('credits_used = credits_used + $2');
    expect(update!.sql).toContain('credits_used + $2 <= credits_total');
    expect(update!.sql).toContain("status = 'paid'");
    expect(update!.values).toEqual(['cs_a', 3]);
  });

  it('consumeCredit 中途出错(连接断开 / 死锁):补偿已扣的部分再抛,不留下「扣了又报错」的半成品', async () => {
    const applied: Array<{ id: string; delta: number }> = [];
    let updates = 0;
    const db: PgLike = {
      query: async (sql, values = []) => {
        const flat = sql.replace(/\s+/g, ' ');
        if (/^\s*SELECT/i.test(flat)) {
          return { rows: [{ stripe_session_id: 'a', avail: 5 }, { stripe_session_id: 'b', avail: 5 }], rowCount: 2 };
        }
        updates += 1;
        if (updates === 2) throw new Error('connection reset'); // 第二行扣减时出错
        const delta = flat.includes('credits_used - $2') ? -Number(values[1]) : Number(values[1]);
        applied.push({ id: String(values[0]), delta });
        return { rows: [], rowCount: 1 };
      },
    };
    await expect(pgStorage(db).consumeCredit!('u', 8)).rejects.toThrow('connection reset');
    const net = new Map<string, number>();
    for (const a of applied) net.set(a.id, (net.get(a.id) ?? 0) + a.delta);
    expect([...net.values()].every((v) => v === 0)).toBe(true); // 已扣的 a 被补回
    expect(applied.some((a) => a.id === 'a' && a.delta === -5)).toBe(true);
  });

  it('consumeCredit 持续并发冲突:重试 5 次后抛 503 busy(不再冒充 stripe 错误)', async () => {
    const db: PgLike = {
      query: async (sql) =>
        /^\s*SELECT/i.test(sql) ? { rows: [{ stripe_session_id: 'a', avail: 5 }], rowCount: 1 } : { rows: [], rowCount: 0 },
    };
    await expect(pgStorage(db).consumeCredit!('u', 3)).rejects.toMatchObject({ code: 'busy', status: 503 });
  });

  it('insertPurchase / setPurchaseStatusByPaymentIntent 的 SQL 形状', async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const db: PgLike = {
      query: async (sql, values = []) => {
        calls.push({ sql: sql.replace(/\s+/g, ' '), values });
        return { rows: [], rowCount: 1 };
      },
    };
    const s = pgStorage(db);
    expect(await s.insertPurchase(purchase('cs_1', 'u1', { metadata: { a: 'b' } }))).toBe(true);
    expect(calls[0]!.sql).toContain('ON CONFLICT (stripe_session_id) DO NOTHING');
    expect(calls[0]!.values[6]).toBe('{"a":"b"}'); // metadata 以 JSON 文本写入

    await s.setPurchaseStatusByPaymentIntent!('pi_1', 'refunded', ['paid', 'disputed']);
    expect(calls[1]!.sql).toContain('status = ANY($3)');
    expect(calls[1]!.values).toEqual(['pi_1', 'refunded', ['paid', 'disputed']]);
    await s.setPurchaseStatusByPaymentIntent!('pi_1', 'refunded');
    expect(calls[2]!.sql).not.toContain('ANY');
  });
});

// ──────────────────────────────────────────────────────────────────────
// pg(真实数据库,可选):TEST_DATABASE_URL=postgres://… pnpm test
// 需要已安装 pg,且数据库已执行 templates/schema/billing.sql
// ──────────────────────────────────────────────────────────────────────
const DB_URL = process.env['TEST_DATABASE_URL'];

describe.skipIf(!DB_URL)('pgStorage(真实 Postgres)', () => {
  const holder: { pool?: { query: PgLike['query']; end(): Promise<void> } } = {};

  adapterContract(
    'pgStorage(真实 Postgres)',
    async () => {
      if (!holder.pool) {
        const specifier = 'pg';
        const pg = (await import(/* @vite-ignore */ specifier)) as { default: { Pool: new (cfg: object) => NonNullable<typeof holder.pool> } };
        holder.pool = new pg.default.Pool({ connectionString: DB_URL });
      }
      return pgStorage(holder.pool as unknown as PgLike);
    },
    { sleep: true },
  );
});
