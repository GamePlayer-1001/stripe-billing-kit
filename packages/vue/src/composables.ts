import { ref, computed, onMounted, onUnmounted, toValue, watch, type MaybeRefOrGetter, type Ref, type ComputedRef } from 'vue';
import { billingFetch, useBillingConfig } from './client.js';
import type {
  Catalog,
  BillingStatus,
  ReferralClientEvent,
  ReferralCommission,
  ReferralInvite,
  ReferralStats,
} from './types.js';

export interface UsePlansResult {
  plans: Ref<Catalog['plans']>;
  isLoading: Ref<boolean>;
  error: Ref<Error | null>;
  refetch: () => Promise<void>;
}

export function usePlans(): UsePlansResult {
  const config = useBillingConfig();
  const plans = ref<Catalog['plans']>([]);
  const isLoading = ref(true);
  const error = ref<Error | null>(null);
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  const refetch = async () => {
    try {
      error.value = null;
      const data = await billingFetch<Catalog>(config.basePath, 'catalog');
      plans.value = data.plans;
    } catch (e) {
      error.value = e instanceof Error ? e : new Error(String(e));
    } finally {
      isLoading.value = false;
    }
  };

  onMounted(async () => {
    await refetch();
    // 首次请求期间组件可能已卸载:此时再起定时器就永远没人清理，会一直轮询 /catalog
    if (!disposed && config.refetchInterval > 0) {
      timer = setInterval(refetch, config.refetchInterval);
    }
  });

  onUnmounted(() => {
    disposed = true;
    if (timer) clearInterval(timer);
  });

  return { plans, isLoading, error, refetch };
}

/**
 * 点击后整页跳转到 Stripe:用户按「返回」时浏览器可能从 bfcache 原样恢复页面，
 * isPending 还停在 true，按钮就永远是「跳转中…」。pageshow(persisted) 时复位。
 */
function resetPendingOnPageRestore(isPending: Ref<boolean>): void {
  if (typeof window === 'undefined') return;
  const onShow = (e: PageTransitionEvent) => {
    if (e.persisted) isPending.value = false;
  };
  onMounted(() => window.addEventListener('pageshow', onShow));
  onUnmounted(() => window.removeEventListener('pageshow', onShow));
}

export interface CheckoutExtra {
  /** credit_variable 的充值金额(最小货币单位:美分 / 分) */
  amount?: number;
}

export interface UseCheckoutResult {
  /** quantity 仅 credit_package(份数)/ daily(天数)有效;credit_variable 通过 extra.amount 传金额 */
  checkout: (planKey: string, quantity?: number, extra?: CheckoutExtra) => Promise<void>;
  isPending: Ref<boolean>;
  error: Ref<Error | null>;
}

export function useCheckout(): UseCheckoutResult {
  const config = useBillingConfig();
  const isPending = ref(false);
  const error = ref<Error | null>(null);

  resetPendingOnPageRestore(isPending);

  const checkout = async (planKey: string, quantity?: number, extra?: CheckoutExtra) => {
    if (isPending.value) return;
    try {
      isPending.value = true;
      error.value = null;
      const data = await billingFetch<{ url: string }>(config.basePath, 'checkout', {
        method: 'POST',
        body: JSON.stringify({ planKey, quantity, amount: extra?.amount }),
      });
      if (typeof window !== 'undefined') {
        window.location.href = data.url;
      }
    } catch (e) {
      error.value = e instanceof Error ? e : new Error(String(e));
      isPending.value = false;
    }
  };

  return { checkout, isPending, error };
}

export interface UseBillingStatusResult {
  status: Ref<BillingStatus | null>;
  isLoading: Ref<boolean>;
  error: Ref<Error | null>;
  refetch: () => Promise<void>;
  hasAccess: (feature: string) => boolean;
}

export function useBillingStatus(): UseBillingStatusResult {
  const config = useBillingConfig();
  const status = ref<BillingStatus | null>(null);
  const isLoading = ref(true);
  const error = ref<Error | null>(null);

  let loaded = false;
  const refetch = async () => {
    try {
      // 首次加载才置 loading;refetch 期间保留旧权益,避免门控内容闪烁
      if (!loaded) isLoading.value = true;
      error.value = null;
      status.value = await billingFetch<BillingStatus>(config.basePath, 'me');
      loaded = true;
    } catch (e) {
      // 登录态失效(401):清掉旧权益，否则登出后 SubscriptionGate 还会继续展示受保护内容
      if ((e as { status?: number } | null)?.status === 401) status.value = null;
      error.value = e instanceof Error ? e : new Error(String(e));
    } finally {
      isLoading.value = false;
    }
  };

  const hasAccess = (feature: string): boolean => {
    if (!status.value) return false;
    return status.value.hasAccess[feature] ?? false;
  };

  onMounted(refetch);

  return { status, isLoading, error, refetch, hasAccess };
}

