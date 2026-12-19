/**
 * ローカルの会話（Issue #2422）から、会話の内容を別のモデルやサービスへ渡す操作の一覧。
 * 渡す操作を新しく作ったときは、ここへ足して`BaseChatViewManager.localTransferRefusal`で断る。
 */
export const LOCAL_BLOCKED_TRANSFERS = {
  secondOpinion: 'セカンドオピニオン',
  reconsider: '再考',
  webGpt: 'WebGPTとの議論',
  debate: '議論',
  docReview: '文書レビュー',
  orchestrator: 'オーケストレータの起動',
  takeover: '担当CLIの交代',
  sideQuestion: '他の会話や統括ページからの脇道の質問',
} as const;

export type LocalBlockedTransfer = keyof typeof LOCAL_BLOCKED_TRANSFERS;

/** 会話の画面から届く操作のうち、内容を渡すもの。 */
export const LOCAL_BLOCKED_MESSAGES: ReadonlyMap<string, LocalBlockedTransfer> = new Map([
  ['secondOpinion', 'secondOpinion'],
  ['secondOpinionContinue', 'secondOpinion'],
  ['secondOpinionUpdateMaterial', 'secondOpinion'],
  ['secondOpinionDraft', 'secondOpinion'],
  ['secondOpinionApprove', 'secondOpinion'],
  ['reconsider', 'reconsider'],
  ['debate', 'debate'],
  ['docReview', 'docReview'],
  ['webGptDiscussion', 'webGpt'],
  ['askChatGptDiscuss', 'webGpt'],
] as const);

export function localTransferMessage(transfer: LocalBlockedTransfer): string {
  return `ローカルの会話では、内容を外部へ送らないよう、${LOCAL_BLOCKED_TRANSFERS[transfer]}を使えません`;
}

/** 文脈の上限と補助のモデルが起動時に決まるため、途中では変えさせない。 */
export const LOCAL_MODEL_FIXED_MESSAGE =
  'ローカルの会話では、途中でモデルとeffortを変えられません。別のモデルを使うときは、新しい会話を開いてください';
