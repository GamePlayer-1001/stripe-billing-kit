import type { BillingConfig } from './config.js';
import { createBillingContext } from './config.js';
import { getCatalog } from './catalog.js';
import { createCheckoutSession } from './checkout.js';
import { createPortalSession } from './portal.js';
import { getEntitlements } from './entitlements.js';
import { handleWebhookRequest } from './webhook.js';
import { syncCheckoutSession } from './sync.js';
import { handleCommissionRequest } from './commission/http.js';
import { BillingError, isBillingError, isStripeError, wrapStripeError } from './errors.js';

/**
 * 框架无关的 HTTP 抽象:适配器把各自框架的 request 翻译成 BillingHttpRequest,
 * 把 BillingHttpResponse 翻译回各自框架的 response。标准端点的路由与逻辑全部在这里。
 */
export interface BillingHttpRequest {
  method: string;
  /** 挂载点之后的相对路径,如 "catalog" / "webhook"(不带前导斜杠) */
  path: string;
  headers: Record<string, string | undefined>;
  /** webhook 需要 raw body;其余端点为已解析 JSON 或 undefined */
  rawBody?: string | Buffer;
  jsonBody?: unknown;
  /** URL 查询参数（分页等）,由适配器解析注入 */
  query?: Record<string, string | undefined>;
  /** 由适配器注入的当前登录用户;未登录为 null */
  userId: string | null;
  /** 当前用户邮箱 / 姓名(可选):首次创建 Stripe customer 时写入,收据与 Portal 需要 */
  userEmail?: string;
  userName?: string;
  /** 是否管理员(佣金审核等管理端点用),由适配器注入;缺省视为 false */
  isAdmin?: boolean;
}

export interface BillingHttpResponse {
  status: number;
  body: unknown;
}

const json = (status: number, body: unknown): BillingHttpResponse => ({ status, body });

/** 需要原始请求体(用于验签)的路径:适配器对这些路径必须保留 raw body、跳过 JSON 解析与用户解析 */
export const RAW_BODY_PATHS: readonly string[] = ['webhook', 'payouts/paypal-webhook'];

export function needsRawBody(path: string): boolean {
  return RAW_BODY_PATHS.includes(path.replace(/^\/+|\/+$/g, ''));
}

/** 完全公开的只读路由(适配器可跳过登录态解析,省一次 session/DB 查询) */
export function isPublicRoute(method: string, path: string): boolean {
  return method.toUpperCase() === 'GET' && path.replace(/^\/+|\/+$/g, '') === 'catalog';
}

/** 本机回环主机名:test/sandbox 密钥下自动放行(任意端口),省得本地联调还要改白名单 */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** 允许客户端指定回跳地址的来源集合:config.urls 三个地址的 origin + allowedRedirectOrigins */
function allowedRedirectOrigins(config: BillingConfig): Set<string> {
  const origins = new Set<string>();
  const candidates = [
    config.urls.checkoutSuccess,
    config.urls.checkoutCancel,
    config.urls.portalReturn,
    ...(config.urls.allowedRedirectOrigins ?? []),
  ];
  for (const c of candidates) {
    if (!c) continue;
    try {
      origins.add(new URL(c).origin);
    } catch {
      // 配置里的非法 URL 由 Stripe 在创建会话时报错,这里忽略
    }
  }
  return origins;
}

/** 客户端传入的 successUrl / cancelUrl:必须是 http(s) 且 origin 在白名单内,否则 400(防开放重定向 / 钓鱼回跳) */
function parseRedirect(config: BillingConfig, value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new BillingError('invalid_request', `${field} 必须是字符串`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BillingError('invalid_request', `${field} 不是合法 URL`);
  }
  const isLive = config.stripe.secretKey.includes('_live_');
  const loopbackOk = !isLive && LOOPBACK_HOSTS.has(url.hostname);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !(loopbackOk || allowedRedirectOrigins(config).has(url.origin))) {
    throw new BillingError('invalid_request', `${field} 的来源不在允许范围内(见 urls.allowedRedirectOrigins)`);
  }
  return value;
}