export interface UsePortalResult {
  openPortal: () => Promise<void>;
  isPending: Ref<boolean>;
  error: Ref<Error | null>;
}

export function usePortal(): UsePortalResult {
  const config = useBillingConfig();
  const isPending = ref(false);
  const error = ref<Error | null>(null);

  resetPendingOnPageRestore(isPending);

  const openPortal = async () => {
    if (isPending.value) return;
    try {
      isPending.value = true;
      error.value = null;
      const data = await billingFetch<{ url: string }>(config.basePath, 'portal', { method: 'POST', body: '{}' });
      if (typeof window !== 'undefined') {
        window.location.href = data.url;
      }
    } catch (e) {
      error.value = e instanceof Error ? e : new Error(String(e));
      isPending.value = false;
    }
  };

  return { openPortal, isPending, error };
}

export type CheckoutSyncState = 'idle' | 'syncing' | 'done' | 'error';

/**
 * 支付成功回跳页兜底:对 ?session_id=cs_xxx 调 POST /sync,防 webhook 延迟导致用户付完看不到权益。
 * 服务端校验会话属于当前登录用户,幂等。权益授予仍以 webhook 为准。
 */
export function useCheckoutSync(sessionId: string | null | undefined): {
  state: Ref<CheckoutSyncState>;
  error: Ref<Error | null>;
} {
  const config = useBillingConfig();
  const state = ref<CheckoutSyncState>('idle');
  const error = ref<Error | null>(null);
  onMounted(async () => {
    if (!sessionId) return;
    state.value = 'syncing';
    try {
      await billingFetch<{ ok: boolean }>(config.basePath, 'sync', { method: 'POST', body: JSON.stringify({ sessionId }) });
      state.value = 'done';
    } catch (e) {
      error.value = e instanceof Error ? e : new Error(String(e));
      state.value = 'error';
    }
  });
  return { state, error };
}

export interface UseReferralsResult {
  /** 邀请统计面板（null = 加载中/未登录） */
  stats: Ref<ReferralStats | null>;
  /** 佣金明细（createdAt 倒序，首页 20 条） */
  commissions: Ref<ReferralCommission[]>;
  /** 待审核佣金（commissions 中 status=PENDING 的子集） */
  pendingCommissions: ComputedRef<ReferralCommission[]>;
  /** 我的邀请码（generateInviteLink 成功后填充） */
  invite: Ref<ReferralInvite | null>;
  /** 生成/获取我的邀请码与链接 */
  generateInviteLink: () => Promise<ReferralInvite>;
  isLoading: Ref<boolean>;
  error: Ref<Error | null>;
  refetch: () => Promise<void>;
}

/** 邀请返利面板数据源（规范 6.2）：GET stats + commissions，POST generate */
export function useReferrals(userIdSource: MaybeRefOrGetter<string | null | undefined>): UseReferralsResult {
  const config = useBillingConfig();
  const currentUserId = () => toValue(userIdSource) || null;
  const stats = ref<ReferralStats | null>(null);
  const commissions = ref<ReferralCommission[]>([]);
  const invite = ref<ReferralInvite | null>(null);
  const isLoading = ref(currentUserId() !== null); // 用户还没就绪(异步加载中)时不是「加载中」
  const error = ref<Error | null>(null);

  const refetch = async () => {
    const userId = currentUserId();
    if (!userId) return;
    try {
      isLoading.value = true;
      error.value = null;
      const uid = encodeURIComponent(userId);
      const [s, c] = await Promise.all([
        billingFetch<ReferralStats>(config.basePath, `referrals/${uid}/stats`),
        billingFetch<{ items: ReferralCommission[] }>(config.basePath, `referrals/${uid}/commissions`),
      ]);
      stats.value = s;
      commissions.value = c.items;
    } catch (e) {
      error.value = e instanceof Error ? e : new Error(String(e));
    } finally {
      isLoading.value = false;
    }
  };

  const generateInviteLink = async (): Promise<ReferralInvite> => {
    const data = await billingFetch<ReferralInvite>(config.basePath, 'referrals/generate', {
      method: 'POST',
      body: '{}',
    });
    invite.value = data;
    return data;
  };

  const pendingCommissions = computed(() => commissions.value.filter((c) => c.status === 'PENDING'));

  onMounted(refetch);
  // userId 常常是异步拿到的(登录态加载完才有):变化后重新拉取，登出则清空
  watch(currentUserId, (id) => {
    if (id) void refetch();
    else {
      stats.value = null;
      commissions.value = [];
      invite.value = null;
    }
  });

  return { stats, commissions, pendingCommissions, invite, generateInviteLink, isLoading, error, refetch };
}

