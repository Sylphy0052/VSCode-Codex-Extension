import type { AttentionKind, WorkState } from '../../shared/model';

/** 要対応の種類の、画面に出す名前。 */
export const KINDS: Record<AttentionKind, string> = {
  permission: '操作の許可',
  question: '質問',
  plan: '計画の承認',
  stopped: '止まった',
  stalled: '応答なし',
};
/** 仕事の状態の、画面に出す名前。 */
export const STATES: Record<WorkState, string> = {
  idle: '終わった',
  running: '作業中',
  long: '長い処理',
  waiting: '返事待ち',
  failed: '止まった',
  stalled: '応答なし',
};
