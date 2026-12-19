/** 見込み額の表示（Issue #2426）。拡張側の案内と設定欄で同じ書き方にする。 */
export function formatAmount(amount: number, currency: string): string {
  return `${amount < 0.01 ? amount.toFixed(4) : amount.toFixed(2)} ${currency}`;
}
