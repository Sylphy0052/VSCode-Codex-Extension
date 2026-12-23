import type { ChatState, ObservedModel } from '../appserver/chatState';
import type { AutoModelProvider, AutoModelSession, AutoModelStore } from '../autoModelStore';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import type { ReflexCliDeps } from '../reflex/reflexCli';
import {
  chooseModel,
  classifyNextRequest,
  priceCurrencyOf,
  type AutoModelDecision,
  type AutoModelSettings,
  type AutoModelUnclassified,
} from './autoModel';
import { formatAmount } from './formatAmount';
import { findModelMismatch } from './handoffModelVerify';
import type { TokenPrice } from './tokenHistory';

/** 添付1件を見込むトークン数（画像1枚の目安を多めに取る）。 */
const ASSUMED_ATTACHMENT_TOKENS = 2_000;

/** 切り替えを取り消す。切り替えた後に、利用者がモデルを変えていれば何もしない。 */
export type UndoSwitch = () => Promise<void>;

/** 自動選択が読む会話の状態。Antigravityは`ChatState`を持たないので、この項目だけを作る。 */
export type AutoModelState = Pick<
  ChatState,
  'busy' | 'context' | 'turnTokens' | 'observedModel' | 'turnCompletionSeq'
>;

/** 会話1つ分の、CLIごとに違う操作。 */
export interface AutoModelHost {
  provider: AutoModelProvider;
  /** 会話のID。まだ決まっていなければ`undefined`。 */
  sessionId(): string | undefined;
  /** 今のモデル。CLIの既定に任せているときは空文字。 */
  currentModel(): string;
  state(): AutoModelState;
  /** モデルを変えられない会話（ローカルの推論先）か。 */
  isModelFixed(): boolean;
  /** モデルを切り替える。拒否されたら、元のモデルのまま例外を投げる。 */
  switchModel(model: string): Promise<UndoSwitch>;
  note(text: string): void;
  /** 送信を止めたことを知らせる。指示を送った画面に会話が出ていないこともある。 */
  stopped(text: string): void;
  warn(message: string): void;
  /** 利用枠の使用率（0〜100）。取れないか古ければ`undefined`。 */
  usedPercent(): number | undefined;
  prices(): readonly TokenPrice[];
  /** 今日（`YYYY-MM-DD`）。 */
  today(): string;
  /** 作業の分類に使う口。使えなければその理由。 */
  classifier(
    signal: AbortSignal,
  ): Omit<ReflexCliDeps, 'timeoutMs'> | Exclude<AutoModelUnclassified, 'failed'>;
}

/** 送る直前の結果。`send`なら送ってよい。`stop`なら送らずに入力欄へ戻す。 */
export type AutoModelPreparation =
  | {
      kind: 'send';
      /** 送れたときに呼ぶ。`queued`は、待ち行列へ入って後から送られること。 */
      onSent(route: 'sent' | 'queued'): Promise<void>;
      /** 送れなかったときに呼ぶ。 */
      onFailed(): Promise<void>;
    }
  | { kind: 'stop' };

const SEND_AS_IS: AutoModelPreparation = {
  kind: 'send',
  onSent: () => Promise.resolve(),
  onFailed: () => Promise.resolve(),
};

/** 送ったターンで、実際に使われたモデルを確かめるための控え。 */
interface ModelWatch {
  model: string;
  /** 送る前の観測値。これと同じ間は、このターンの知らせではない。 */
  seen: ObservedModel | undefined;
  turnCompletionSeq: number;
}

/** 履歴と案内に載せる失敗の理由の長さの上限。 */
const ERROR_TEXT_MAX = 300;

const errorText = (error: unknown): string =>
  sanitizeInlineText(error instanceof Error ? error.message : String(error), ERROR_TEXT_MAX);

/** 会話1つ分の自動選択（Issue #2426）。手動送信の直前に、選ぶ・切り替える・止めるを行う。 */
export class AutoModelRunner {
  private watch: ModelWatch | undefined;
  /** 次の送信を1回だけ止める理由。 */
  private blockedReason: string | undefined;
  /** 解除を保存できなかったとき、保存先に残った設定で選び直さないための印。 */
  private isForcedOff = false;

  constructor(
    private readonly host: AutoModelHost,
    private readonly store: AutoModelStore,
  ) {}