export type ReferralEventsMode = 'connecting' | 'sse' | 'polling';

export interface UseReferralEventsOptions {
  /** 事件到达回调（SSE 真实事件或轮询合成的 stats.refreshed） */
  onEvent?: (event: ReferralClientEvent) => void;
  /** 降级轮询间隔（毫秒），默认 30000（规范 6.3.4） */
  pollingIntervalMs?: number;
}

const REFERRAL_SSE_EVENT_TYPES = [
  'commission.created',
  'commission.approved',
  'commission.paid',
  'referral.registered',
] as const;

/**
 * 实时到账推送（规范 6.3）：SSE 优先，连接失败 3 次自动降级 30 秒轮询 stats，
 * 轮询期间持续尝试重建 SSE，恢复后切回。Serverless 部署（无 SSE 端点）天然走轮询。
 */
export function useReferralEvents(
  userIdSource: MaybeRefOrGetter<string | null | undefined>,
  options?: UseReferralEventsOptions,
): { mode: Ref<ReferralEventsMode> } {
  const config = useBillingConfig();
  const mode = ref<ReferralEventsMode>('connecting');
  const pollingIntervalMs = options?.pollingIntervalMs ?? 30_000;
  const currentUserId = () => toValue(userIdSource) || null;

  let es: EventSource | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let failures = 0;
  let disposed = false;
  let mounted = false;

  const stopPolling = () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const stopAll = () => {
    es?.close();
    es = null;
    stopPolling();
  };

  const startSse = () => {
    es = new EventSource(`${config.basePath}/referrals/stream`);
    for (const type of REFERRAL_SSE_EVENT_TYPES) {
      es.addEventListener(type, (e) => {
        try {
          const data = JSON.parse((e as MessageEvent).data as string) as never;
          options?.onEvent?.({ type, data } as ReferralClientEvent);
        } catch {
          // 忽略格式异常的帧
        }
      });
    }
    es.onopen = () => {
      if (disposed) return;
      failures = 0;
      stopPolling();
      mode.value = 'sse';
    };
    es.onerror = () => {
      if (disposed) return;
      failures += 1;
      // readyState=CLOSED:浏览器放弃了连接且不会自动重连(HTTP 404/401/非 event-stream 响应,
      // 例如未启用 SSE 端点)→ 立即降级。仍是 CONNECTING 的网络抖动由 EventSource 自动重连,累计 3 次再降级。
      const dead = es?.readyState === EventSource.CLOSED || failures >= 3;
      if (!dead) return;
      es?.close();
      es = null;
      if (!pollTimer) startPolling();
    };
  };

  const startPolling = () => {
    if (pollTimer) return;
    mode.value = 'polling';
    pollTimer = setInterval(async () => {
      const userId = currentUserId();
      if (!userId) return;
      try {
        const stats = await billingFetch<ReferralStats>(config.basePath, `referrals/${encodeURIComponent(userId)}/stats`);
        if (!disposed) options?.onEvent?.({ type: 'stats.refreshed', data: stats });
      } catch {
        // 下个周期重试
      }
      // 轮询期间持续尝试恢复 SSE:再失败一次即刻放弃(failures 预置为 2),轮询不中断
      if (!disposed && !es && typeof EventSource !== 'undefined') {
        failures = 2;
        startSse();
      }
    }, pollingIntervalMs);
  };

  const start = () => {
    failures = 0;
    mode.value = 'connecting';
    if (typeof EventSource === 'undefined') startPolling(); // 无 EventSource 的环境直接走轮询
    else startSse();
  };

  onMounted(() => {
    mounted = true;
    if (currentUserId()) start();
  });

  // userId 异步就绪 / 切换账号:按新用户重建连接，登出则断开
  watch(currentUserId, (id) => {
    if (!mounted || disposed) return;
    stopAll();
    if (id) start();
  });

  onUnmounted(() => {
    disposed = true;
    stopAll();
  });

  return { mode };
}
