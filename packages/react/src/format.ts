/**
 * 金额格式化(最小货币单位 → 本地化货币字符串)。USD / CNY 均为 2 位小数。
 * 例:formatMoney(1999, 'usd', 'en-US') → "$19.99";formatMoney(1999, 'cny', 'zh-CN') → "¥19.99"
 */
export function formatMoney(minorUnits: number, currency: string, locale?: string): string {
  return new Intl.NumberFormat(locale, { style: 'currency', currency: currency.toUpperCase() }).format(minorUnits / 100);
}

/** 把用户输入的主币种金额(如 50.5)转成最小货币单位整数(5050);避开 50.5*100 之类的浮点误差 */
export function toMinorUnits(major: number): number {
  return Math.round((major + Number.EPSILON) * 100);
}
