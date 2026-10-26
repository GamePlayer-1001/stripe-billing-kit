/**
 * 深链解析与外部地址校验(纯函数,不依赖 electron,便于单测)。
 */

export const DEFAULT_EXTERNAL_HOSTS = ['checkout.stripe.com', 'billing.stripe.com'];
const SESSION_ID_RE = /^cs_[A-Za-z0-9_]+$/;

export type DeepLinkAction = { type: 'success'; sessionId: string } | { type: 'cancel' };

/** 参数是否是本应用协议的深链(协议名不区分大小写:系统可能把 MyApp:// 原样传进来) */
export function isDeepLink(arg: string, protocolScheme: string): boolean {
  return arg.toLowerCase().startsWith(`${protocolScheme.toLowerCase()}://`);
}

/**
 * 解析 `<scheme>://success?session_id=cs_…` / `<scheme>://cancel`
 * (也接受带 `billing/` 前缀的写法:`<scheme>://billing/success`)。
 * 深链是不可信输入(任何网页 / 本地程序都能触发),只放行形状合法的 session id;其它一律返回 null。
 */
export function parseDeepLink(url: string, protocolScheme: string): DeepLinkAction | null {
  if (!isDeepLink(url, protocolScheme)) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const path = (parsed.hostname + parsed.pathname.replace(/\/+$/, '')).replace(/^billing\//, '');
  if (path === 'success') {
    const sessionId = parsed.searchParams.get('session_id');
    return sessionId && SESSION_ID_RE.test(sessionId) ? { type: 'success', sessionId } : null;
  }
  if (path === 'cancel') return { type: 'cancel' };
  return null;
}

/** 只允许用系统浏览器打开 Stripe 的 https 页面,防止服务端被篡改 / 响应被注入时打开任意协议 */
export function assertAllowedExternalUrl(url: string, allowedHosts: string[] = DEFAULT_EXTERNAL_HOSTS): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('后端返回了非法的跳转地址');
  }
  if (parsed.protocol !== 'https:' || !allowedHosts.includes(parsed.hostname)) {
    throw new Error(`拒绝打开不在白名单内的地址：${parsed.hostname}`);
  }
  return parsed;
}
