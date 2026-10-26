import { describe, expect, it } from 'vitest';
import { assertAllowedExternalUrl, isDeepLink, parseDeepLink } from './deeplink.js';

describe('parseDeepLink', () => {
  it('success:只放行形如 cs_… 的 session id', () => {
    expect(parseDeepLink('myapp://success?session_id=cs_test_a1B2', 'myapp')).toEqual({ type: 'success', sessionId: 'cs_test_a1B2' });
    expect(parseDeepLink('myapp://success/?session_id=cs_live_x', 'myapp')).toEqual({ type: 'success', sessionId: 'cs_live_x' });
    for (const bad of [
      'myapp://success',
      'myapp://success?session_id=',
      'myapp://success?session_id=sub_123',
      'myapp://success?session_id=cs_ok%3B%20DROP',
      'myapp://success?session_id=../../etc/passwd',
    ]) {
      expect(parseDeepLink(bad, 'myapp')).toBeNull();
    }
  });

  it('cancel;其它路径 / 其它协议 / 非法 URL → null', () => {
    expect(parseDeepLink('myapp://cancel', 'myapp')).toEqual({ type: 'cancel' });
    expect(parseDeepLink('myapp://cancel/', 'myapp')).toEqual({ type: 'cancel' });
    expect(parseDeepLink('myapp://billing/other?session_id=cs_x', 'myapp')).toBeNull();
    expect(parseDeepLink('myapp://evil/success?session_id=cs_x', 'myapp')).toBeNull();
    expect(parseDeepLink('otherapp://success?session_id=cs_x', 'myapp')).toBeNull();
    expect(parseDeepLink('https://evil.test/success?session_id=cs_x', 'myapp')).toBeNull();
    expect(parseDeepLink('myapp://', 'myapp')).toBeNull();
  });
});

describe('parseDeepLink: 兼容写法', () => {
  it('接受 billing/ 前缀(docs/GUI_INTEGRATION.md 的写法);协议名不区分大小写', () => {
    expect(parseDeepLink('myapp://billing/success?session_id=cs_test_1', 'myapp')).toEqual({ type: 'success', sessionId: 'cs_test_1' });
    expect(parseDeepLink('myapp://billing/cancel', 'myapp')).toEqual({ type: 'cancel' });
    expect(parseDeepLink('MyApp://success?session_id=cs_test_1', 'myapp')).toEqual({ type: 'success', sessionId: 'cs_test_1' });
    expect(isDeepLink('MYAPP://x', 'myapp')).toBe(true);
    expect(isDeepLink('https://x', 'myapp')).toBe(false);
  });
});

describe('assertAllowedExternalUrl', () => {
  it('默认只允许 Stripe 的 checkout / 客户门户 https 地址', () => {
    expect(assertAllowedExternalUrl('https://checkout.stripe.com/c/pay/cs_test_1').hostname).toBe('checkout.stripe.com');
    expect(assertAllowedExternalUrl('https://billing.stripe.com/p/session/x').hostname).toBe('billing.stripe.com');
  });

  it('拒绝非 https、不在白名单的主机、伪装域名与非法 URL', () => {
    for (const bad of [
      'http://checkout.stripe.com/c/pay/x',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://evil.test/c/pay/x',
      'https://checkout.stripe.com.evil.test/x',
      'https://evil.test/?u=https://checkout.stripe.com',
      'not a url',
    ]) {
      expect(() => assertAllowedExternalUrl(bad)).toThrow();
    }
  });

  it('allowedHosts 可自定义', () => {
    expect(assertAllowedExternalUrl('https://pay.example.com/x', ['pay.example.com']).hostname).toBe('pay.example.com');
    expect(() => assertAllowedExternalUrl('https://checkout.stripe.com/x', ['pay.example.com'])).toThrow();
  });
});
