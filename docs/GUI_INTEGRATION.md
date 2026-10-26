# GUI 应用集成指南

本指南覆盖桌面应用（Electron / Tauri / Qt）与移动应用（React Native / Flutter）如何接入 Billing Kit。Electron 有现成包,见 [`INTEGRATION-ELECTRON.md`](./INTEGRATION-ELECTRON.md);其它平台按下面的 **HTTP 契约 + 深链回跳** 自行实现。

---

## 核心原理

1. **后端部署在云端**(`@billing-kit/next` 或 `@billing-kit/express`),暴露标准端点。**Stripe 密钥只放后端,绝不打进客户端**。
2. 客户端调用后端 `POST /api/billing/checkout`(`Content-Type: application/json`,带用户认证)拿到 Stripe Checkout 的 `url`,用**系统浏览器**(或 `SFSafariViewController` / Custom Tabs)打开。
3. **Stripe 只接受 https 的回跳地址**——不能把 `success_url` 直接设成 `myapp://…`。正确做法:回跳到你网站上的一个 **https 中转页**,页面里执行 `location.href = 'myapp://billing/success?session_id=…'`,由系统拉起应用。
4. 应用收到深链后,**不能仅凭深链认定支付成功**:调用后端 `POST /api/billing/sync`(服务端校验会话属于当前用户)并刷新 `GET /api/billing/me`,以后端权益为准。

```
客户端 ──POST /checkout {planKey, successUrl, cancelUrl}──▶ 后端 ──▶ Stripe
   ▲                                                                  │
   │ myapp://billing/success?session_id=cs_…       用户在系统浏览器完成支付
   └──────────  https 中转页(location.href = 深链)  ◀─────────────────┘
客户端 ──POST /sync {sessionId}──▶ 后端      客户端 ──GET /me──▶ 权益
```

## 后端配置要点

```ts
// billing.config.ts
urls: {
  checkoutSuccess: `${APP_URL}/billing/success?session_id={CHECKOUT_SESSION_ID}`, // 网页端用
  checkoutCancel: `${APP_URL}/pricing`,
  portalReturn: `${APP_URL}/account`,
  allowedRedirectOrigins: ['https://app.example.com'], // 中转页所在 origin(与上面同源可省略)
},
```

客户端发起 checkout 时在 body 里带上 `successUrl` / `cancelUrl`(中转页地址,来源必须在白名单内,否则 400):

```json
POST /api/billing/checkout
{ "planKey": "pro_monthly",
  "successUrl": "https://app.example.com/billing/mobile-return?session_id={CHECKOUT_SESSION_ID}",
  "cancelUrl": "https://app.example.com/billing/mobile-return" }
```

中转页(静态 HTML 即可):

```html
<script>
  const id = new URLSearchParams(location.search).get('session_id');
  location.href = id ? `myapp://billing/success?session_id=${encodeURIComponent(id)}` : 'myapp://billing/cancel';
</script>
```

**认证**:原生客户端没有浏览器 Cookie,后端的 `resolveUser` 需识别客户端请求(推荐 `Authorization: Bearer <token>`)。

---

## 1️⃣ Electron

使用 `@billing-kit/electron`:`initElectronBilling` / `openCheckout` / `openPortal` / `syncCheckout`,完整步骤见 [`INTEGRATION-ELECTRON.md`](./INTEGRATION-ELECTRON.md)。

---

## 2️⃣ Tauri

Tauri 没有现成包。用 Rust 或前端 `fetch` 调后端契约,再用 deep-link 插件接收回跳:

```typescript
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-shell';

async function subscribe(planKey: string) {
  const res = await fetch('https://api.example.com/api/billing/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      planKey,
      successUrl: 'https://app.example.com/billing/desktop-return?session_id={CHECKOUT_SESSION_ID}',
      cancelUrl: 'https://app.example.com/billing/desktop-return',
    }),
  });
  const { url } = await res.json();
  await open(url); // 系统浏览器
}

// tauri-plugin-deep-link 把 myapp://… 转成前端事件
await listen<string>('deep-link', async (e) => {
  const url = new URL(e.payload);
  const sessionId = url.searchParams.get('session_id');
  if (url.host === 'billing' && url.pathname === '/success' && sessionId?.startsWith('cs_')) {
    await fetch('https://api.example.com/api/billing/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ sessionId }),
    });
    // 然后 GET /me 刷新权益
  }
});
```

在 `tauri.conf.json` 里为插件配置 `myapp` scheme(参考 tauri-plugin-deep-link 文档)。

---

## 3️⃣ Qt / C++

用 `QNetworkAccessManager` 调后端 `POST /checkout`(JSON)拿到 `url`,`QDesktopServices::openUrl` 打开;通过平台各自的方式注册 `myapp://`(Windows 注册表 / macOS Info.plist / Linux `.desktop` 的 `x-scheme-handler`),启动参数或单实例消息里收到深链后,同样调 `POST /sync` 再 `GET /me`。

---

## 4️⃣ React Native

推荐用系统浏览器 + 深链,而不是内嵌 WebView(部分支付方式 / 3DS 在 WebView 里体验差):

