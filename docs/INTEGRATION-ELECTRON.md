# Electron 接入指南

> 核心挑战:Stripe Checkout 是网页,需要用系统浏览器打开;支付完成后要把用户送回桌面应用。
> **Stripe 只接受 https 的回跳地址**,不能直接填 `myapp://…`。所以路径是:
> Stripe → **你网站上的 https 中转页** → 中转页里 `location.href = 'myapp://success?session_id=…'` → 系统拉起桌面应用 → 主进程收到深链。

## 架构概览

```
┌───────────────────────────────────────────────────────────────┐
│ Electron 主进程                                                │
│  initElectronBilling()  注册 myapp:// 深链,接收 success/cancel │
│  openCheckout()/openPortal()  调后端 API → shell.openExternal  │
│  syncCheckout(sessionId)      收到深链后让后端兜底同步          │
└───────────────┬───────────────────────────────┬───────────────┘
                │ IPC                           │ HTTPS(带认证头/Cookie)
┌───────────────▼─────────────┐   ┌─────────────▼───────────────┐
│ 渲染进程:定价页 / 权益展示    │   │ 云端后端(@billing-kit/next |express)│
└─────────────────────────────┘   │  checkout / portal / sync / me / webhook │
                                  └───────────────────────────────┘
        用户:系统浏览器 → Stripe 支付 → https 中转页 → myapp:// → 桌面应用
```

## 1. 安装

```bash
pnpm add @billing-kit/electron        # 桌面端(不依赖 core / stripe)
# 后端(云端)另行安装 @billing-kit/core + @billing-kit/next 或 @billing-kit/express
```

## 2. 云端后端

- 后端必须部署在云端(Vercel / Railway / Fly.io …)。**不要把 Stripe 密钥打进桌面应用**(asar 可被解包);桌面应用本地也收不到线上 webhook,权益会不同步。
- 认证:主进程的 `fetch` 不带浏览器 Cookie,后端的 `resolveUser` 需要能识别桌面端请求(推荐 `Authorization: Bearer <token>`)。
- 允许 https 中转页的来源:该中转页 origin 若不是后端 `urls.checkoutSuccess` 同源,需加入白名单:

```ts
// billing.config.ts
urls: {
  checkoutSuccess: `${APP_URL}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
  checkoutCancel: `${APP_URL}/pricing`,
  portalReturn: `${APP_URL}/account`,
  allowedRedirectOrigins: ['https://app.example.com'], // 中转页所在 origin(同源时可省略)
},
```

## 3. 中转页(你的网站,一个静态页面即可)

```html
<!-- https://app.example.com/billing/desktop-return -->
<script>
  const q = new URLSearchParams(location.search);
  const sessionId = q.get('session_id');
  // cancel 回跳页同理,跳 myapp://cancel
  location.href = sessionId ? `myapp://success?session_id=${encodeURIComponent(sessionId)}` : 'myapp://cancel';
</script>
<p>支付已完成,正在返回应用…(若没有自动跳转,请手动切回应用)</p>
```

## 4. 主进程

```ts
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, ipcMain, session } from 'electron';
import { initElectronBilling, openCheckout, openPortal, syncCheckout, type ElectronBillingConfig } from '@billing-kit/electron';

// @billing-kit/electron 是 ESM 包，主进程也按 ESM 写：没有全局 __dirname
const __dirname = path.dirname(fileURLToPath(import.meta.url));
let mainWindow: BrowserWindow | null = null;

const billingConfig: ElectronBillingConfig = {
  protocolScheme: 'myapp',
  apiBasePath: 'https://api.example.com/api/billing',
  successUrl: 'https://app.example.com/billing/desktop-return?session_id={CHECKOUT_SESSION_ID}',
  cancelUrl: 'https://app.example.com/billing/desktop-return',
  // 二选一:Bearer token…
  getAuthHeaders: () => ({ Authorization: `Bearer ${getAccessToken()}` }),
  // …或沿用应用窗口里的登录 Cookie:
  // fetch: (url, init) => session.defaultSession.fetch(url, init),
  onCheckoutSuccess: async (sessionId) => {
    // 深链是不可信输入:先让后端核对并同步这笔会话(后端校验它属于当前用户),再通知渲染进程刷新权益
    await syncCheckout(billingConfig, sessionId);
    mainWindow?.webContents.send('billing:success', sessionId);
  },
  onCheckoutCancel: () => mainWindow?.webContents.send('billing:cancel'),
};

// ⚠️ 在顶层、app.whenReady() 之前调用:
//    macOS 的 open-url 事件、Windows/Linux 冷启动时 argv 里的深链都可能早于 ready 到达。
initElectronBilling(billingConfig);

