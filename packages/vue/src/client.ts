import { inject, provide, type InjectionKey } from 'vue';

export interface BillingClientConfig {
  /** API 基础路径，默认 /api/billing */
  basePath?: string;
  /** 价格刷新间隔（毫秒），默认 300000（5分钟），设为 0 禁用轮询 */
  refetchInterval?: number;
}

export const BillingConfigKey: InjectionKey<Required<BillingClientConfig>> = Symbol('billing-config');

export function provideBillingConfig(config: BillingClientConfig = {}) {
  const resolved: Required<BillingClientConfig> = {
    basePath: config.basePath ?? '/api/billing',
    refetchInterval: config.refetchInterval ?? 300000,
  };
  provide(BillingConfigKey, resolved);
  return resolved;
}

/** 未调用 provideBillingConfig 时使用默认值(与 React 的 BillingProvider 行为一致:挂载点非 /api/billing 才需要配置) */
const DEFAULT_CONFIG: Required<BillingClientConfig> = { basePath: '/api/billing', refetchInterval: 300000 };

export function useBillingConfig(): Required<BillingClientConfig> {
  return inject(BillingConfigKey, DEFAULT_CONFIG);
}

/** 后端返回非 2xx 时抛出:带 HTTP 状态码与 core 的错误码(unauthorized / already_subscribed / trial_used …) */
export class BillingApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'BillingApiError';
    this.status = status;
    this.code = code;
  }
}

export async function billingFetch<T>(basePath: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${basePath}/${path}`, {
    credentials: 'same-origin',
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
    throw new BillingApiError(body.message ?? body.error ?? `billing 请求失败(${res.status})`, res.status, body.error);
  }
  return (await res.json()) as T;
}
