/**
 * Vue composables 的生命周期行为测试。
 * 不依赖 DOM:用 Vue 自带的 createRenderer 配一个空渲染器挂载组件，onMounted / onUnmounted / watch 都会真实触发。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRenderer, defineComponent, nextTick, ref } from 'vue';
import { useBillingStatus, useCheckout, usePlans, useReferrals } from './composables.js';

const { createApp } = createRenderer<object, object>({
  createElement: () => ({}),
  createText: () => ({}),
  createComment: () => ({}),
  insert() {},
  remove() {},
  patchProp() {},
  setText() {},
  setElementText() {},
  parentNode: () => null,
  nextSibling: () => null,
});

function mount<T>(setup: () => T) {
  let result!: T;
  const app = createApp(
    defineComponent({
      setup() {
        result = setup();
        return () => null;
      },
    }),
  );
  app.mount({});
  return { result, unmount: () => app.unmount() };
}

const jsonResponse = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
const flush = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  await nextTick();
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('usePlans', () => {
  it('首次请求期间组件就卸载了:不会再起定时器去无限轮询 /catalog', async () => {
    let release!: (r: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((r) => (release = r))));

    const { unmount } = mount(() => usePlans());
    unmount(); // 请求还没回来
    release(new Response(JSON.stringify({ plans: [] }), { status: 200 }));
    await flush();

    expect(vi.getTimerCount()).toBe(0);
  });

  it('正常挂载会起刷新定时器,卸载后清掉', async () => {
    vi.stubGlobal('fetch', vi.fn(() => jsonResponse({ plans: [] })));
    const { unmount } = mount(() => usePlans());
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('useBillingStatus', () => {
  it('登录态失效(401)后清掉旧权益,门控不再放行', async () => {
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() =>
        jsonResponse({ entitlements: [], hasAccess: { pro: true }, unavailablePlans: [] }),
      )
      .mockImplementationOnce(() => jsonResponse({ error: 'unauthorized', message: '请先登录' }, 401));
    vi.stubGlobal('fetch', fetchMock);

    const { result } = mount(() => useBillingStatus());
    await flush();
    expect(result.hasAccess('pro')).toBe(true);

    await result.refetch();
    expect(result.status.value).toBeNull();
    expect(result.hasAccess('pro')).toBe(false);
    expect(result.error.value).toBeTruthy();
  });

  it('其它错误(如网络抖动)保留旧权益,避免门控内容闪烁', async () => {
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => jsonResponse({ entitlements: [], hasAccess: { pro: true }, unavailablePlans: [] }))
      .mockImplementationOnce(() => jsonResponse({ error: 'internal' }, 500));
    vi.stubGlobal('fetch', fetchMock);
    const { result } = mount(() => useBillingStatus());
    await flush();
    await result.refetch();
    expect(result.hasAccess('pro')).toBe(true);
  });
});

describe('useReferrals: userId 异步就绪', () => {
  it('挂载时还没有 userId 不会永远「加载中」;userId 到位后自动拉取', async () => {
    const fetchMock = vi.fn((url: string) =>
      jsonResponse(String(url).endsWith('/stats') ? { totalInvites: 3 } : { items: [] }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const userId = ref<string | null>(null);

    const { result } = mount(() => useReferrals(userId));
    await flush();
    expect(result.isLoading.value).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    userId.value = 'u1';
    await flush();
    expect(fetchMock).toHaveBeenCalledWith('/api/billing/referrals/u1/stats', expect.anything());
    expect((result.stats.value as unknown as { totalInvites: number }).totalInvites).toBe(3);

    userId.value = null; // 登出
    await flush();
    expect(result.stats.value).toBeNull();
  });
});

describe('useCheckout: 从 bfcache 返回', () => {
  it('pageshow(persisted) 复位 isPending,按钮不会永远停在「跳转中」', async () => {
    const listeners = new Map<string, (e: unknown) => void>();
    vi.stubGlobal('window', {
      location: { href: '' },
      addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
    });
    vi.stubGlobal('fetch', vi.fn(() => jsonResponse({ url: 'https://checkout.stripe.com/c/cs_1' })));

    const { result, unmount } = mount(() => useCheckout());
    await result.checkout('pro_monthly');
    expect(result.isPending.value).toBe(true); // 整页跳转，pending 保持

    listeners.get('pageshow')!({ persisted: false });
    expect(result.isPending.value).toBe(true);
    listeners.get('pageshow')!({ persisted: true });
    expect(result.isPending.value).toBe(false);

    unmount();
    expect(listeners.has('pageshow')).toBe(false);
  });
});
