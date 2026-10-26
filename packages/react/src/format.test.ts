import { describe, expect, it } from 'vitest';
import { formatMoney, toMinorUnits } from './format.js';

describe('formatMoney(最小货币单位 → 货币字符串)', () => {
  it('USD:$19.99 就是 $19.99(曾经被渲染成 $20.99),$9.99 不是 $10.99', () => {
    expect(formatMoney(1999, 'usd', 'en-US')).toBe('$19.99');
    expect(formatMoney(999, 'usd', 'en-US')).toBe('$9.99');
    expect(formatMoney(4900, 'usd', 'en-US')).toBe('$49.00');
    expect(formatMoney(5, 'usd', 'en-US')).toBe('$0.05');
    expect(formatMoney(0, 'usd', 'en-US')).toBe('$0.00');
    expect(formatMoney(123456789, 'usd', 'en-US')).toBe('$1,234,567.89');
  });

  it('CNY:同为 2 位小数(分);币种代码大小写不敏感', () => {
    expect(formatMoney(1999, 'cny', 'zh-CN')).toBe('¥19.99');
    expect(formatMoney(1999, 'CNY', 'zh-CN')).toBe('¥19.99');
    expect(formatMoney(50, 'cny', 'zh-CN')).toBe('¥0.50');
  });
});

describe('toMinorUnits(用户输入的主币种金额 → 最小货币单位)', () => {
  it('避开浮点误差', () => {
    expect(toMinorUnits(19.99)).toBe(1999);
    expect(toMinorUnits(50.5)).toBe(5050);
    expect(toMinorUnits(0.1 + 0.2)).toBe(30);
    expect(toMinorUnits(1)).toBe(100);
    expect(toMinorUnits(0)).toBe(0);
  });
});
