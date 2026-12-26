import { parseLedger, textBeforeLedger, unsettledScenes } from '../secondOpinion/ledger';
import { redactCredentials } from '../secondOpinion/redact';
import type { StageReviewResult } from './taskRunState';
import { sanitizeInlineText } from './untrustedText';

/**
 * 直していない不具合が無いのに通過しなかったレビュー（Issue #2885）。残っているのは、確認できていない
 * 場面か、測った効果が基準に届かないことだけ。実行できない確認は実装へ差し戻しても終わらないので、
 * 関門では差し戻しを推奨にせず、確認できない理由を判断の材料に載せる。不合格のまま進んだときに
 * 残件へ残す文も、ここで作る。
 */

/** 関門と実装の工程へ渡す、通過しなかった理由の長さの上限。 */
export const MAX_REVIEW_REASON_LENGTH = 300;

/**
 * 直していない不具合が無い不合格か。台帳を読めないレビューは、不具合の有無が分からないので含めない。
 */
export function isFailedWithoutDefect(review: StageReviewResult | undefined): boolean {
  return (
    review !== undefined &&
    !review.passed &&
    review.remainingFindings.length === 0 &&
    review.ledger?.kind === 'parsed' &&
    review.ledger.digest.openFindingCount === 0
  );
}

/**
 * レビューの要約のうち、台帳より前の文（通過しなかった理由）。外部由来なので1行に均して切る。
 * 切った後では途中で切れた認証情報を見分けられないので、先に伏せる。台帳だけの要約なら空文字。
 */
export function reviewFailureReason(review: StageReviewResult): string {
  const { text } = redactCredentials(textBeforeLedger(review.summary));
  return sanitizeInlineText(text, MAX_REVIEW_REASON_LENGTH).trim();
}

/**
 * 危険な語を調べる対象の文。未実測の場面は、`parseLedger`が文と根拠を長さで切るので、IDだけを受け取って
 * 元の行を全文集める。理由は判定に渡す長さまでにする。要約の残りは直した指摘やトークンの使用量の説明が
 * 主で、含めると確かめ終えた話で止まる。
 */
export function unconfirmedText(review: StageReviewResult): string {
  const ledger = parseLedger(review.summary);
  const ids = new Set((ledger === undefined ? [] : unsettledScenes(ledger)).map((s) => s.id));
  const lines = review.summary.split(/\r?\n/).filter((line) => {
    const id = /^\s*(?:[-*]\s+)?(S\d+)[\s:：.、]/.exec(line)?.[1];
    return id !== undefined && ids.has(id);
  });
  return [reviewFailureReason(review), ...lines].join('\n');
}

/**
 * 不合格のまま進んだときに残件へ残す文（1件1行）。合格なら空。残した指摘（`remainingFindings`）は
 * レビューの報告を受けた時点で積まれているので、ここには含めない。
 */
export function proceededRemainingTexts(review: StageReviewResult | undefined): string[] {
  if (review === undefined || review.passed) {
    return [];
  }
  const digest = review.ledger?.kind === 'parsed' ? review.ledger.digest : undefined;
  const unsettledScenes = digest?.unsettledScenes ?? [];
  const rest = (digest?.unsettledSceneCount ?? 0) - unsettledScenes.length;
  const reason = reviewFailureReason(review);
  return [
    ...unsettledScenes.map((scene) => {
      const evidence = (scene.evidence ?? '').trim();
      return `未確認のまま進んだ場面: ${scene.id} ${scene.text}${evidence === '' ? '' : `（根拠: ${evidence}）`}`;
    }),
    ...(rest > 0 ? [`未確認のまま進んだ場面: ほか${String(rest)}件`] : []),
    ...(reason === '' ? [] : [`不合格のまま進んだレビューの理由: ${reason}`]),
  ];
}
