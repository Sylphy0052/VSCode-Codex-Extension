import type { ContextUsage } from '../appserver/chatState';
import {
  applyDecision,
  configureCompaction,
  initialPanelCompaction,
  markFailed,
  observeTurn,
  withThreshold,
  type PanelCompaction,
} from '../view/compactThreshold';
import type { SessionCompactionDetail } from '../view/sessionHub';
import { record, str, type Fields } from './acp';
import { agyContextUsage } from './autoModel';

/** 圧縮を頼むコマンド。agyは`available_commands_update`で先頭の`/`を付けずに知らせる。 */
export const COMPACT_PROMPT = '/compact';
const COMPACT_COMMAND = 'compact';

/** 画面に出す失敗の理由の長さ。agyの文には推論先の応答がそのまま入ることがある。 */
const MAX_FAILURE_LENGTH = 300;

/** しきい値を指定できない理由。`commands`は最後に届いたコマンドの一覧で、届く前は`undefined`。 */
export function findCompactProblem(commands: readonly string[] | undefined): string | undefined {
  if (commands === undefined)
    return 'CLIから使えるコマンドの一覧が届いていないため、しきい値を指定できません。';
  return commands.includes(COMPACT_COMMAND)
    ? undefined
    : 'このCLIは圧縮のコマンド（/compact）に対応していないため、しきい値を指定できません。';
}

/**
 * Antigravityの会話1つ分の、自動圧縮のしきい値（Issue #2720）。判定と抑止はClaude Code・Codexと
 * 同じ`compactThreshold.ts`を使い、圧縮は`/compact`を送って頼む。
 *
 * agy 1.6.3で確かめた届き方: 圧縮できたターンは本文が無く、応答に`usage`が付く。このとき届く
 * `usage_update`は要約を作った要求の量なので下がらず、下がるのは次の応答から。圧縮できなかった
 * ターンも`end_turn`で終わるが、`usage`が付かず、理由が本文で届く。
 */
export class AgyCompaction {
  private state: PanelCompaction = initialPanelCompaction();
  private usage: ContextUsage | undefined;
  /** 要求した圧縮のターンに届いた本文。要求していない間は`undefined`。 */
  private output: string | undefined;

  /** 要求した圧縮の応答を待っているか。 */
  get running(): boolean {
    return this.output !== undefined;
  }

  get thresholdPercent(): number | undefined {
    return this.state.thresholdPercent;
  }

  setThreshold(thresholdPercent: number | undefined): void {
    this.state = withThreshold(this.state, thresholdPercent);
  }

  /** 履歴の再生でない通知を受けるたびに呼ぶ。 */
  noteUpdate(update: Fields): void {
    this.usage = agyContextUsage(update) ?? this.usage;
    if (this.output !== undefined && update.sessionUpdate === 'agent_message_chunk')
      this.output += str(record(update.content).text);
  }

  view(): SessionCompactionDetail {
    const { thresholdPercent, lastFailure } = this.state;
    // 表示のための判定なので要求はさせない
    const { usedPercent, nativePercent, effective } = this.decide(true, false);
    return { thresholdPercent, usedPercent, nativePercent, effective, lastFailure };
  }

  /**
   * ターンが終わるたびに呼ぶ。圧縮を頼むなら理由を返し、応答待ちに入る。`busy`は、続けて送る指示が
   * あるなど、今は頼めないとき。
   */
  request(options: { busy: boolean; handoffStarted: boolean }): string | undefined {
    this.state = observeTurn(this.state, this.state.completedTurns + 1);
    const decision = this.decide(options.busy, options.handoffStarted);
    this.state = applyDecision(this.state, decision);
    if (!decision.triggered) return undefined;
    this.output = '';
    return decision.reason;
  }

  /** 圧縮のターンの応答を読む。圧縮できなかったときは理由を返す。 */
  settle(result: Fields): string | undefined {
    if (result.stopReason !== 'end_turn') return this.fail('圧縮が途中で止まりました');
    if (result.usage === undefined || result.usage === null)
      return this.fail(this.output?.trim() || 'CLIから理由が届きませんでした');
    this.output = undefined;
    return undefined;
  }

  /** 圧縮できなかったことを残す。使用率が下がるまでは頼み直さない。 */
  fail(reason: string): string {
    const text =
      reason.length > MAX_FAILURE_LENGTH ? `${reason.slice(0, MAX_FAILURE_LENGTH)}…` : reason;
    this.output = undefined;
    const until = this.state.pendingUntilTurn ?? this.state.completedTurns + 1;
    this.state = markFailed(this.state, text, until);
    return text;
  }

  private decide(busy: boolean, handoffStarted: boolean): ReturnType<typeof configureCompaction> {
    return configureCompaction({
      thresholdPercent: this.state.thresholdPercent,
      usage: this.usage,
      turnId: this.state.completedTurns,
      latch: this.state.latch,
      busy,
      backgroundRunning: false,
      handoffStarted,
    });
  }
}