  /** 次の送信の前に`prepare`を通す必要があるか。 */
  get isActive(): boolean {
    return this.blockedReason !== undefined || this.settings() !== undefined;
  }

  session(): AutoModelSession | undefined {
    const id = this.host.sessionId();
    return id === undefined ? undefined : this.store.get(this.host.provider, id);
  }

  /** 設定欄に出す内容。この会話で使えなければ`undefined`。 */
  view(): AutoModelSession | undefined {
    return this.host.isModelFixed() ? undefined : (this.session() ?? { history: [] });
  }

  /** 有効にする。できなければ理由を返す。 */
  async enable(light: string, heavy: string, amount: number): Promise<string | undefined> {
    const id = this.host.sessionId();
    if (this.host.isModelFixed()) {
      return 'ローカルの推論先の会話では、モデルを自動で選べません';
    }
    if (id === undefined) {
      return '会話が始まっていません。最初の指示を送ってから有効にしてください';
    }
    const currency = priceCurrencyOf(light, heavy, this.host.prices(), this.host.today());
    if (!currency.ok) {
      return `${currency.reason}。設定「agent.missionControl.tokenPrices」に単価を登録してください`;
    }
    await this.store.enable(this.host.provider, id, {
      light,
      heavy,
      budget: { amount, currency: currency.currency },
    });
    this.blockedReason = undefined;
    this.isForcedOff = false;
    return undefined;
  }

  /** 自動選択以外の経路でモデルが変わる直前に呼ぶ。手で選んだモデルを保つため解除する。 */
  async changedByHand(model: string): Promise<void> {
    this.blockedReason = undefined;
    await this.disable(`モデルが「${model === '' ? '既定' : model}」に変更されたため`);
  }

  /**
   * 解除する。有効でなければ何もしない。保存できなければ理由を返す。前に保存できなかった解除は、
   * もう一度呼ぶと保存し直す。
   */
  async disable(reason: string): Promise<string | undefined> {
    const id = this.host.sessionId();
    this.watch = undefined;
    if (id === undefined || this.session()?.settings === undefined) {
      return undefined;
    }
    this.isForcedOff = true;
    try {
      await this.store.disable(this.host.provider, id, reason);
    } catch (error) {
      const failure = `モデルの自動選択の解除を保存できませんでした: ${errorText(error)}`;
      this.host.warn(failure);
      this.host.note(
        'モデルの自動選択の解除を保存できませんでした。Mission Controlの設定で解除してください',
      );
      return failure;
    }
    this.host.note(`モデルの自動選択を解除しました（${reason}）`);
    return undefined;
  }

  async prepare(
    text: string,
    attachmentCount: number,
    signal: AbortSignal,
  ): Promise<AutoModelPreparation> {
    if (this.blockedReason !== undefined) {
      const reason = this.blockedReason;
      this.blockedReason = undefined;
      this.host.stopped(
        `送信を止め、指示を会話タブの入力欄へ戻しました。${reason}。内容を確かめてから送り直してください`,
      );
      return { kind: 'stop' };
    }
    if (/^\s*\/model(\s|$)/.test(text)) {
      await this.disable('/modelが入力されたため');
      return SEND_AS_IS;
    }
    if (!this.canChoose()) {
      return SEND_AS_IS;
    }
    const deps = this.host.classifier(signal);
    const assessment =
      typeof deps === 'string' ? deps : ((await classifyNextRequest(deps, text)) ?? 'failed');
    if (signal.aborted) {
      return { kind: 'stop' };
    }
    // 分類を待つ間に、利用者が解除したか、別の経路の送信で応答が始まったかもしれない
    const settings = this.settings();
    if (settings === undefined || !this.canChoose()) {
      return SEND_AS_IS;
    }
    const state = this.host.state();
    const decision = chooseModel({
      settings,
      current: this.host.currentModel(),
      assessment,
      contextTokens: state.context?.usedTokens,
      currentWindow: state.context?.modelWindow ?? state.context?.contextWindow,
      lastTurn: state.turnTokens,
      textLength: text.length + attachmentCount * ASSUMED_ATTACHMENT_TOKENS,
      usedPercent: this.host.usedPercent(),
      prices: this.host.prices(),
      day: this.host.today(),
    });
    return decision.kind === 'stop' ? this.stop(decision.reason) : this.apply(decision, signal);
  }

