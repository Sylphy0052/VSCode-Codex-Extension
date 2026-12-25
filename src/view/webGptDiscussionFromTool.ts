import * as vscode from 'vscode';

import { readWebGptAutoStart } from '../config';
import type {
  WebGptDiscussionToolArgs,
  WebGptDiscussionToolResult,
} from '../orchestrator/messaging';

import {
  completeWebGptDiscussionValues,
  prepareWebGptDiscussion,
  prepareWebGptDiscussionWithoutPrompt,
  reportDiscussionError,
  validateWebGptDiscussionInitial,
  type CompleteWebGptDiscussionValues,
  type PrepareWebGptDiscussionOptions,
} from './webGptDiscussionCommand';
import { panelIdlePort, whenIdle, type IdlePanel } from './whenIdle';

/**
 * エージェントのツール呼び出し（`start_webgpt_discussion`）からWebGPTとの議論を始める
 * （Issue #2051）。Codex・Claude Codeのビューで共通の部分。
 *
 * 流れ: 初期値を検証 → 既存の入力欄で利用者が確認 → 受け付けてツールへ返す →
 * 起動元のターンが終わり送信待ちが無くなったら、ビューの開始処理（`discussWithWebGptIn`）を
 * 入力済みの値で実行する。
 *
 * 議題と送信上限がそろい、設定`agent.webGpt.autoStart`がオンなら、利用者の確認を省く
 * （Issue #2732）。代わりに、ターンが終わってから猶予を置き、その間は通知から取り消せる。
 * 議論を始めた会話は、利用者が次に発言するまで省かない。ChatGPTの回答に混ざった指示で次の議論が
 * 始まり、送信上限を超えて送り続けることを防ぐため。
 *
 * 受け付けてから開始するまでの扱い:
 * - 会話を閉じたら破棄する。
 * - 利用者が停止した・別の発言を送った場合は破棄しない。送信待ちが空になってから始める
 *   （確認済みの依頼を黙って捨てない）。やめたいときは受付の通知の「取り消す」で取り消す。
 */

/**
 * 入力欄の確認を待つ上限。Codexのツール呼び出しの時間切れ（`tool_timeout_sec`）より短くし、
 * 時間切れの後に受け付けてしまう（エージェントは失敗と思っているのに議論が始まる）ことを防ぐ。
 */
export const WEB_GPT_TOOL_CONFIRM_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Codexへ渡す、会話ごとのメッセージング用MCPのツール時間切れ（秒）。既定（60秒）のままだと
 * 利用者が入力欄を確認する前に時間切れになる。確認待ちの上限より長くする。
 */
export const SESSION_MESSAGING_TOOL_TIMEOUT_SEC = 15 * 60;

/** 確認を省いた議論を、ターンの終了後に始めるまでの猶予。この間は通知から取り消せる。 */
export const WEB_GPT_AUTO_START_GRACE_MS = 10 * 1000;

/** 猶予の通知に出す議題の文字数。全文は会話のツール呼び出しに残る。 */
const COUNTDOWN_TOPIC_LENGTH = 80;

const TURN_END_REMINDER =
  'WebGPTとの議論を受け付けました。このターンをここで終えてください。ターンの終了後に拡張機能が議論の手順を送ります。';

export type PreparedWebGptDiscussion = NonNullable<
  Awaited<ReturnType<typeof prepareWebGptDiscussion>>
>;

/** ビューが提供する会話の操作。 */
export interface WebGptToolRequestHost<TPanel> {
  /** 入力欄の見出しに出す会話名。 */
  title(entry: TPanel): string;
  /** 会話がまだ開いているか（閉じたら予約を破棄する）。 */
  isOpen(entry: TPanel): boolean;
  /** 応答中でも送信待ちありでもないか。 */
  isIdle(entry: TPanel): boolean;
  /** この会話では受け付けられない理由（入力ロック中・三点メニューから準備中など）。 */
  unavailableReason(entry: TPanel): string | undefined;
  /** 状態が変わるたびに呼ばれるlistenerを登録し、解除する関数を返す。 */
  onStateChanged(entry: TPanel, listener: () => void): () => void;
  /** 入力済みの値で議論を開始する（三点メニューと同じ開始処理）。 */
  start(entry: TPanel, request: PreparedWebGptDiscussion): Promise<void>;
}

/** 確認を省いて始める経路の差し替え口（テスト用）。 */
export interface WebGptAutoStart {
  isEnabled(): boolean;
  prepare(values: CompleteWebGptDiscussionValues): Promise<PreparedWebGptDiscussion>;
  graceMs: number;
}

