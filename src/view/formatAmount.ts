const SMALL_AMOUNT = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 3 });

/**
 * 見込み額の表示（Issue #2426）。拡張側の案内と設定欄で同じ書き方にする。1回の依頼の額は小さく、
 * 小数2桁では上限との大小が読めないので、1未満は有効数字3桁で出す。
 */
export function formatAmount(amount: number, currency: string): string {
  return `${amount < 1 ? SMALL_AMOUNT.format(amount) : amount.toFixed(2)} ${currency}`;
}
