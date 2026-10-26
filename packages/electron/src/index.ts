import { resolve } from 'node:path';
import { app, shell, type BrowserWindow } from 'electron';
import { assertAllowedExternalUrl, isDeepLink, parseDeepLink } from './deeplink.js';

export interface ElectronBillingConfig {
  /** 自定义协议名，如 'myapp'，对应 myapp://success */
  protocolScheme: string;
  /** 后端 API 基础地址，如 https://api.example.com/api/billing（必填） */
  apiBasePath: string;
  /**
   * 支付成功回跳地址（必须是 https，Stripe 不接受自定义协议）。
   * 指向你网站上的一个中转页，页面里执行 `location.href = 'myapp://success?session_id=' + sessionId`
   * 把用户送回桌面应用。其 origin 必须在后端 `urls.allowedRedirectOrigins`（或与 `urls.checkoutSuccess` 同源）。
   * 例：https://app.example.com/billing/desktop-return?session_id={CHECKOUT_SESSION_ID}
   */
  successUrl?: string;
  /** 支付取消回跳地址，约定同 successUrl（中转页跳 myapp://cancel） */
  cancelUrl?: string;
  /**
   * 附加到每个 API 请求的认证头，如 { Authorization: `Bearer ${token}` }。
   * 主进程的 fetch 不带浏览器 Cookie，后端 resolveUser 需要靠它（或下面的 fetch 覆盖）识别用户。
   */
  getAuthHeaders?: () => Promise<Record<string, string>> | Record<string, string>;
  /**
   * 覆盖请求实现。依赖 Cookie 登录态时传 `(url, init) => session.defaultSession.fetch(url, init)`，
   * 使请求携带应用窗口里的登录 Cookie。默认全局 fetch。
   */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** 允许 shell.openExternal 打开的主机，默认仅 Stripe 的 checkout / 客户门户 */
  allowedExternalHosts?: string[];
  /** 成功回调处理器，参数为 session_id（建议随后调用 syncCheckout 或刷新 /me 确认权益，不要仅凭深链授予权益） */
  onCheckoutSuccess?: (sessionId: string) => void | Promise<void>;
  /** 取消回调处理器 */
  onCheckoutCancel?: () => void | Promise<void>;
}

/**
 * Electron 主进程初始化：注册自定义协议为系统深链，接收支付回跳。
 *
 * 请在主进程入口**尽早**调用（app.whenReady() 之前）：macOS 的 `open-url` 事件、
 * Windows/Linux 冷启动时 argv 里的深链都可能早于 ready 到达。
 * 注意：不要使用 protocol.registerSchemesAsPrivileged —— 它只用于应用内部加载资源的协议，
 * 且必须在 ready 之前调用，与 OS 级深链无关。
 */
export function initElectronBilling(config: ElectronBillingConfig): void {
  const { protocolScheme } = config;

  // 注册自定义协议（如 myapp://）
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      // 开发模式(electron . / electron main.js)下系统用 electron 可执行文件拉起应用，入口脚本必须是绝对路径
      app.setAsDefaultProtocolClient(protocolScheme, process.execPath, [resolve(process.argv[1]!)]);
    }
  } else {
    app.setAsDefaultProtocolClient(protocolScheme);
  }

  // Windows/Linux: 单实例锁 + 协议处理（深链会作为新进程的命令行参数到达）
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return;
  }

  app.on('second-instance', (_event, commandLine) => {
    const url = commandLine.find((arg) => isDeepLink(arg, protocolScheme));
    if (url) handleDeepLink(url, config);
  });

  // macOS: open-url 事件
  app.on('open-url', (event, url) => {
    event.preventDefault();
    handleDeepLink(url, config);
  });

  // Windows/Linux 冷启动：深链就在本进程的 argv 里
  const launchUrl = process.argv.find((arg) => isDeepLink(arg, protocolScheme));
  if (launchUrl) handleDeepLink(launchUrl, config);
}

/** 最近处理过的 session id:任何网页都能反复触发 myapp://success，同一个会话只响应一次（避免刷 /sync） */
const handledSessions: string[] = [];
const HANDLED_SESSIONS_MAX = 20;

function handleDeepLink(url: string, config: ElectronBillingConfig): void {
  const action = parseDeepLink(url, config.protocolScheme);
  if (!action) return;
  if (action.type === 'success') {
    if (handledSessions.includes(action.sessionId)) return;
    handledSessions.push(action.sessionId);
    if (handledSessions.length > HANDLED_SESSIONS_MAX) handledSessions.shift();
  }
  if (action.type === 'success' && config.onCheckoutSuccess) {
    void Promise.resolve(config.onCheckoutSuccess(action.sessionId)).catch((error) => {
      console.error('[billing] onCheckoutSuccess 执行失败:', error);
    });
  } else if (action.type === 'cancel' && config.onCheckoutCancel) {
    void Promise.resolve(config.onCheckoutCancel()).catch((error) => {
      console.error('[billing] onCheckoutCancel 执行失败:', error);
    });
  }
}

async function request(
  config: ElectronBillingConfig,
  path: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const doFetch = config.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
  const authHeaders = (await config.getAuthHeaders?.()) ?? {};
  return doFetch(`${config.apiBasePath.replace(/\/+$/, '')}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders },
    body: JSON.stringify(body),
  });
}

async function openStripeUrl(config: ElectronBillingConfig, url: string): Promise<void> {
  // 打开的是校验后规范化的 href，而不是原始字符串
  const parsed = assertAllowedExternalUrl(url, config.allowedExternalHosts);
  await shell.openExternal(parsed.href);
}

export interface ElectronCheckoutOptions {
  /** 套餐 key */
  planKey: string;
  /** 数量：仅 credit_package（份数）/ daily（天数）有效，默认 1 */
  quantity?: number;
  /** credit_variable 的充值金额（最小货币单位：美分 / 分） */
  amount?: number;
  /** 当前主窗口（用于恢复焦点） */
  mainWindow?: BrowserWindow;
}

/**
 * 主进程调用（通过 IPC 暴露给渲染进程）：创建 Checkout 会话并用系统浏览器打开支付页。
 * 会带上 config.successUrl / cancelUrl，让 Stripe 回跳到你的 https 中转页，再由中转页拉起 myapp:// 深链。
 */
export async function openCheckout(config: ElectronBillingConfig, options: ElectronCheckoutOptions): Promise<void> {
  const { planKey, quantity, amount } = options;

  const res = await request(config, 'checkout', {
    planKey,
    quantity,
    amount,
    successUrl: config.successUrl,
    cancelUrl: config.cancelUrl,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(body.message ?? `创建支付会话失败: ${res.status}`);
  }

  const data = (await res.json()) as { url: string };
  await openStripeUrl(config, data.url);
  options.mainWindow?.focus();
}

/** 打开客户门户（管理订阅 / 付款方式） */
export async function openPortal(config: ElectronBillingConfig): Promise<void> {
  const res = await request(config, 'portal', {});
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(body.message ?? `打开客户门户失败: ${res.status}`);
  }
  const data = (await res.json()) as { url: string };
  await openStripeUrl(config, data.url);
}

/**
 * 收到深链后让后端兜底同步该 Checkout 会话（服务端校验会话属于当前用户，幂等），
 * 防止 webhook 延迟导致用户付完看不到权益。随后刷新 GET /me 即可。
 */
export async function syncCheckout(config: ElectronBillingConfig, sessionId: string): Promise<void> {
  const res = await request(config, 'sync', { sessionId });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(body.message ?? `同步支付结果失败: ${res.status}`);
  }
}
