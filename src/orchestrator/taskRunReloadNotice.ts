/**
 * 再読み込み後の自動再開（Issue #2225）の状態を、Kanbanに出す1行の文にする（Issue #2231）。
 * 描画スクリプトの中で文を決めるとテストできないため、純粋関数としてここに置き、Kanbanには
 * 決めた文だけを渡す。
 */
import { sanitizeInlineText } from './untrustedText';

/** 自動再開が人の「再開」へ回した理由。 */
export type ReloadResumeNotice =
  /** 最初の専有権の取得に失敗して待った。待つ間に別のウィンドウが進めた状態は見えない。 */
  | { kind: 'staleAfterLeaseWait' }
  /** 専有権と関係のない例外（保存の失敗など）で自動再開できなかった。 */
  | { kind: 'failed'; reason: string };

export interface ReloadResumeStatus {
  /** 専有権の空きを待っている。 */
  awaitingResume?: true | undefined;
  notice?: ReloadResumeNotice | undefined;
}

/**
 * 自動再開の失敗で人へ回したのに、runの一時停止を保存できていない（Issue #2233）。このrunは
 * `pump`の前処理が一時停止を保存できるまで工程を選ばないので、Kanbanには一時停止中と同じ
 * 「再開」を出し、人が保留を解けるようにする。
 */
export function isReloadHoldUnsaved(
  notice: ReloadResumeNotice | undefined,
  run: { haltedByUser: boolean; active: boolean } | undefined,
): boolean {
  return notice?.kind === 'failed' && run !== undefined && run.active && !run.haltedByUser;
}

/** 失敗の理由（例外の文）を表示に入れるときの上限。 */
export const RELOAD_FAILURE_REASON_MAX_LENGTH = 200;

export const RELOAD_WAITING_TEXT = '別のウィンドウが動かしている可能性があり、待っている';

export const RELOAD_STALE_TEXT =
  '別のウィンドウが動かしていたため自動で再開せず一時停止した。状態が古い可能性があるので、PRと工程を確かめてから「再開」する';

/**
 * Kanbanに出す文。出すものが無ければ`undefined`。人へ回した理由（`notice`）を待機中より優先する。
 * 失敗の理由は外部由来（例外の文）なので、制御文字を空白にして上限で切る。
 */
export function describeReloadResumeStatus(status: ReloadResumeStatus): string | undefined {
  const notice = status.notice;
  if (notice?.kind === 'staleAfterLeaseWait') {
    return RELOAD_STALE_TEXT;
  }
  if (notice?.kind === 'failed') {
    const reason = sanitizeInlineText(notice.reason, RELOAD_FAILURE_REASON_MAX_LENGTH).trim();
    return `自動再開に失敗した（${reason === '' ? '理由不明' : reason}）。確かめてから「再開」する`;
  }
  return status.awaitingResume === true ? RELOAD_WAITING_TEXT : undefined;
}