  /** 会話の状態が変わるたびに呼ぶ。選んだモデルと違うモデルで動いていたら、次の送信を止める。 */
  observe(state: AutoModelState): void {
    const watch = this.watch;
    if (watch === undefined) {
      return;
    }
    const observed = state.observedModel;
    // `systemInit`と`threadStart`は始めるときの値で、応答したモデルではない
    if (
      observed !== undefined &&
      observed !== watch.seen &&
      (observed.source === 'messageStart' || observed.source === 'rerouted')
    ) {
      watch.seen = observed;
      if (findModelMismatch({ model: watch.model, effort: '' }, observed) !== undefined) {
        const reason = `選んだ「${watch.model}」ではなく「${observed.model ?? '不明なモデル'}」で動いたため`;
        this.blockedReason = `モデルの自動選択を解除しています（${reason}）`;
        void this.disable(reason);
        return;
      }
    }
    if (state.turnCompletionSeq !== watch.turnCompletionSeq) {
      this.watch = undefined;
    }
  }

  private settings(): AutoModelSettings | undefined {
    return this.isForcedOff || this.host.isModelFixed() ? undefined : this.session()?.settings;
  }

  /** 選び直してよいか。応答中に変えると、動いているターンのモデルが変わる。 */
  private canChoose(): boolean {
    return this.settings() !== undefined && !this.host.state().busy;
  }

  private async apply(
    decision: Extract<AutoModelDecision, { kind: 'use' }>,
    signal: AbortSignal,
  ): Promise<AutoModelPreparation> {
    const { model, reason, estimatedCost } = decision;
    let undo: UndoSwitch = () => Promise.resolve();
    if (model !== this.host.currentModel()) {
      try {
        undo = await this.host.switchModel(model);
      } catch (error) {
        return this.stop(`「${model}」へ切り替えられませんでした: ${errorText(error)}`);
      }
      if (signal.aborted) {
        await undo();
        return { kind: 'stop' };
      }
      // 応答を待つ間に利用者がモデルを変えたら、そのモデルで送る
      if (this.settings() === undefined) {
        return SEND_AS_IS;
      }
      // 応答を待つ間に別の経路の送信が始まった。そのターンは選んでいないので、元のモデルへ戻す
      if (this.host.state().busy) {
        await undo();
        return SEND_AS_IS;
      }
    }
    const state = this.host.state();
    const watch: ModelWatch = {
      model,
      seen: state.observedModel,
      turnCompletionSeq: state.turnCompletionSeq,
    };
    this.watch = watch;
    this.host.note(
      `モデルの自動選択: ${model}（${reason}。見込み${formatAmount(estimatedCost.amount, estimatedCost.currency)}）`,
    );
    const cancel = async (): Promise<void> => {
      if (this.watch === watch) {
        this.watch = undefined;
      }
      // 送信の成否はもう決まっている。戻せなくても、その結果を変えない
      try {
        await undo();
      } catch (error) {
        const failure = `元のモデルへ戻せませんでした: ${errorText(error)}`;
        this.host.warn(failure);
        this.host.note(`モデルの自動選択: ${failure}`);
      }
    };
    return {
      kind: 'send',
      onSent: async (route) => {
        // 別の経路のターンが先に始まっていた。動いているのは選んだ依頼ではない。
        // CLIの休止を待つ間も待ち行列へ入るが、そのときは応答中でなく、選んだモデルで起動する
        if (route === 'queued' && this.host.state().busy) {
          await cancel();
          return;
        }
        this.record({ kind: 'use', model, reason, estimatedCost });
      },
      onFailed: cancel,
    };
  }

  private stop(reason: string): AutoModelPreparation {
    this.record({ kind: 'stop', reason });
    this.host.stopped(
      `モデルの自動選択: 送信を止め、指示を会話タブの入力欄へ戻しました。${reason}`,
    );
    return { kind: 'stop' };
  }

  private record(record: Parameters<AutoModelStore['record']>[2]): void {
    const id = this.host.sessionId();
    if (id === undefined) {
      return;
    }
    this.store.record(this.host.provider, id, record).catch((error: unknown) => {
      this.host.warn(`モデルの自動選択の履歴を保存できませんでした: ${errorText(error)}`);
    });
  }
}