app.whenReady().then(() => {
  mainWindow = new BrowserWindow({
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  mainWindow.loadFile('index.html');

  ipcMain.handle('billing:checkout', (_e, planKey: string, quantity?: number, amount?: number) =>
    openCheckout(billingConfig, { planKey, quantity, amount, mainWindow: mainWindow! }),
  );
  ipcMain.handle('billing:portal', () => openPortal(billingConfig));
});
```

> 注意不要使用 `protocol.registerSchemesAsPrivileged`——它用于应用内部加载资源的自定义协议,必须在 `ready` 之前调用,与 OS 级深链无关。

安全措施(内置):
- 深链里的 `session_id` 只放行形如 `cs_…` 的值;
- `shell.openExternal` 只打开 `checkout.stripe.com` / `billing.stripe.com` 的 https 地址(`allowedExternalHosts` 可调整);
- 单实例锁:Windows/Linux 第二个实例会把深链转交给第一个实例。

## 5. Preload 与渲染进程

```ts
// preload.ts
import { contextBridge, ipcRenderer } from 'electron';
contextBridge.exposeInMainWorld('electron', {
  billing: {
    checkout: (planKey: string, quantity?: number, amount?: number) => ipcRenderer.invoke('billing:checkout', planKey, quantity, amount),
    portal: () => ipcRenderer.invoke('billing:portal'),
    onSuccess: (cb: (sessionId: string) => void) => ipcRenderer.on('billing:success', (_e, id) => cb(id)),
    onCancel: (cb: () => void) => ipcRenderer.on('billing:cancel', () => cb()),
  },
});
```

渲染进程里定价页的数据直接来自后端 `GET /catalog`,金额用 `Intl.NumberFormat(undefined, { style: 'currency', currency }).format(unitAmount / 100)`(USD / CNY 均为 2 位小数)。支付成功后刷新 `GET /me` 展示权益。

## 6. 自定义协议注册

### macOS(electron-builder `package.json`)
```json
{ "build": { "mac": { "extendInfo": { "CFBundleURLTypes": [{ "CFBundleURLName": "MyApp", "CFBundleURLSchemes": ["myapp"] }] } } } }
```

### Windows / Linux
```json
{ "build": { "protocols": [{ "name": "myapp-protocol", "schemes": ["myapp"] }], "linux": { "desktop": { "MimeType": "x-scheme-handler/myapp" } } } }
```
开发模式(`process.defaultApp`)下 `initElectronBilling` 会用 `process.execPath` 注册;打包后用打包产物注册。

## 7. 常见问题

**点击支付没反应?** 看主进程日志:`openCheckout` 抛错信息里带后端返回的 `message`(未登录 401、`already_subscribed` 409、`trial_used` 409、重定向来源不在白名单 400 …)。

**支付完成后没回到应用?**
1. 确认 `successUrl` 的 origin 在后端白名单内(否则 checkout 阶段就返回 400);
2. 中转页是否真的执行了 `location.href = 'myapp://…'`(浏览器可能弹出「是否打开应用」的确认);
3. 协议是否注册成功(macOS 需打包后测试,开发模式下不稳定)。

**本地测试 webhook?**
```bash
stripe listen --forward-to http://localhost:3000/api/billing/webhook
stripe trigger checkout.session.completed
```

**开发 / 生产环境切换?** 用环境变量决定 `apiBasePath` / `successUrl`。

## 安全注意事项

1. Stripe 密钥只放云端后端,不进桌面应用。
2. 权益以后端 `GET /me` 为准;深链回调只是触发「同步 + 刷新」,不要仅凭深链授予权益。
3. Webhook 验签由后端套件内置完成。

## API 参考

### `initElectronBilling(config)`
主进程初始化(`app.whenReady()` 之前调用)。

```ts
interface ElectronBillingConfig {
  protocolScheme: string;                 // 自定义协议名,如 'myapp'
  apiBasePath: string;                    // 后端 API 基础地址(必填)
  successUrl?: string;                    // https 中转页(含 {CHECKOUT_SESSION_ID})
  cancelUrl?: string;
  getAuthHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;   // 例:session.defaultSession.fetch
  allowedExternalHosts?: string[];        // 默认 checkout.stripe.com / billing.stripe.com
  onCheckoutSuccess?: (sessionId: string) => void | Promise<void>;
  onCheckoutCancel?: () => void | Promise<void>;
}
```

### `openCheckout(config, { planKey, quantity?, amount?, mainWindow? })`
创建 Checkout 会话并用系统浏览器打开。`quantity` 仅额度包 / 日通行证;`amount` 仅 `credit_variable`(最小货币单位)。

### `openPortal(config)`
打开 Stripe Customer Portal。

### `syncCheckout(config, sessionId)`
让后端兜底同步该 Checkout 会话(服务端校验会话属于当前用户,幂等)。
