import type { ChatState } from '../appserver/chatState';
import { effortsFor, type ModelInfo } from '../codex/modelCatalog';
import type { HeadlessProvider } from '../loop/headlessCli';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import type { ReflexJudgeDeps } from '../reflex/reflexJudge';
import type { SessionModelSettings } from '../sessionModelSettings';
import { attachmentTokens, fitsContext } from './autoModel';
import type { AutoModelPreparation, UndoSwitch } from './autoModelRunner';
import { selectProfile, type CostPreset } from './handoffRouter';
import { modelMatches } from './handoffModelVerify';
import {
  decideTaskProfile,
  describeReading,
  isCliCommand,
  judgeTaskProfile,
  type TaskProfileVerdict,
} from './taskProfile';

/** 会話1つ分の、CLIごとに違う操作。 */
export interface TaskProfileHost {
  provider: HeadlessProvider;
  /** 設定がONで、この会話が対象か。 */
  applies(): boolean;
  /** 手でmodelかeffortを変えてから、まだ1回も送っていないか。 */
  isPickedByHand(): boolean;
  state(): Pick<ChatState, 'busy' | 'context' | 'items' | 'observedModel'>;
  /** 会話の設定値。CLIの既定に任せている項目は空文字。 */
  current(): SessionModelSettings;
  models(): readonly ModelInfo[];
  /** モデル一覧からeffortを取れないときの候補。 */
  fallbackEfforts: readonly string[] | undefined;
  preset(): CostPreset;
  judgeDeps(signal: AbortSignal): ReflexJudgeDeps;
  /** modelとeffortをまとめて変える。断られたら、元の設定のまま例外を投げる。 */
  switchProfile(next: SessionModelSettings): Promise<UndoSwitch>;
  note(text: string): void;
  log(text: string): void;
  warn(text: string): void;
}

const SEND_AS_IS: AutoModelPreparation = {
  kind: 'send',
  onSent: () => Promise.resolve(),
  onFailed: () => Promise.resolve(),
};

const ERROR_TEXT_MAX = 300;
const errorText = (error: unknown): string =>
  sanitizeInlineText(error instanceof Error ? error.message : String(error), ERROR_TEXT_MAX);

const label = (settings: SessionModelSettings): string =>
  `${settings.model === '' ? '既定' : settings.model}/${settings.effort === '' ? '既定' : settings.effort}`;

/** 会話1つ分の「作業でモデル切替」（Issue #2844）。手動送信の直前に、判定と切り替えを行う。 */
export class TaskProfileRunner {
  /** 直前に自動で切り替えた内容。手で直されたかをログに残すために使う。 */
  private lastSwitch: string | undefined;
  /** CLIへ直接打ったコマンドで変わり、設定値と実際の値が合わないことがあるか。 */
  private isCurrentUnknown = false;

  constructor(private readonly host: TaskProfileHost) {}

  /** 送る前に`prepare`を通す必要があるか。応答中の送信は、今の設定のまま送る。 */
  wants(text: string): boolean {
    return (
      this.host.applies() &&
      !this.host.isPickedByHand() &&
      !this.host.state().busy &&
      !isCliCommand(text)
    );
  }

  /** 手でmodelかeffortを変えたときに呼ぶ。 */
  changedByHand(next: SessionModelSettings): void {
    this.isCurrentUnknown = false;
    this.logHandFix(label(next));
  }

  /** `/model`か`/effort`をCLIへ直接送ったときに呼ぶ。 */
  changedByCommand(): void {
    this.isCurrentUnknown = true;
    this.logHandFix('コマンドで変更');
  }

  private logHandFix(to: string): void {
    if (this.lastSwitch !== undefined) {
      this.host.log(`作業でモデル切替: ${this.lastSwitch} 手で直された=はい（${to}）`);
      this.lastSwitch = undefined;
    }
  }

  async prepare(
    text: string,
    attachmentCount: number,
    signal: AbortSignal,
  ): Promise<AutoModelPreparation> {
    const { host } = this;
    // 前の送信を待つ間に、応答が始まったか、手で変えられたかもしれない
    if (!this.wants(text)) {
      return SEND_AS_IS;
    }
    const { items } = host.state();
    const isStart = !items.some((item) => item.kind === 'userMessage');
    const lastAnswer = items
      .filter((item) => item.kind === 'agentMessage' && item.text.trim() !== '')
      .at(-1)?.text;
    const startedAt = Date.now();
    const reading = await judgeTaskProfile(host.judgeDeps(signal), { text, lastAnswer });
    if (signal.aborted) {
      return { kind: 'stop' };
    }
    if (!this.wants(text)) {
      return SEND_AS_IS;
    }
    const verdict: TaskProfileVerdict =
      reading === undefined ? { kind: 'unreadable' } : decideTaskProfile(reading, isStart);
    const judged = `${reading === undefined ? '確率=不明' : describeReading(reading)} 所要=${Date.now() - startedAt}ms`;
    if (verdict.kind === 'continue') {
      host.log(`作業でモデル切替: ${judged} 決定=続き`);
      return SEND_AS_IS;
    }
    if (verdict.kind === 'unreadable') {
      return this.keep(judged, '判定が時間切れか、答えを読めなかった');
    }
    this.lastSwitch = undefined;
    const target = this.target(verdict, text.length + attachmentTokens(attachmentCount));
    if (target === undefined) {
      return this.keep(judged, '使うモデルが一覧に無い');
    }
    const decided = `${judged} 決定=${label(target.next)} 元=${label(host.current())}`;
    if (!target.isChanged) {
      host.log(`作業でモデル切替: ${decided} 切り替え=なし`);
      return SEND_AS_IS;
    }
    return this.apply(target.next, [verdict.reason, ...target.notes].join('。'), decided, signal);
  }

