import { Router, raw, json, type NextFunction, type Request, type Response } from 'express';
import type { BillingConfig, BillingHttpRequest } from '@billing-kit/core';
import { handleBillingRequest, isPublicRoute, RAW_BODY_PATHS } from '@billing-kit/core';

export interface ExpressUserProfile {
  email?: string;
  name?: string;
}

export interface ExpressAdapterOptions {
  /** 从请求解析当前登录用户,未登录返回 null。产品側自己实现 */
  resolveUser: (req: Request) => Promise<string | null> | string | null;
  /** 当前用户的邮箱 / 姓名(可选):首次创建 Stripe customer 时写入,收据与 Customer Portal 需要 */
  resolveProfile?: (req: Request) => Promise<ExpressUserProfile | null | undefined> | ExpressUserProfile | null | undefined;
  /** 是否管理员(佣金审核等 /admin/* 端点用),缺省一律视为 false。只在已登录用户上调用 */
  resolveAdmin?: (req: Request) => Promise<boolean> | boolean;
  /**
   * 可选限流钩子:返回 false 则该请求直接 429。套件本身不做限流(部署在反向代理 / 网关后时 IP 来源由你掌握),
   * 建议至少对公开可枚举的 `POST referrals/validate-code`(邀请码校验)限流,例如 20 次/分钟/IP。
   */
  rateLimit?: (req: Request, info: { method: string; path: string }) => Promise<boolean> | boolean;
  /** webhook / 回调 raw body 的大小上限,默认 '2mb'(Express 默认的 100kb 装不下较大的 Stripe 事件,会导致验签前就 413 / 500 并被无限重试) */
  rawBodyLimit?: string | number;
}

/** Express 4 不会捕获 async 处理器的 rejection;统一包一层转给 next(),避免请求悬挂 / 进程级 unhandledRejection */
const safe =
  (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
  };

function clientErrorStatus(err: unknown): number | null {
  const e = err as { status?: unknown; statusCode?: unknown } | null;
  const status = typeof e?.status === 'number' ? e.status : typeof e?.statusCode === 'number' ? e.statusCode : null;
  return status !== null && status >= 400 && status < 500 ? status : null;
}

/** 把 express 的 headers(string | string[])拍平成 BillingHttpRequest 需要的小写 key → string */
function flattenHeaders(req: Request): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(req.headers)) out[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
  return out;
}

/**
 * Express 适配器。产品側用法:
 *
 *   app.use('/api/billing', createExpressBillingRouter(billingConfig, { resolveUser }));
 *
 * webhook(及 PayPal 打款回调)的 raw body 中间件已在 router 内部按路径挂好;
 * 若产品已全局 app.use(express.json()),必须把本 router 挂在其之前,否则验签必失败。
 * 非 raw 的 POST 必须是 Content-Type: application/json(强制 CORS 预检,防跨站表单伪造管理操作)。
 */
export function createExpressBillingRouter(config: BillingConfig, options: ExpressAdapterOptions): Router {
  const router = Router();

  // 需要验签的回调:raw body,不走 json 解析,不解析用户
  for (const path of RAW_BODY_PATHS) {
    router.post(
      `/${path}`,
      raw({ type: 'application/json', limit: options.rawBodyLimit ?? '2mb' }),
      safe(async (req, res) => {
        const billingReq: BillingHttpRequest = {
          method: 'POST',
          path,
          headers: flattenHeaders(req),
          rawBody: Buffer.isBuffer(req.body) ? req.body : undefined,
          userId: null,
        };
        const result = await handleBillingRequest(config, billingReq);
        res.status(result.status).json(result.body);
      }),
    );
  }

  // SSE 实时推送(佣金到账/审核通过/打款完成,见规范 6.3):长连接流式响应,不进 core JSON 管线。
  // 需在 CommissionConfig.events 配置事件总线(如 InMemoryReferralEventBus),否则 404。
  // 注意:内存总线只在单实例内有效;多实例 / Serverless 需自行实现跨实例的 ReferralEventBus,否则前端会走轮询降级。
  router.get(
    '/referrals/stream',
    safe(async (req, res) => {
      const events = config.commission?.engine.events;
      if (!events) {
        res.status(404).json({ error: 'not_found', message: '实时推送未启用' });
        return;
      }
      // 先挂断开监听:resolveUser 是异步的,客户端可能在它返回前就走了 —— 否则订阅和心跳定时器会泄漏
      let closed = false;
      let cleanup: (() => void) | undefined;
      req.on('close', () => {
        closed = true;
        cleanup?.();
      });
      const userId = await options.resolveUser(req);
      if (closed) return;
      if (!userId) {
        res.status(401).json({ error: 'unauthorized', message: '请先登录' });
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no', // 关闭 nginx 缓冲,事件即时下发
      });
      res.write(': connected\n\n');

      const unsubscribe = events.subscribe(userId, (event) => {
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
      });
      // 心跳注释行防代理/网关空闲超时断连
      const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000);

      cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
        res.end();
      };
      if (closed) cleanup();
    }),
  );

  // 其余端点:正常 JSON。正则通配以支持多段路径(如 referrals/:userId/commissions)
  router.use(json());
  router.all(
    /.*/,
    safe(async (req, res) => {
      const method = req.method.toUpperCase();
      const path = req.path.replace(/^\/+/, '');

      // 只看请求头(与 Next 适配器一致):req.is() 对「没有请求体」的 POST 一律返回 null,会误伤 body 为空的 JSON 调用
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
      if (method === 'POST' && !contentType.startsWith('application/json')) {
        res.status(415).json({ error: 'unsupported_media_type', message: 'POST 请求必须使用 Content-Type: application/json' });
        return;
      }

      const query: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.query)) {
        if (typeof v === 'string') query[k] = v;
      }

      if (options.rateLimit && !(await options.rateLimit(req, { method, path }))) {
        res.status(429).json({ error: 'rate_limited', message: '请求过于频繁，请稍后再试' });
        return;
      }

      // 先确认登录用户，再按需调用其它产品侧回调：未登录请求不会触发 resolveProfile / resolveAdmin
      // （这些回调常常直接读 session，在没有会话时抛错会把 401 变成 500）
      const isPublic = isPublicRoute(method, path);
      const userId = isPublic ? null : await options.resolveUser(req);
      const profile = userId && method === 'POST' && path.replace(/\/+$/, '') === 'checkout' ? await options.resolveProfile?.(req) : null;
      const billingReq: BillingHttpRequest = {
        method,
        path,
        headers: {},
        jsonBody: req.body,
        query,
        userId,
        userEmail: profile?.email,
        userName: profile?.name,
        isAdmin: userId ? ((await options.resolveAdmin?.(req)) ?? false) : false,
      };
      const result = await handleBillingRequest(config, billingReq);
      res.status(result.status).json(result.body);
    }),
  );

  // 兜底错误处理:resolveUser / resolveProfile 等产品侧回调抛错时返回 500,而不是挂起请求
  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    // body-parser 的客户端错误(非法 JSON / 超长 / 不支持的编码…)自带 4xx 状态码:原样回 4xx，别记成服务端 500
    const status = clientErrorStatus(err);
    if (status) {
      const tooLarge = status === 413;
      res.status(status).json({
        error: tooLarge ? 'payload_too_large' : 'invalid_request',
        message: tooLarge ? '请求体过大' : '请求体不是合法的 JSON',
      });
      return;
    }
    res.status(500).json({ error: 'internal', message: '服务器内部错误' });
    config.logger?.error('billing.express.unhandled', { err: String(err) });
  });

  return router;
}
