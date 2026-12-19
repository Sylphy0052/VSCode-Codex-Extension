/** Antigravityと今の担当の、換算額の比較（Issue #2642）。採点を始める前に使う。 */

import { DOC_REVIEW_ASPECT_IDS, type DocReviewAspectId } from '../../../src/docReview/aspects';

import { ANTIGRAVITY_CANDIDATE } from './candidates';
import { CURRENT_ASSIGNMENTS } from './rules';
import { readPublishedRows, readValidTurns } from './store';
import type { ScoreRow } from './types';

type Costed = Pick<ScoreRow, 'key' | 'costUsd'>;

/** 1ターンあたりの平均。1つでも換算額が欠けていれば計算しない。 */
export function meanCost(turns: readonly Costed[]): number {
  if (turns.length === 0) throw new Error('換算額を比べるターンがありません');
  const total = turns.reduce((sum, turn) => {
    if (turn.costUsd === null) throw new Error(`${turn.key}の換算額がありません`);
    return sum + turn.costUsd;
  }, 0);
  return total / turns.length;
}

/** 今の担当の、#2631での結果。 */
export function currentRows(aspect: DocReviewAspectId, documentId?: string): ScoreRow[] {
  return readPublishedRows().filter(
    (row) =>
      row.aspect === aspect &&
      row.candidate === CURRENT_ASSIGNMENTS[aspect] &&
      (documentId === undefined || row.documentId === documentId),
  );
}

/** 本番で測った観点を、安くなる幅の大きい順に並べる。測り終えていなければ例外にする。 */
export function aspectsBySaving(phase: string): DocReviewAspectId[] {
  const turns = readValidTurns(phase);
  return DOC_REVIEW_ASPECT_IDS.filter((aspect) => ANTIGRAVITY_CANDIDATE.aspects.includes(aspect))
    .map((aspect) => {
      const own = turns.filter((turn) => turn.aspect === aspect);
      const current = currentRows(aspect);
      if (own.length !== current.length) {
        throw new Error(`${aspect}が${own.length}/${current.length}ターンです`);
      }
      return { aspect, saving: 1 - meanCost(own) / meanCost(current) };
    })
    .sort((a, b) => b.saving - a.saving)
    .map(({ aspect }) => aspect);
}