  /** 決められなかったので、今の設定で送る。 */
  private keep(judged: string, why: string): AutoModelPreparation {
    this.host.log(`作業でモデル切替: ${judged} 決定=なし（${why}）`);
    this.host.note(`モデルの自動切り替え: ${why}ため、今のモデルとeffortで送ります`);
    return SEND_AS_IS;
  }

  private target(
    verdict: Extract<TaskProfileVerdict, { kind: 'boundary' }>,
    textTokens: number,
  ): { next: SessionModelSettings; isChanged: boolean; notes: string[] } | undefined {
    const { host } = this;
    const models = host.models();
    const chosen = selectProfile({
      provider: host.provider,
      level: verdict.level,
      effort: verdict.effort,
      preset: host.preset(),
      models,
      // 空文字を渡し、並びのモデルが一覧に1つも無いことを見分ける
      current: { model: '', effort: '' },
      ...(host.fallbackEfforts === undefined ? {} : { fallbackEfforts: host.fallbackEfforts }),
    });
    if (chosen.model === '') {
      return undefined;
    }
    const current = host.current();
    const { observedModel, context } = host.state();
    const actual = {
      model: current.model || (observedModel?.model ?? ''),
      effort: current.effort || (observedModel?.effort ?? ''),
    };
    const isKnown = !this.isCurrentUnknown && actual.model !== '';
    const isSameModel = isKnown && modelMatches(chosen.model, actual.model);
    const notes = [...chosen.notes];
    let next: SessionModelSettings = {
      // 同じモデルなら、手で選んだ書き方（完全なIDなど）を残す
      model: isSameModel ? current.model : chosen.model,
      effort: chosen.effort,
    };
    if (
      !isSameModel &&
      !fitsContext(chosen.model, {
        current: actual.model,
        currentWindow: context?.modelWindow ?? context?.contextWindow,
        contextTokens: context?.usedTokens,
        textLength: textTokens,
      })
    ) {
      notes.push(`今の文脈が「${chosen.model}」に収まらないため、モデルは変えない`);
      const allowed = effortsFor([...models], actual.model, host.fallbackEfforts);
      next = {
        model: current.model,
        effort: allowed.includes(chosen.effort) ? chosen.effort : current.effort,
      };
    }
    const effortBefore =
      actual.effort || (models.find((m) => m.slug === actual.model)?.defaultEffort ?? '');
    const isChanged =
      this.isCurrentUnknown || next.model !== current.model || next.effort !== effortBefore;
    return { next, isChanged, notes };
  }

  private async apply(
    next: SessionModelSettings,
    reason: string,
    decided: string,
    signal: AbortSignal,
  ): Promise<AutoModelPreparation> {
    const { host } = this;
    let undo: UndoSwitch;
    try {
      undo = await host.switchProfile(next);
    } catch (error) {
      return this.keep(decided, `切り替えに失敗した（${errorText(error)}）`);
    }
    const cancel = async (): Promise<void> => {
      this.lastSwitch = undefined;
      // 送信の成否はもう決まっている。戻せなくても、その結果を変えない
      try {
        await undo();
        host.log('作業でモデル切替: 送らなかったため元の設定へ戻した');
      } catch (error) {
        const failure = `元のモデルとeffortへ戻せませんでした: ${errorText(error)}`;
        host.warn(failure);
        host.note(`モデルの自動切り替え: ${failure}`);
      }
    };
    if (signal.aborted) {
      await cancel();
      return { kind: 'stop' };
    }
    // 切り替えを待つ間に手で変えられたら、その値で送る
    if (host.isPickedByHand()) {
      return SEND_AS_IS;
    }
    // 切り替えを待つ間に別の経路の送信が始まった。そのターンは判定していないので元へ戻す
    if (host.state().busy) {
      await cancel();
      return SEND_AS_IS;
    }
    this.isCurrentUnknown = false;
    this.lastSwitch = decided;
    host.log(`作業でモデル切替: ${decided} 切り替え=あり 手で直された=いいえ`);
    host.note(`変わり目と判定 → ${this.display(next)}（${reason}）`);
    return { kind: 'send', onSent: () => Promise.resolve(), onFailed: cancel };
  }

  private display(next: SessionModelSettings): string {
    const slug = next.model || (this.host.state().observedModel?.model ?? '既定');
    const name = this.host.models().find((m) => m.slug === slug)?.displayName ?? slug;
    return next.effort === '' ? name : `${name} / ${next.effort}`;
  }
}
