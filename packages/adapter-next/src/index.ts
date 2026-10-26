import type { BillingConfig, BillingHttpRequest } from '@billing-kit/core';
import { handleBillingRequest, isPublicRoute, needsRawBody } from '@billing-kit/core';

export interface NextUserProfile {
  email?: string;
  name?: string;
}

export interface NextAdapterOptions {
  /** 从请求解析当前登录用户,未登录返回 null。产品側自己实现(session/JWT 均可) */
  resolveUser: (req: Request) => Promise<string | null> | string | null;
  /** 当前用户的邮箱 / 姓名(可选):首次创建 Stripe customer 时写入,收据与 Customer Portal 需要 */
  resolveProfile?: (req: Request) => Promise<NextUserProfile | null | undefined> | NextUserProfile | null | undefined;
  /** 是否管理员(佣金审核等 /admin/* 端点用),缺省一律视为 false。只在已登录用户上调用 */
  resolveAdmin?: (req: Request) => Promise<boolean> | boolean;
  /**
   * 可选限流钩子:返回 false 则该请求直接 429。套件本身不做限流(部署在网关 / 边缘之后时 IP 来源由你掌握),
   * 建议至少对公开可枚举的 `POST referrals/validate-code`(邀请码校验)限流,例如 20 次/分钟/IP。
   */
  rateLimit?: (req: Request, info: { method: string; path: string }) => Promise<boolean> | boolean;
  /** 路由挂载前缀,默认 /api/billing(用于从 URL 提取子路径) */
  basePath?: string;
}

function isJson(req: Request): boolean {
  return (req.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json');
}

/**
 * Next.js App Router 适配器。产品側用法(catch-all 路由):
 *
 *   // app/api/billing/[...billing]/route.ts
 *   const handler = createNextBillingHandler(billingConfig, { resolveUser });
 *   export const { GET, POST } = handler;
 *
 * 非 webhook 的 POST 必须是 Content-Type: application/json(强制 CORS 预检,防跨站表单伪造管理操作)。
 */
export function createNextBillingHandler(
  config: BillingConfig,
  options: NextAdapterOptions,
): { GET: (req: Request) => Promise<Response>; POST: (req: Request) => Promise<Response> } {
  const basePath = (options.basePath ?? '/api/billing').replace(/\/+$/, '');

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const underBase = url.pathname === basePath || url.pathname.startsWith(`${basePath}/`);
    const subPath = (underBase ? url.pathname.slice(basePath.length) : url.pathname).replace(/^\/+/, '');

    // SSE 实时推送(佣金到账/审核通过/打款完成,见规范 6.3):流式 Response,不进 core JSON 管线。
    // 需在 CommissionConfig.events 配置事件总线(如 InMemoryReferralEventBus),否则 404。
    // 注意:内存总线只在单实例内有效;Serverless / 多实例需自行实现跨实例的 ReferralEventBus,否则前端会走轮询降级。
    if (req.method === 'GET' && subPath === 'referrals/stream') {
      const events = config.commission?.engine.events;
      if (!events) {
        return Response.json({ error: 'not_found', message: '实时推送未启用' }, { status: 404 });
      }
      const userId = await options.resolveUser(req);
      if (req.signal.aborted) return new Response(null, { status: 499 }); // 客户端在鉴权期间已断开，别再建订阅
      if (!userId) {
        return Response.json({ error: 'unauthorized', message: '请先登录' }, { status: 401 });
      }

      const encoder = new TextEncoder();
      let cleanup: (() => void) | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const write = (chunk: string) => controller.enqueue(encoder.encode(chunk));
          write(': connected\n\n');
          const unsubscribe = events.subscribe(userId, (event) => {
            write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
          });
          // 心跳注释行防代理/网关空闲超时断连
          const heartbeat = setInterval(() => write(': ping\n\n'), 25_000);
          cleanup = () => {
            clearInterval(heartbeat);
            unsubscribe();
          };
          // 客户端断开(EventSource.close/页面关闭)时释放订阅
          const onAbort = () => {
            cleanup?.();
            try {
              controller.close();
            } catch {
              // 流已关闭
            }
          };
          if (req.signal.aborted) onAbort();
          else req.signal.addEventListener('abort', onAbort);
        },
        cancel() {
          cleanup?.();
        },
      });
      return new Response(stream, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no', // 关闭 nginx 缓冲,事件即时下发
        },
      });
    }

    const isRaw = needsRawBody(subPath);
    const isPublic = isPublicRoute(req.method, subPath);

    if (req.method === 'POST' && !isRaw && !isJson(req)) {
      return Response.json(
        { error: 'unsupported_media_type', message: 'POST 请求必须使用 Content-Type: application/json' },
        { status: 415 },
      );
    }

    const query: Record<string, string | undefined> = {};
    url.searchParams.forEach((v, k) => {
      query[k] = v;
    });

    const headers: Record<string, string | undefined> = {};
    req.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });

    if (!isRaw && options.rateLimit && !(await options.rateLimit(req, { method: req.method, path: subPath }))) {
      return Response.json({ error: 'rate_limited', message: '请求过于频繁，请稍后再试' }, { status: 429 });
    }

    // 回调类路径(webhook / PayPal 打款回调)与公开路由不解析登录态。
    // 先确认登录用户，再按需调用其它产品侧回调：未登录请求不会触发 resolveProfile / resolveAdmin
    // （这些回调常常直接读 session，在没有会话时抛错会把 401 变成 500）
    const skipAuth = isRaw || isPublic;
    const userId = skipAuth ? null : await options.resolveUser(req);
    const profile =
      userId && req.method === 'POST' && subPath.replace(/\/+$/, '') === 'checkout' ? await options.resolveProfile?.(req) : null;
    const billingReq: BillingHttpRequest = {
      method: req.method,
      path: subPath,
      headers,
      // 验签路径必须 raw text;其余端点解析 JSON(空 body 容错)
      rawBody: isRaw ? await req.text() : undefined,
      jsonBody: !isRaw && req.method === 'POST' ? await req.json().catch(() => ({})) : undefined,
      query,
      userId,
      userEmail: profile?.email,
      userName: profile?.name,
      isAdmin: userId ? ((await options.resolveAdmin?.(req)) ?? false) : false,
    };

    const res = await handleBillingRequest(config, billingReq);
    return Response.json(res.body, { status: res.status });
  }

  return { GET: handle, POST: handle };
}