const DEFAULT_AUTO_START: WebGptAutoStart = {
  isEnabled: readWebGptAutoStart,
  prepare: prepareWebGptDiscussionWithoutPrompt,
  graceMs: WEB_GPT_AUTO_START_GRACE_MS,
};

export class WebGptToolRequests<TPanel extends object> {
  /**
   * 確認中または予約中の会話と、それを打ち切る関数。1会話につき1件だけ受け付ける。
   * 確認中は入力欄を閉じ、予約中は予約を破棄する。
   */
  private readonly inFlight = new Map<TPanel, () => void>();
  /**
   * 議論を始めたか、利用者の発言でない送信を受けてから、利用者がまだ発言していない会話。
   * 確認を省かない。
   */
  private readonly confirmUntilUserSend = new WeakSet<TPanel>();

  constructor(
    private readonly host: WebGptToolRequestHost<TPanel>,
    private readonly prepare: (
      useCurrentContext: boolean,
      options: PrepareWebGptDiscussionOptions,
    ) => Promise<PreparedWebGptDiscussion | undefined> = prepareWebGptDiscussion,
    private readonly confirmTimeoutMs = WEB_GPT_TOOL_CONFIRM_TIMEOUT_MS,
    private readonly autoStart: WebGptAutoStart = DEFAULT_AUTO_START,
  ) {}

  /** この会話で予約中・確認中の依頼があるか。 */
  has(entry: TPanel): boolean {
    return this.inFlight.has(entry);
  }

  /** 議論の手順を送る直前に呼ぶ。三点メニューから始めた議論も含む。 */
  noteDiscussionStarted(entry: TPanel): void {
    this.confirmUntilUserSend.add(entry);
  }

  /**
   * 会話へ発言が送られるたびに呼ぶ（Issue #2862）。利用者の発言（入力欄とMission Control）なら
   * 確認を省けるように戻し、それ以外の送信なら、議論をしていない会話でも確認を省かない。
   */
  noteSend(entry: TPanel, isFromUser: boolean): void {
    if (isFromUser) {
      this.confirmUntilUserSend.delete(entry);
    } else {
      this.confirmUntilUserSend.add(entry);
    }
  }

  /**
   * 引き継ぎ先を開いたとき、初回の指示を送る前に呼ぶ（Issue #2858）。引き継ぎの指示は利用者の
   * 発言ではないため、元の会話で確認を省かないなら、引き継ぎ先でも省かない。
   */
  inheritDiscussionStarted(from: TPanel, to: TPanel): void {
    if (this.confirmUntilUserSend.has(from)) {
      this.confirmUntilUserSend.add(to);
    }
  }

  /** 会話を閉じたときに呼ぶ。確認中なら入力欄を閉じ、予約中なら破棄する。 */
  cancel(entry: TPanel): void {
    this.inFlight.get(entry)?.();
  }

  async request(
    entry: TPanel,
    args: WebGptDiscussionToolArgs,
  ): Promise<WebGptDiscussionToolResult> {
    if (this.inFlight.has(entry)) {
      return reject('この会話では既にWebGPTとの議論を確認中か、開始待ちです');
    }
    const unavailable = this.host.unavailableReason(entry);
    if (unavailable !== undefined) {
      return reject(unavailable);
    }
    const invalid = validateWebGptDiscussionInitial(args);
    if (invalid !== undefined) {
      return reject(invalid);
    }
    this.inFlight.set(entry, () => undefined);
    let accepted = false;
    try {
      const canSkipPrompt = this.autoStart.isEnabled() && !this.confirmUntilUserSend.has(entry);
      const complete = canSkipPrompt ? completeWebGptDiscussionValues(args) : undefined;
      const prepared =
        complete === undefined
          ? await this.confirm(entry, args)
          : { ok: true as const, value: await this.autoStart.prepare(complete) };
      if (!prepared.ok) {
        return reject(prepared.reason);
      }
      if (!this.host.isOpen(entry)) {
        return reject('確認の間に会話が閉じられたため、開始しませんでした');
      }
      this.schedule(entry, prepared.value, complete === undefined ? 0 : this.autoStart.graceMs);
      accepted = true;
      return { accepted: true, reason: TURN_END_REMINDER };
    } catch (error) {
      return reject(error instanceof Error ? error.message : String(error));
    } finally {
      if (!accepted) {
        this.inFlight.delete(entry);
      }
    }
  }

