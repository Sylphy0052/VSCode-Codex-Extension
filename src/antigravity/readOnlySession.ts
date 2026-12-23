/**
 * Antigravityの、変更を拒否する会話（Issue #2636）。承認の要求をすべて断り、拒否で途切れた応答を
 * 1回だけ続けさせる。文書レビューで使う。`vscode`に依存しない。
 *
 * 書き込みは`reviewJail.ts`の隔離が止める。ここでの拒否は、隔離で止められない操作
 * （コマンド・MCPツール）のためでもある。
 */

import type { ReadOnlySession, ReadOnlyTurnResult } from '../readOnlySession/readOnlySession';

import { record, rows, str, type Fields } from './acp';
import { childIdOf } from './childId';

/** レビューの会話を固定するモード。編集とコマンドの前に承認を求める。 */
export const REVIEW_MODE = 'default';

/** 拒否した時点で応答が終わるため、途切れたときに1回だけ送る続行の指示。 */
export const CONTINUE_PROMPT =
  'その操作は許可されていません。コマンドの実行やファイルの変更はせず、ここまでに読めた内容だけで、最初の依頼の書式どおりにレビューの結果を答えてください。';

/** Antigravityの依頼文の末尾にだけ足す文。コマンドを試すと、拒否でその時点の応答が終わるため。 */
export const NO_COMMAND_NOTE =
  'コマンドは実行しないでください。ファイルの閲覧には閲覧用のツールを使ってください。';

/** 依頼を送る前に、使えないと分かった。別の担当へ置き換えてよい。 */
export class AntigravityUnavailableError extends Error {}

export interface ReviewTurn {
  stopReason: string;
  totalTokens: number | undefined;
}

/** 会話との接続。`chat.ts`のタブが渡す。 */
export interface ReviewPort {
  readonly sessionId: string;
  /** 今のモード。 */
  mode(): string;
  /** 送ってはいけない理由（許可の設定が足された、会話が閉じた、利用者への応答中など）。 */
  blocked(): string | undefined;
  prompt(text: string): Promise<ReviewTurn>;
  /** 応答を止める。止まるまでは待たない。 */
  cancel(): void;
}

type Stop = { kind: 'timeout' | 'failed' | 'cancelled'; reason: string };

export class AntigravityReadOnlySession implements ReadOnlySession {
  private denied = 0;
  private deniedInTurn = false;
  /** 最後のツールの呼び出しより後の本文。途中経過の文を結果と取り違えないために分ける。 */
  private text = '';
  private running = false;
  private broken: string | undefined;
  private halt: ((stop: Stop) => void) | undefined;

  constructor(private readonly port: ReviewPort) {}

  get sessionId(): string {
    return this.port.sessionId;
  }

  get busy(): boolean {
    return this.running;
  }

  deniedCount(): number {
    return this.denied;
  }

  /** `session/update`の中身を渡す。 */
  observe(update: Fields): void {
    if (!this.running) return;
    // 子の操作は親の発言の途中にも届くので、本文を捨てない（Issue #2713）
    if (update.sessionUpdate === 'tool_call' && childIdOf(str(update.toolCallId)) === undefined)
      this.text = '';
    if (update.sessionUpdate === 'agent_message_chunk') {
      const content = record(update.content);
      if (content.type === 'text') this.text += str(content.text);
    }
    if (
      update.sessionUpdate === 'current_mode_update' &&
      str(update.currentModeId) !== REVIEW_MODE
    ) {
      this.halt?.({ kind: 'failed', reason: '応答中に、承認の求め方のモードが変わった' });
    }
  }

  /** 承認の要求を断る。返す値は`session/request_permission`の選択肢のID。 */
  deny(params: Fields): string | undefined {
    this.denied += 1;
    this.deniedInTurn = true;
    return str(rows(params.options).find((o) => o.kind === 'reject_once')?.optionId) || undefined;
  }

  /** 接続が切れた。 */
  closed(reason: string): void {
    this.broken ??= reason;
    this.halt?.({ kind: 'failed', reason });
  }

  async ask(
    text: string,
    options: { timeoutMs: number; signal?: AbortSignal | undefined },
  ): Promise<ReadOnlyTurnResult> {
    if (options.signal?.aborted === true) {
      return { ok: false, kind: 'cancelled', reason: '取り消された' };
    }
    const refused = this.broken ?? (this.running ? '別の問いに応答中' : undefined);
    if (refused !== undefined) return { ok: false, kind: 'failed', reason: refused };
    this.running = true;
    let stop: Stop | undefined;
    const stopped = new Promise<Stop>((resolve) => {
      this.halt = (value) => {
        stop ??= value;
        resolve(stop);
      };
    });
    const timer = setTimeout(
      () =>
        this.halt?.({
          kind: 'timeout',
          reason: `${Math.round(options.timeoutMs / 1000)}秒以内に応答が終わらなかった`,
        }),
      options.timeoutMs,
    );
    const onAbort = (): void => this.halt?.({ kind: 'cancelled', reason: '取り消された' });
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const failure = (value: Stop): ReadOnlyTurnResult => ({ ok: false, ...value });
    try {
      return await Promise.race([
        this.turns(text, () => stop !== undefined),
        stopped.then(failure),
      ]);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return failure({ kind: 'failed', reason });
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (stop !== undefined) {
        // 止めた応答は後から届きうるので、この会話では続けて問わない
        this.broken ??= '途中で止めた会話は使えない';
        this.port.cancel();
      }
      this.halt = undefined;
      this.running = false;
    }
  }

  /** 依頼を送り、拒否で途切れたら1回だけ続けさせる。 */
  private async turns(request: string, isStopped: () => boolean): Promise<ReadOnlyTurnResult> {
    const failed = (reason: string): ReadOnlyTurnResult => ({ ok: false, kind: 'failed', reason });
    let totalTokens: number | undefined = 0;
    for (const prompt of [request, CONTINUE_PROMPT]) {
      const mode = this.port.mode();
      const blocked =
        mode === REVIEW_MODE
          ? this.port.blocked()
          : `承認を求めるモード（${REVIEW_MODE}）になっていない（今は${mode || '不明'}）`;
      if (blocked !== undefined) return failed(blocked);
      this.text = '';
      this.deniedInTurn = false;
      const turn = await this.port.prompt(prompt);
      if (isStopped()) return failed('途中で止めた');
      totalTokens =
        totalTokens === undefined || turn.totalTokens === undefined
          ? undefined
          : totalTokens + turn.totalTokens;
      if (turn.stopReason !== 'end_turn') {
        return failed(`応答が最後まで終わらなかった（${turn.stopReason || '理由不明'}）`);
      }
      const text = this.text.trim();
      if (text !== '') return { ok: true, text, totalTokens };
      if (!this.deniedInTurn) return failed('本文の無い応答で終わった');
    }
    return failed('操作を拒否したところで応答が途切れ、続けさせても結果が出なかった');
  }
}
