/** 題・通知・要対応に出す、1行の文。AIやIssueから来た文を、見た目を偽れない形にする。 */
import { redact } from './redact';

/** 見えない文字と、文の向きを変える文字。前後の文と違う意味に見せられる。 */
const INVISIBLE = /[\u00AD\u061C\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/gu;
const BREAKS = /[\p{Cc}\p{Zl}\p{Zp}\s]+/gu;

/** 切っていない全文に掛ける。見えない文字を先に消さないと、それを挟んだ認証情報を見落とす。 */
export function toLine(text: string): string {
  return redact(text.replace(INVISIBLE, '').replace(BREAKS, ' ').trim());
}

export function toLabel(text: string, max: number): string {
  const letters = [...toLine(text)];
  return letters.length > max ? `${letters.slice(0, max).join('')}…` : letters.join('');
}
