import * as vscode from 'vscode';
import { buildContextUsage, type ContextUsage } from '../appserver/chatState';
import type { AutoModelStore } from '../autoModelStore';
import type { Logger } from '../log';
import { tokenCount, type TurnTokens } from '../provider/turnUsage';
import { AutoModelRunner, type AutoModelState, type UndoSwitch } from '../view/autoModelRunner';
import { parseTokenPrices } from '../view/tokenHistory';
import { localDay } from '../view/workUnits';
import { record, type Fields } from './acp';

/**
 * `session/prompt`の応答の`usage`を1ターン分の量に読む（Issue #2426）。agy 1.6.1で、同じ会話へ
 * 3回送ると`totalTokens`が13,092・13,215・13,338と1ターン分ずつ届き、`totalTokens`は
 * `inputTokens`（キャッシュ読み取りを除く）・`cachedReadTokens`・`outputTokens`（思考を含む）の和だった。
 */
export function agyTurnTokens(usage: unknown): TurnTokens | undefined {
  const u = record(usage);
  const totalTokens = tokenCount(u.totalTokens);
  if (totalTokens === undefined) return undefined;
  return {
    inputTokens: tokenCount(u.inputTokens),
    cachedInputTokens: tokenCount(u.cachedReadTokens),
    cacheWriteInputTokens: tokenCount(u.cachedWriteTokens),
    outputTokens: tokenCount(u.outputTokens),
    totalTokens,
  };
}

/** `usage_update`の通知から、今の文脈量とモデルの上限を読む。読めなければ`undefined`。 */
export function agyContextUsage(update: Fields): ContextUsage | undefined {
  if (update.sessionUpdate !== 'usage_update') return undefined;
  const used = tokenCount(update.used);
  const size = tokenCount(update.size);
  if (used === undefined) return undefined;
  const usage = buildContextUsage(used, size === 0 ? undefined : size);
  return usage === undefined ? undefined : { ...usage, modelWindow: usage.contextWindow };
}

/** Antigravityの会話1つ分の、自動選択に渡す操作。 */
export interface AgyAutoModelPort {
  /** 会話のID。まだ決まっていなければ空文字。 */
  sessionId(): string;
  currentModel(): string;
  /** 応答中か。 */
  busy(): boolean;
  /** モデルを切り替える。拒否されたら例外を投げる。 */
  switchModel(model: string): Promise<UndoSwitch>;
  /** 会話タブに案内を出す。 */
  note(text: string): void;
  isVisible(): boolean;
  reveal(): void;
  log: Logger;
}

/**
 * Antigravityの会話のモデルの自動選択（Issue #2426）。Claude Code・Codexと同じ`AutoModelRunner`へ、
 * この会話の状態を渡す。指示文の分類はしない（Reflexが無効なときと同じに選ぶ）。Reflexが動かせる
 * CLIはClaude CodeとCodexだけで、指示文をAntigravityの外へ送らないため。利用枠も使わない。
 * `agy usage --json`の枠とモデルの対応は説明文にしか書かれておらず、推測になるため。
 * CLIは実際に動いたモデルを知らせないので、切り替えた後のターンでの照合もしない。
 */
export class AgyAutoModel {
  readonly runner: AutoModelRunner;
  private context: ContextUsage | undefined;
  private turnTokens: TurnTokens | undefined;
  private turnCompletionSeq = 0;

  constructor(
    private readonly port: AgyAutoModelPort,
    store: AutoModelStore,
  ) {
    this.runner = new AutoModelRunner(
      {
        provider: 'antigravity',
        sessionId: () => port.sessionId() || undefined,
        currentModel: () => port.currentModel(),
        state: () => this.state(),
        isModelFixed: () => false,
        switchModel: (model) => port.switchModel(model),
        note: (text) => port.note(text),
        stopped: (text) => {
          port.note(text);
          // 閉じたタブの`visible`は例外になる。止めたことは案内と履歴に残っている
          void this.warnStopped(text).catch((e: unknown) =>
            port.log.warn(
              `自動選択の通知を出せません: ${e instanceof Error ? e.message : String(e)}`,
            ),
          );
        },
        warn: (message) => port.log.warn(message),
        usedPercent: () => undefined,
        prices: () =>
          parseTokenPrices(
            vscode.workspace.getConfiguration('agent').get<unknown>('missionControl.tokenPrices'),
          ),
        today: () => localDay(Date.now()),
        classifier: () => 'unsupported',
      },
      store,
    );
  }

  /** 会話の通知を受けるたびに呼ぶ。`usage_update`なら文脈量を控える。 */
  noteUpdate(update: Fields): void {
    const context = agyContextUsage(update);
    if (context !== undefined) this.context = context;
  }

  /** ターンが終わったときに呼ぶ。`usage`は`session/prompt`の応答の値（失敗なら`undefined`）。 */
  noteTurnEnd(usage: unknown): void {
    this.turnTokens = agyTurnTokens(usage) ?? this.turnTokens;
    this.turnCompletionSeq++;
    this.runner.observe(this.state());
  }

  private state(): AutoModelState {
    return {
      busy: this.port.busy(),
      context: this.context,
      turnTokens: this.turnTokens,
      observedModel: undefined,
      turnCompletionSeq: this.turnCompletionSeq,
    };
  }

  /** 一覧から送ったときは、会話タブの案内が目に入らないことがある。タブが出ていなければ通知する。 */
  private async warnStopped(text: string): Promise<void> {
    if (this.port.isVisible()) return;
    const open = '会話タブを開く';
    if ((await vscode.window.showWarningMessage(text, open)) === open) this.port.reveal();
  }
}