function optionalInt(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new BillingError('invalid_request', `${field} 必须是整数`);
  }
  return value;
}

/** 标准端点(HTTP 契约见 ARCHITECTURE.md 第 4 节) */
export async function handleBillingRequest(
  config: BillingConfig,
  req: BillingHttpRequest,
): Promise<BillingHttpResponse> {
  const ctx = createBillingContext(config);
  const route = `${req.method.toUpperCase()} ${req.path.replace(/^\/+|\/+$/g, '')}`;

  try {
    switch (route) {
      case 'GET catalog': {
        return json(200, await getCatalog(ctx));
      }

      case 'POST checkout': {
        if (!req.userId) return json(401, { error: 'unauthorized', message: '请先登录' });
        const body = (req.jsonBody ?? {}) as Record<string, unknown>;
        if (typeof body['planKey'] !== 'string' || !body['planKey']) {
          return json(400, { error: 'invalid_plan', message: 'planKey 必填' });
        }
        const result = await createCheckoutSession(ctx, {
          userId: req.userId,
          planKey: body['planKey'],
          quantity: optionalInt(body['quantity'], 'quantity'),
          amount: optionalInt(body['amount'], 'amount'),
          successUrl: parseRedirect(config, body['successUrl'], 'successUrl'),
          cancelUrl: parseRedirect(config, body['cancelUrl'], 'cancelUrl'),
          customerEmail: req.userEmail,
          customerName: req.userName,
        });
        return json(200, { url: result.url });
      }

      case 'POST portal': {
        if (!req.userId) return json(401, { error: 'unauthorized', message: '请先登录' });
        return json(200, await createPortalSession(ctx, req.userId));
      }

      case 'GET me': {
        if (!req.userId) return json(401, { error: 'unauthorized', message: '请先登录' });
        return json(200, await getEntitlements(ctx, req.userId));
      }

      // 成功回跳页兜底同步(SPA 场景):校验会话归属当前用户,幂等
      case 'POST sync': {
        if (!req.userId) return json(401, { error: 'unauthorized', message: '请先登录' });
        const body = (req.jsonBody ?? {}) as Record<string, unknown>;
        if (typeof body['sessionId'] !== 'string' || !body['sessionId']) {
          return json(400, { error: 'invalid_request', message: 'sessionId 必填' });
        }
        await syncCheckoutSession(ctx, body['sessionId'], { userId: req.userId });
        return json(200, { ok: true });
      }

      case 'POST webhook': {
        if (req.rawBody == null) {
          return json(500, { error: 'config', message: '适配器未传入 raw body,webhook 无法验签' });
        }
        const result = await handleWebhookRequest(ctx, req.rawBody, req.headers['stripe-signature'] ?? null);
        return json(200, result);
      }

      default: {
        // 佣金/邀请返利端点（可选模块,多段路径带参数,switch 无法枚举）
        const commissionRes = await handleCommissionRequest(ctx, req);
        if (commissionRes) return commissionRes;
        return json(404, { error: 'not_found', message: `未知端点:${route}` });
      }
    }
  } catch (rawErr) {
    // Stripe SDK 错误(含 Restricted Key 缺权限)统一转成 502 + 可读信息;webhook 路由除外(需 500 让 Stripe 重试)
    const err = isStripeError(rawErr) && route !== 'POST webhook' ? wrapStripeError(rawErr) : rawErr;
    if (isBillingError(err)) {
      ctx.logger.warn('billing.http.error', { route, code: err.code, message: err.message });
      // live 密钥下不把 Stripe 原始报错(可能含账号 ID / 密钥前缀)回给浏览器,完整信息只进日志;
      // test/sandbox 密钥保持原样透出,方便联调(例如 Restricted Key 缺哪项权限)
      const message = err.code === 'stripe' && ctx.livemode ? '支付服务暂时不可用，请稍后重试' : err.message;
      return json(err.status, { error: err.code, message });
    }
    ctx.logger.error('billing.http.unhandled', { route, err: String(err) });
    return json(500, { error: 'internal', message: '服务器内部错误' });
  }
}
