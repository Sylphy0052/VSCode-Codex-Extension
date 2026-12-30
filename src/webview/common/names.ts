import type { AttentionKind } from '../../shared/model';

/** 要対応の種類の、画面に出す名前。 */
export const KINDS: Record<AttentionKind, string> = {
  permission: '操作の許可',
  question: '質問',
  plan: '計画の承認',
  stopped: '止まった',
  stalled: '応答なし',
};
