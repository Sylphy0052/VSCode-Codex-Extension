/**
 * 変更を拒否し、Web検索だけを通す新しい会話（Issue #2622）。議論と文書レビューで使う。
 *
 * 会話はタブとして開き、使い終わっても閉じない。利用者が中身を読み、不要なら自分で閉じる。
 * `vscode`に依存しない。
 */

import {
  awaitSingleTurn,
  SingleTurnCancelledError,
  SingleTurnTimeoutError,
} from '../orchestrator/planner';
import type { ApprovalHandler, TaskSession, TaskSessionHost } from '../orchestrator/taskSession';
import type { ChatState } from '../appserver/chatState';
import type { LoopStopReason } from '../loop/loopController';
import type { Logger } from '../log';
import type { Provider } from '../orchestrator/workflow';

export interface ReadOnlySessionInput {
  provider: Provider;
  model: string;
  effort: string;
  cwd: string;
  /** タブの名前。 */
  title: string;
  /** タブとして開くか。開いても元の会話のフォーカスは奪わない。 */
  openTab: boolean;
}

export type ReadOnlyTurnResult =
  | { ok: true; text: string }
  | { ok: false; kind: 'timeout' | 'failed' | 'cancelled'; reason: string };

export interface ReadOnlySession {
  readonly sessionId: string;
  /**
   * 1ターン送り、本文か失敗の理由を返す。利用者がタブへ直接送った発言への応答中なら、終わるのを
   * `timeoutMs`まで待ってから送る。
   */
  ask(
    text: string,
    options: { timeoutMs: number; signal?: AbortSignal | undefined },
  ): Promise<ReadOnlyTurnResult>;
  /**
   * 拒否した操作の数。Claude Codeの承認の要求を拒否した数で、Codexは常に0
   * （承認を求めず、sandboxがコマンドの書き込みを失敗させるため）。
   */
  deniedCount(): number;
}

/**
 * 承認の要求のうち通すツール。Claude Codeの承認の要求の`tool_name`と比べる。
 *
 * `WebFetch`は通さない。検索で見つけたページに誘導されると、読んだファイルの中身をURLに載せて
 * 外へ送れるため。
 */
const ALLOWED_TOOL = 'WebSearch';

/** 利用者が直接送った発言への応答が終わったかを見る間隔。 */
const IDLE_POLL_MS = 500;

/** 読み取り専用の会話を開く。開けなければ例外を投げる。 */
export async function openReadOnlySession(
  host: TaskSessionHost,
  input: ReadOnlySessionInput,
  log?: Logger,
): Promise<ReadOnlySession> {
  const session = await host.openTaskSession({
    cwd: input.cwd,
    config: {
      model: input.model,
      effort: input.effort,
      approvalMode: input.provider === 'claude' ? 'manual' : 'never',
    },
    sandbox: 'read-only',
    tabTitle: input.title,
    researchOnly: true,
    disableMcpServers: true,
    disableSkills: true,
    disableAutoHandoff: true,
    suppressSkillRetro: true,
    reflex: false,
  });
  let denied = 0;
  const approve: ApprovalHandler = (_approval, rawParams) => {
    if (rawParams['tool_name'] === ALLOWED_TOOL) {
      return Promise.resolve({ kind: 'auto', decision: 'accept' });
    }
    denied += 1;
    return Promise.resolve({
      kind: 'auto',
      decision: 'decline',
      message: 'この会話では変更や質問はできません。読み取りとWeb検索だけで答えてください',
    });
  };
  session.setApprovalHandler(approve);
  if (input.openTab) session.open({ preserveFocus: true });
  return createReadOnlySession(session, () => denied, log);
}

/** 応答中か、送信待ちの発言があるか。 */
function isOccupied(state: ChatState): boolean {
  return state.busy || state.queued.length > 0;
}

function createReadOnlySession(
  session: TaskSession,
  deniedCount: () => number,
  log: Logger | undefined,
): ReadOnlySession {
  /**
   * 以後の問いを受けない理由。途中で止めたターンは後から完了しうるので、その完了を次の問いの
   * 答えと取り違えないよう、止まり方が普通でなかった会話は使い続けない。
   */
  let broken: string | undefined;
  let stopReason: LoopStopReason | undefined;
  let turnText = '';
  // `awaitSingleTurn`は中断で終わったターンも本文で返すため、止まった理由を先に控える
  session.onFinished((reason, state) => {
    stopReason = reason;
    turnText = state.turnResultText;
    occupied = isOccupied(state);
  });
  // 参加者のタブへは利用者も直接送れる。その応答の途中で問いを送ると、利用者への答えを問いの答えと
  // 取り違えるため、終わるまで待つ
  let occupied = false;
  session.onStateChanged((state) => {
    occupied = isOccupied(state);
  });
  const waitUntilFree = async (
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (occupied && signal?.aborted !== true && session.isDisposed?.() !== true) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, IDLE_POLL_MS));
    }
    return true;
  };

  return {
    sessionId: session.sessionId,
    deniedCount,
    async ask(text, { timeoutMs, signal }) {
      const unusable = (): ReadOnlyTurnResult | undefined => {
        if (signal?.aborted === true) {
          return { ok: false, kind: 'cancelled', reason: '取り消された' };
        }
        if (session.isDisposed?.() === true) broken ??= '会話が閉じられた';
        return broken === undefined ? undefined : { ok: false, kind: 'failed', reason: broken };
      };
      const before = unusable();
      if (before !== undefined) return before;
      if (!(await waitUntilFree(timeoutMs, signal))) {
        return {
          ok: false,
          kind: 'timeout',
          reason: `${Math.round(timeoutMs / 1000)}秒待っても、別の発言への応答が終わらなかった`,
        };
      }
      const after = unusable();
      if (after !== undefined) return after;
      stopReason = undefined;
      turnText = '';
      try {
        await awaitSingleTurn(session, text, {
          timeoutMs,
          log,
          label: '読み取り専用の会話',
          logPrefix: '[readOnlySession]',
          signal,
        });
      } catch (error) {
        if (error instanceof SingleTurnCancelledError) {
          broken = '前の問いを取り消した会話は使えない';
          return { ok: false, kind: 'cancelled', reason: '取り消された' };
        }
        if (error instanceof SingleTurnTimeoutError) {
          broken = '前の問いが期限切れになった会話は使えない';
          return {
            ok: false,
            kind: 'timeout',
            reason: `${Math.round(timeoutMs / 1000)}秒以内に答えが返らなかった`,
          };
        }
        return {
          ok: false,
          kind: 'failed',
          reason: error instanceof Error ? error.message : String(error),
        };
      }
      if (stopReason !== 'done' && stopReason !== 'maxReached') {
        broken =
          session.isDisposed?.() === true
            ? '会話が閉じられた'
            : `ターンが途中で止められた（${stopReason ?? '理由不明'}）`;
        return { ok: false, kind: 'failed', reason: broken };
      }
      // 本文が空のとき、`awaitSingleTurn`は会話に残る前の発言を返しうるため使わない
      return turnText.trim() === ''
        ? { ok: false, kind: 'failed', reason: '答えの本文が空だった' }
        : { ok: true, text: turnText };
    },
  };
}