  /** 既存の入力欄を初期値付きで開き、上限時間まで確認を待つ。 */
  private async confirm(
    entry: TPanel,
    args: WebGptDiscussionToolArgs,
  ): Promise<{ ok: true; value: PreparedWebGptDiscussion } | { ok: false; reason: string }> {
    const source = new vscode.CancellationTokenSource();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      source.cancel();
    }, this.confirmTimeoutMs);
    this.inFlight.set(entry, () => source.cancel());
    try {
      // 入力欄は1行で長い議題の全体が見えないため、先に依頼の全文をモーダルで見せる。
      // Chromeの起動・接続もこの同意の後にする
      // モーダルはAPIから閉じられないため、会話を閉じた・時間切れなら待たずに打ち切る
      const proceed = await raceCancellation(
        askToProceed(this.host.title(entry), args),
        source.token,
      );
      if (proceed && !source.token.isCancellationRequested) {
        const value = await this.prepare(true, {
          initial: args,
          token: source.token,
          requester: this.host.title(entry),
        });
        if (value !== undefined && !source.token.isCancellationRequested) {
          return { ok: true, value };
        }
      }
      let reason = '利用者が確認をキャンセルしたため、開始しませんでした';
      if (timedOut) {
        reason = `利用者の確認が${Math.round(this.confirmTimeoutMs / 60000)}分以内に済まなかったため、開始しませんでした`;
      } else if (source.token.isCancellationRequested) {
        reason = '確認の間に会話が閉じられたため、開始しませんでした';
      }
      return { ok: false, reason };
    } finally {
      clearTimeout(timer);
      source.dispose();
    }
  }

  /**
   * 起動元のターンが終わり、送信待ちが無くなったら開始する。`graceMs`が正なら、その後に猶予を
   * 置き、取り消されなければ、もう一度待機を確かめて開始する（猶予の間に利用者が送信しうるため）。
   */
  private schedule(entry: TPanel, request: PreparedWebGptDiscussion, graceMs: number): void {
    let done = false;
    let stopWaiting: () => void = () => undefined;
    const finish = (): void => {
      done = true;
      this.inFlight.delete(entry);
    };
    const afterIdle = (onIdle: () => void): void => {
      const wait = whenIdle(
        {
          isOpen: () => this.host.isOpen(entry),
          isIdle: () => this.host.isIdle(entry),
          onStateChanged: (listener) => this.host.onStateChanged(entry, listener),
        },
        { onClosed: finish, onIdle },
      );
      stopWaiting = () => wait.cancel();
    };
    const start = (): void => {
      finish();
      // 受付から開始まで間が空くため、外部へ送る前提（信頼済みワークスペース）を確かめ直す
      if (!vscode.workspace.isTrusted) {
        reportDiscussionError(new Error('WebGPTとの議論には信頼済みワークスペースが必要です'));
        return;
      }
      this.host.start(entry, request).catch(reportDiscussionError);
    };
    const abandon = (): void => {
      stopWaiting();
      finish();
    };
    const cancelByUser = (): void => {
      if (done) return;
      abandon();
      void vscode.window.showInformationMessage('WebGPTとの議論の開始を取り消しました');
    };
    const startAfterGrace = (): void => {
      const countdown = showCountdown(this.host.title(entry), request, graceMs);
      stopWaiting = countdown.stop;
      countdown.result
        .then((outcome) => {
          if (done) return;
          if (outcome === 'cancelled') cancelByUser();
          else afterIdle(start);
        })
        .catch((error: unknown) => {
          // 猶予を見せられなかったときは、取り消す機会が無いまま送らない
          abandon();
          reportDiscussionError(error);
        });
    };
    afterIdle(graceMs > 0 ? startAfterGrace : start);
    this.inFlight.set(entry, abandon);
    const timing =
      graceMs > 0 ? `応答の終了から${Math.round(graceMs / 1000)}秒後に` : '応答の終了後に';
    void vscode.window
      .showInformationMessage(
        `WebGPTとの議論を受け付けました（${toNotificationText(this.host.title(entry))}）。${timing}開始します。`,
        '取り消す',
      )
      .then((choice) => {
        if (choice === '取り消す') cancelByUser();
      });
  }
}

/** `chatPanelToolRequestHost`が読む、両ビューの会話に共通の項目。 */
interface ToolRequestPanel extends IdlePanel {
  title: string;
  inputLock: boolean;
}

/**
 * Codex・Claude Codeの会話（`ChatPanel` / `ClaudePanel`）向けの`WebGptToolRequestHost`を組む。
 * `isListed`は会話がまだビューの一覧にあるか、`preparing`は三点メニューから準備中の会話。
 */