```typescript
import { Linking } from 'react-native';

export async function subscribe(planKey: string) {
  const res = await fetch('https://api.example.com/api/billing/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      planKey,
      successUrl: 'https://app.example.com/billing/mobile-return?session_id={CHECKOUT_SESSION_ID}',
      cancelUrl: 'https://app.example.com/billing/mobile-return',
    }),
  });
  const { url } = await res.json();
  await Linking.openURL(url);
}

// RN 自带的 URL 实现不完整(searchParams 等),需要 `react-native-url-polyfill`:import 'react-native-url-polyfill/auto';
async function handleBillingLink(url: string) {
  const u = new URL(url);
  const sessionId = u.searchParams.get('session_id');
  if (u.host === 'billing' && u.pathname === '/success' && sessionId?.startsWith('cs_')) {
    await fetch('https://api.example.com/api/billing/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ sessionId }),
    });
    // 刷新 GET /me
  }
}

// 应用在后台时收到的深链
Linking.addEventListener('url', ({ url }) => void handleBillingLink(url));
// 冷启动:应用是被深链拉起的，addEventListener 收不到这一条，要主动取启动 URL
Linking.getInitialURL().then((url) => url && handleBillingLink(url));
```

注册 scheme:

```xml
<!-- android/app/src/main/AndroidManifest.xml -->
<intent-filter>
  <action android:name="android.intent.action.VIEW" />
  <category android:name="android.intent.category.DEFAULT" />
  <category android:name="android.intent.category.BROWSABLE" />
  <data android:scheme="myapp" android:host="billing" />
</intent-filter>
```
```xml
<!-- ios/YourApp/Info.plist -->
<key>CFBundleURLTypes</key>
<array><dict><key>CFBundleURLSchemes</key><array><string>myapp</string></array></dict></array>
```

> 应用商店规则:数字商品/订阅走 Apple / Google 的内购规则,请先确认你的业务是否允许使用 Stripe(例如实体服务、企业/Web 账号体系外购买等);本套件不替你判断合规性。

---

## 5️⃣ Flutter

```dart
import 'package:app_links/app_links.dart';
import 'package:http/http.dart' as http;
import 'package:url_launcher/url_launcher.dart';
import 'dart:convert';

Future<void> subscribe(String planKey) async {
  final res = await http.post(
    Uri.parse('https://api.example.com/api/billing/checkout'),
    headers: {'Content-Type': 'application/json', 'Authorization': 'Bearer $token'},
    body: jsonEncode({
      'planKey': planKey,
      'successUrl': 'https://app.example.com/billing/mobile-return?session_id={CHECKOUT_SESSION_ID}',
      'cancelUrl': 'https://app.example.com/billing/mobile-return',
    }),
  );
  final url = jsonDecode(res.body)['url'] as String;
  await launchUrl(Uri.parse(url), mode: LaunchMode.externalApplication);
}

Future<void> handleBillingLink(Uri uri) async {
  final sessionId = uri.queryParameters['session_id'];
  if (uri.scheme == 'myapp' && uri.host == 'billing' && uri.path == '/success' && (sessionId?.startsWith('cs_') ?? false)) {
    await http.post(
      Uri.parse('https://api.example.com/api/billing/sync'),
      headers: {'Content-Type': 'application/json', 'Authorization': 'Bearer $token'},
      body: jsonEncode({'sessionId': sessionId}),
    );
    // 刷新 GET /me
  }
}

// 监听深链(app_links):应用已在运行时收到的链接
AppLinks().uriLinkStream.listen(handleBillingLink);
// 冷启动:应用是被深链拉起的，stream 收不到这一条，要主动取初始链接
AppLinks().getInitialLink().then((uri) { if (uri != null) handleBillingLink(uri); });
```

---

## 📋 通用深链设计

| 场景 | 深链 | 说明 |
|------|------|------|
| 支付成功 | `myapp://billing/success?session_id=cs_…` | 由 https 中转页拉起 |
| 支付取消 | `myapp://billing/cancel` | 同上 |

## 🔐 安全建议

1. **不要信任深链**:任何网页 / 本地程序都能触发 `myapp://…`。只放行形如 `cs_…` 的 session id,并以后端 `POST /sync` + `GET /me` 的结果为准。
2. **Stripe 密钥只在后端**;客户端只持有用户登录凭证。
3. **回跳白名单**:后端只接受白名单 origin 的 `successUrl` / `cancelUrl`,防开放重定向。
4. **HTTPS**:生产环境后端必须启用 HTTPS(localhost 开发除外)。

## 调试技巧

```bash
# 测试深链
open "myapp://billing/success?session_id=cs_test_123"                                   # macOS
start myapp://billing/success?session_id=cs_test_123                                    # Windows
adb shell am start -a android.intent.action.VIEW -d "myapp://billing/success?session_id=cs_test_123"   # Android
xcrun simctl openurl booted "myapp://billing/success?session_id=cs_test_123"            # iOS 模拟器

# 本地转发 webhook
stripe listen --forward-to localhost:3000/api/billing/webhook
```

## 常见问题

**Q: 支付完成后没回到应用?**
A: 依次检查:① `successUrl` 的 origin 是否在后端 `allowedRedirectOrigins`(否则 checkout 阶段就 400);② 中转页是否真的执行了 `location.href = 'myapp://…'`;③ scheme 是否注册成功;④ 浏览器是否拦截了跳转(需要用户确认「打开应用」)。

**Q: `sync` 返回 403?**
A: 该 Checkout 会话不属于当前认证用户——确认客户端发起 checkout 与调用 sync 用的是同一个用户凭证。
