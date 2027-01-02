/** Antigravityの`session/prompt`の応えに付く、使った量（1.6.7で確かめた形）。その応答の分で、累計ではない。 */
import type { Spent } from '../../shared/spent';
import { isRecord, type Raw } from './raw';

/** 中断などで付いていなければ空。入力はキャッシュ読みを含まず、出力は考えた分を含む。モデルの名前は付かない。 */
export function spentIn(result: Raw): Spent[] {
  const { usage } = result;
  if (!isRecord(usage)) return [];
  const count = (key: string): number => {
    const value = usage[key];
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
  };
  return [
    {
      model: '',
      input: count('inputTokens'),
      cacheRead: count('cachedReadTokens'),
      cacheWrite: count('cachedWriteTokens'),
      output: count('outputTokens'),
    },
  ];
}