export function chatPanelToolRequestHost<TPanel extends ToolRequestPanel>(deps: {
  isListed: (entry: TPanel) => boolean;
  preparing: ReadonlySet<TPanel>;
  inputLockedMessage: string;
  start: (entry: TPanel, request: PreparedWebGptDiscussion) => Promise<void>;
}): WebGptToolRequestHost<TPanel> {
  return {
    title: (entry) => entry.title,
    isOpen: (entry) => panelIdlePort(entry, deps.isListed).isOpen(),
    isIdle: (entry) => panelIdlePort(entry, deps.isListed).isIdle(),
    unavailableReason: (entry) => {
      if (entry.inputLock) return deps.inputLockedMessage;
      if (deps.preparing.has(entry)) {
        return '利用者が三点メニューからWebGPTとの議論を準備中です';
      }
      return undefined;
    },
    onStateChanged: (entry, listener) =>
      panelIdlePort(entry, deps.isListed).onStateChanged(listener),
    start: deps.start,
  };
}

/**
 * エージェントからの依頼の全文をモーダルで見せ、続けるか尋ねる。入力欄（1行）では長い議題の
 * 後半が見えず、プロンプトインジェクションで紛れ込んだ内容を見落とすため。
 */
async function askToProceed(requester: string, args: WebGptDiscussionToolArgs): Promise<boolean> {
  const topic =
    args.topic === undefined || args.topic.trim() === ''
      ? '（指定なし: 現在の会話から論点を選ぶ）'
      : args.topic;
  const urls =
    args.urls === undefined || args.urls.length === 0 ? '（新規会話）' : args.urls.join('\n');
  const maxSends = args.maxSends === undefined ? '（既定）' : `${args.maxSends}回`;
  const proceed = 'Chromeへ接続して入力欄で確認する';
  const choice = await vscode.window.showWarningMessage(
    `エージェント（${requester}）がWebGPT（ChatGPT）との議論の開始を求めています`,
    {
      modal: true,
      detail:
        '議論ではこの議題と議論中の回答・批評をChatGPTへ送ります。続けると入力欄で内容を確認・修正できます。\n\n' +
        `議題:\n${topic}\n\n会話URL:\n${urls}\n\n送信上限: ${maxSends}`,
    },
    proceed,
  );
  return choice === proceed;
}

/** 通知の1行にする。リンクの書式は無効にし、改行は空白にする。 */
function toNotificationText(text: string): string {
  return text.replace(/\s+/gu, ' ').replaceAll('](', '] (').trim();
}

function summarizeTopic(topic: string): string {
  const line = toNotificationText(topic);
  const chars = [...line];
  return chars.length > COUNTDOWN_TOPIC_LENGTH
    ? `${chars.slice(0, COUNTDOWN_TOPIC_LENGTH).join('')}…`
    : line;
}

/** 開始までの残り秒数と送る内容を、取り消せる通知で見せる。`stop`は結果を出さずに閉じる。 */
function showCountdown(
  requester: string,
  request: PreparedWebGptDiscussion,
  graceMs: number,
): { result: Promise<'elapsed' | 'cancelled' | 'stopped'>; stop: () => void } {
  let settle: (outcome: 'elapsed' | 'cancelled' | 'stopped') => void = () => undefined;
  const result = new Promise<'elapsed' | 'cancelled' | 'stopped'>((resolve) => {
    settle = resolve;
  });
  const target = request.urls.length === 0 ? '新規会話' : request.urls.join('、');
  const summary = `送信先: ${target}／最大${request.maxSends}回／議題: ${summarizeTopic(request.topic)}`;
  const shown = vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `WebGPTとの議論を始めます（${toNotificationText(requester)}）`,
      cancellable: true,
    },
    async (progress, token) => {
      const endAt = Date.now() + graceMs;
      const report = (): void => {
        const seconds = Math.max(0, Math.ceil((endAt - Date.now()) / 1000));
        progress.report({ message: `あと${seconds}秒。${summary}` });
      };
      report();
      const ticker = setInterval(report, 1000);
      const timer = setTimeout(() => settle('elapsed'), graceMs);
      const subscription = token.onCancellationRequested(() => settle('cancelled'));
      try {
        return await result;
      } finally {
        clearInterval(ticker);
        clearTimeout(timer);
        subscription.dispose();
      }
    },
  );
  return { result: Promise.resolve(shown), stop: () => settle('stopped') };
}

/** `promise`と打ち切りを競わせ、打ち切られたら`false`を返す。 */
function raceCancellation(
  promise: Promise<boolean>,
  token: vscode.CancellationToken,
): Promise<boolean> {
  if (token.isCancellationRequested) return Promise.resolve(false);
  return new Promise((resolve) => {
    const listener = token.onCancellationRequested(() => {
      listener.dispose();
      resolve(false);
    });
    promise.then(
      (value) => {
        listener.dispose();
        resolve(value);
      },
      () => {
        listener.dispose();
        resolve(false);
      },
    );
  });
}

function reject(reason: string): WebGptDiscussionToolResult {
  return { accepted: false, reason };
}
