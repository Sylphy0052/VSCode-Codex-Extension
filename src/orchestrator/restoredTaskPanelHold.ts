/**
 * ウィンドウを開き直した後に復元されたオーケストレータモードのタブを、表示専用で預かるかの判定
 * （Issue #1775・#2225）。`extension.ts`の結線から切り出してテストする（Issue #2231）。
 */

/** 前の世代のOrchestratorの会話かを引く口（Issue #2225）。`setupTaskRun`が中身を入れる。 */
export interface SupersededSessionHolder {
  isSuperseded?: (sessionId: string) => boolean;
}

/**
 * 復元されたタブを預かるかを決める関数を作る。終わっていないrunの会話のタブは預かり、runの再開で
 * 同じ工程・Orchestratorを開き直すときに引き取らせる。ただし新しい世代のOrchestratorが開いている
 * 間に復元された前の世代のタブは、預からずに閉じる。`holder`の中身は後から入る（チャット画面を
 * 組み立てる時点では`setupTaskRun`がまだ走っていない）ため、呼ばれるたびに読む。
 */
export function createRestoredTaskPanelHold(
  holder: SupersededSessionHolder,
  hasUnfinishedRunSessionRef: (sessionId: string) => boolean,
): (sessionId: string) => boolean {
  return (sessionId) =>
    holder.isSuperseded?.(sessionId) !== true && hasUnfinishedRunSessionRef(sessionId);
}
