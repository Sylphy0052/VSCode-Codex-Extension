/**
 * 長くなった会話の引き継ぎを、自動で始める。始めてよいかは、次の順に決める。
 *
 * 1. きっかけ: 応答が終わった時の量が基準に達したか、応答が引き継ぎ文で終わった
 * 2. 拡張機能が止める: 返事待ち、問いかけで終わった応答、10回続いた自動の引き継ぎ、待つ必要のある裏の作業
 *    （外のジョブの見張りは、引き継ぎ先が見張り直すので待たない。watch.ts）
 * 3. 会話のAIに聞く: 頼まれた作業の残りがあるか（judge.ts）
 * 4. 始める直前に、2をもう一度確かめる。待つ間に何かが変わっていれば、答えを捨てる
 *
 * 迷う場合は始めない。始まらなくても、手のコマンドで引き継げる。
 *
 * 利用者の次の指示が待ち行列にあれば、3と4は要らない。その指示を送る前に始め、引き継ぎ先で送る（passNext）。
 */
import { toLabel } from '../label';
import type { AgentProvider, BackgroundTask } from '../agent';
import type { ConversationRecord } from '../record';
import type { ConversationStore } from '../store';
import type { Talk } from '../talk';
import type { Handoff } from './handoff';
import { JUDGE_MS, JUDGE_QUESTION, readJudgement, type Judged, type Judgement } from './judge';
import { countUserActs, endsWithHandoff, isAsking } from './signs';
import { watchesIn, withoutWatches } from './watch';

/** 自動の要約が始まる量の、この割合に達したら始める。要約より先に、区切りで引き継ぐため。 */
const START_RATE = 0.85;
/** 自動の要約を切った会話で、1度に読める量のこの割合に達したら始める。 */
const START_RATE_ALONE = 0.8;
/** 自動の要約を切った会話で、もう続けられなくなると知らせる割合。 */
const FULL_RATE = 0.95;
/** 利用者が何も言わないまま続けてよい、自動の引き継ぎの回数。進まない引き継ぎを止めるための歯止め。 */
export const MAX_RUNS = 10;
/** 裏の作業を待っていることを知らせるまでの時間。 */
export const TELL_WAIT_MS = 5 * 60_000;
const MAX_NAME = 60;

const BY_HAND = '続きを引き継ぐときは、コマンド「新しい会話へ引き継ぐ」を使う';
/** きっかけごとの、知らせの始まり。 */
const CAUSES = { length: '会話が長くなった', words: 'AIが引き継ぎ文を出した' };
type Cause = keyof typeof CAUSES;

export interface AutoHost {
  readonly store: ConversationStore;
  readonly record: ConversationRecord;
  readonly talk: Talk;
  readonly provider: AgentProvider | undefined;
  readonly handoff: Handoff;
  readonly turn: { readonly isActive: boolean; readonly number: number };
  /** この会話のCLI。 */
  readonly runner: {
    readonly backgroundCount: number | undefined;
    readonly background: readonly BackgroundTask[];
    /** 会話の流れに残さずに聞く。 */
    ask(question: string): Promise<string>;
  };
  /** 利用者が、自動の引き継ぎをオンにしているか。 */
  isOn(): boolean;
  /** 動かしているのがこのウィンドウか。 */
  holdOwner(): boolean;
  /** 応答も、返事待ちも、すぐ始まる応答も残っていないか。待ち行列の指示は、引き継ぎ先へ移すので見ない。 */
  isAtBreak(): boolean;
  /** 利用者が書いて、まだCLIへ送っていない指示の数。ほかのウィンドウから届いた物も数える。 */
  queuedByUser(): number;
  /** 待ち行列から続けて送る次の1件が、利用者の発言か。 */
  hasNextOfUser(): boolean;
  /** 利用者の指示が、待ち行列に止めてあるか。 */
  hasHeldOfUser(): boolean;
  /** 引き継ぎ先の動き方を決める、今の設定。判定を待つ間に変わったかを見る。 */
  settings(): unknown;
}

/** 裏の作業だけが理由で待っている間のこと。 */
interface Wait {
  since: number;
  /** 同じ作業を待ち始めた時刻。応答が挟まると、sinceより前になる。 */
  from: number;
  tasks: readonly BackgroundTask[];
  isTold: boolean;
}

export class AutoHandoff {
  /** 引き継ぎたい応答の番号。その応答の後に何も始まっていない間だけ有効。 */
  private due: number | undefined;
  private cause: Cause = 'length';
  /** 途中で止まらずに終わった、最後の応答の番号。 */
  private finished: number | undefined;
  /** もう調べた応答の番号。1つの応答で、2度は始めない。 */
  private checked: number | undefined;
  /** 途中で量が届いた応答の番号。終わりより前に知らせるCLIでだけ使う。 */
  private measured: number | undefined;
  /** 量を読んだ後に、CLIが会話を要約したか。次に量が届くまで、前の量では決めない。 */
  private isCompacted = false;
  /** 答えを待っている質問。別の質問か、応答か、停止で置き換わる。 */
  private judging: object | undefined;
  private wait: Wait | undefined;
  /** 次の応答が始まって終えた、前の待ち。同じ作業が残っていれば、待った長さをつなぐ。 */
  private lastWait: Wait | undefined;
  /** まだ判断していない引き継ぎ文が出た時の、利用者の発言の数。増えるまでは、ほかの応答が挟まってもきっかけになる。 */
  private documentAt: number | undefined;
  /** 裏の作業を待った記録を残せなかった理由。次の見回りで知らせる。 */
  private unwritten: string | undefined;
  /** もう知らせた理由。 */
  private readonly told = new Set<string>();

  constructor(private readonly host: AutoHost) {}

  /** 途中で止まらずに終わった応答の、問いかけと引き継ぎ文を覚える。待ち行列の次の指示を送る前に呼ぶ。 */
  readWords(): void {
    const { talk, record } = this.host;
    const acts = countUserActs(talk.all);
    // 引き継がない設定でも、会話の記録に残す。後でオンにしても、開き直しても、答えを待たずに始めないため。
    // まだ送っていない指示は、問いを見る前に書いた物なので、送っても答えたとは数えない
    if (isAsking(talk.lastText)) record.update({ askedAt: acts + this.host.queuedByUser() });
    if (endsWithHandoff(talk.lastText)) this.documentAt = acts;
  }

  /**
   * 長くなった会話なら、利用者の次の指示をここでは送らずに、引き継ぎ先へ渡す。
   * 途中で止まらずに応答が終わった後、待ち行列の次の指示を送る前に呼ぶ。
   */
  passNext(): void {
    const { turn, talk } = this.host;
    if (turn.isActive || !this.canStart || !this.host.hasNextOfUser()) return;
    const isDocument = this.documentAt === countUserActs(talk.all);
    // 終わりの後に量を知らせるCLIでは、この応答の後の量はまだ届いていない。前の応答の後の量で決める
    if (!isDocument && !this.isLong) return;
    // 始められなければ、この会話で続けて送る。最後の指示が終わると、また調べる
    if (this.isUnanswered || !this.isFree || !this.host.isAtBreak()) return;
    this.cause = isDocument ? 'words' : 'length';
    try {
      if (this.whyNot() !== undefined) return;
    } catch (error) {
      this.giveUpOn(error);
      return;
    }
    this.endWait('turn');
    this.documentAt = undefined;
    this.begin();
  }

  /** 応答が、途中で止まらずに終わった。 */
  onEnd(): void {
    const { turn, talk } = this.host;
    if (turn.isActive) return;
    this.finished = turn.number;
    // 裏の作業の結果や別の会話の文を読む応答が挟まっても、引き継ぎ文のきっかけを失わない
    if (this.documentAt === countUserActs(talk.all)) this.arm('words');
    else if (this.measured === turn.number && this.isLong) this.arm('length');
  }

  /** 使っている量が届いた。終わりより後に知らせるCLIもあるので、前の応答の量では決めない。 */
  onContext(): void {
    this.isCompacted = false;
    const { used, compactAt, max } = this.host.record.info.context ?? {};
    if (used === undefined || !this.canStart) return;
    if (compactAt === undefined && max !== undefined) this.warnFull(used >= max * FULL_RATE);
    const { turn, provider } = this.host;
    if (turn.isActive && provider?.hasUsageBeforeEnd === true) this.measured = turn.number;
    if (this.isLong && !turn.isActive && this.finished === turn.number) this.arm('length');
  }
  /** CLIが会話を要約して縮めた。 */
  onCompact(): void {
    this.isCompacted = true;
  }

  /** 作業を止めたか、失敗したか、この会話を手放した。次の応答が終わるまで、始めない。 */
  clear(): void {
    this.endWait('stopped');
    this.lastWait = undefined;
    this.due = undefined;
    this.finished = undefined;
    this.documentAt = undefined;
    this.judging = undefined;
  }

  /** 始められるなら始める。定期的に呼ぶ。 */
  check(): void {
    const { turn, runner } = this.host;
    this.tellUnwritten();
    if (this.due === undefined) return;
    if (turn.isActive || turn.number !== this.due || !this.canStart) {
      this.endWait(this.canStart ? 'turn' : 'stopped');
      this.due = undefined;
      this.judging = undefined;
      return;
    }
    const count = runner.backgroundCount;
    if (count === undefined) {
      if (!this.host.isAtBreak()) return;
      this.giveUp('unsure', '裏の作業や、時刻を決めた予約が残っているかを確かめられない');
      return;
    }
    if (!this.isFree) {
      if (this.host.isAtBreak()) this.waitFor(withoutWatches(runner.background));
      return;
    }
    this.endWait('gone');
    if (!this.host.isAtBreak() || this.judging !== undefined) return;
    this.judge().catch((error: unknown) => {
      this.judging = undefined;
      this.giveUpOn(error);
    });
  }

  /** 最後に読んだ量が、引き継ぎを始める量に達しているか。 */
  private get isLong(): boolean {
    const { used, compactAt, max } = this.host.record.info.context ?? {};
    if (used === undefined || this.isCompacted) return false;
    const from =
      compactAt === undefined ? (max ?? Infinity) * START_RATE_ALONE : compactAt * START_RATE;
    return used >= from;
  }
  /** AIが尋ねてから、利用者がまだ何も言っていないか。 */
  private get isUnanswered(): boolean {
    const { askedAt } = this.host.record.info;
    return askedAt !== undefined && countUserActs(this.host.talk.all) <= askedAt;
  }
  /** 終わりを待つ必要のある、裏の作業が無いか。 */
  private get isFree(): boolean {
    const { backgroundCount, background } = this.host.runner;
    return backgroundCount !== undefined && watchesIn(backgroundCount, background) !== undefined;
  }
  /** 設定・CLI・ウィンドウから見て、この会話を自動で引き継いでよいか。 */
  private get canStart(): boolean {
    const { provider, record } = this.host;
    return (
      this.host.isOn() &&
      provider?.canHandOff === true &&
      record.info.handoff === undefined &&
      this.host.holdOwner()
    );
  }

  /** きっかけがあった。応答の中身で決まることは、ここで1回だけ調べる。 */
  private arm(cause: Cause): void {
    const { turn } = this.host;
    if (!this.canStart || this.checked === turn.number) return;
    this.checked = turn.number;
    // AIの問いは見えているので、知らせない。利用者が答えた応答が終わると、また調べる
    if (this.isUnanswered) return;
    // 前の応答の後に待っていた分は、見回りより先に次の応答が終わっても、分けて残す
    this.endWait('turn');
    this.due = turn.number;
    this.cause = cause;
    try {
      const reason = this.whyNot();
      if (reason !== undefined) this.giveUp(...reason);
    } catch (error) {
      this.giveUpOn(error);
    }
    this.check();
  }
  /** 応答の中身と前の引き継ぎから決まる、始めない理由と、その印。 */
  private whyNot(): [key: string, reason: string] | undefined {
    const { handoff } = this.host;
    if (handoff.autoRuns >= MAX_RUNS) {
      return ['runs', `利用者の発言が無いまま、自動の引き継ぎが${MAX_RUNS}回続いた`];
    }
    // 「やめて」「先にこれを」のような頼みでも、引き継ぎ先のAIは知らないまま、残りの作業を進める
    if (this.host.hasHeldOfUser()) return ['held', '止めてある指示が、待ち行列に残っている'];
    return handoff.isAskedTooLong ? ['long', 'AIが尋ねた文が長く、切らずには渡せない'] : undefined;
  }

  private async judge(): Promise<void> {
    const mine = {};
    this.judging = mine;
    const stamp = this.stamp();
    let found: Judgement | string;
    try {
      found = readJudgement(await within(this.host.runner.ask(JUDGE_QUESTION), JUDGE_MS));
    } catch (error) {
      found = reasonOf(error);
    }
    if (this.judging !== mine) return;
    this.judging = undefined;
    // 待つ間に何かが変わった。応答が始まっていなければ、次の見回りで聞き直す
    if (this.stamp() !== stamp || !this.canStart || !this.host.isAtBreak()) return;
    if (!this.isFree) return;
    this.decide(found);
  }

  private decide(found: Judgement | string): void {
    this.documentAt = undefined;
    if (typeof found === 'string') {
      this.giveUp('failed', `残りの作業を確かめられない（${toLabel(found, MAX_NAME)}）`);
    } else if (found.state === 'continue') {
      this.begin({ request: found.request, next: found.next });
    } else if (found.state === 'waiting') this.due = undefined;
    else if (found.state === 'done') {
      this.giveUp('done', '頼まれた作業は終わったと、AIが答えた');
    } else this.giveUp('undecided', '頼まれた作業が残っているかを決められないと、AIが答えた');
  }
  /** judged: 続きがあると答えたAIの判断。待ち行列の指示を渡すために始めるなら、聞いていない。 */
  private begin(judged?: Judged): void {
    this.due = undefined;
    const refusal = this.host.handoff.reserve(judged === undefined ? {} : { judged });
    const what =
      judged === undefined
        ? '待ち行列の指示を新しい会話へ移して、そこで続ける'
        : `残りを新しい会話へ引き継ぐ。次の作業は「${judged.next}」。根拠にした利用者の言葉は「${judged.request}」。どちらもAIの判断`;
    const text =
      refusal === undefined
        ? `${CAUSES[this.cause]}ので、${what}`
        : `${this.notStarted}。${refusal}`;
    this.host.talk.notice('info', text);
  }

  /** この応答の後には始めない。理由を1回だけ知らせる。 */
  private giveUp(key: string, reason: string): void {
    this.endWait('stopped');
    this.due = undefined;
    this.tell(key, `${this.notStarted}。${reason}。${BY_HAND}`);
  }
  private get notStarted(): string {
    return `${CAUSES[this.cause]}が、自動では引き継がなかった`;
  }
  private giveUpOn(error: unknown): void {
    this.giveUp('failed', `確かめる途中で失敗した（${toLabel(reasonOf(error), MAX_NAME)}）`);
  }
  private tell(key: string, text: string): void {
    if (this.told.has(key)) return;
    this.told.add(key);
    this.host.talk.notice('info', text);
  }
  /** 要約で減った後にまた増えたら、もう一度知らせる。 */
  private warnFull(isFull: boolean): void {
    if (!isFull) this.told.delete('full');
    else {
      const rate = `${FULL_RATE * 100}%`;
      this.tell(
        'full',
        `会話が、1度に読める量の${rate}を超えた。まもなく続けられなくなる。${BY_HAND}`,
      );
    }
  }

  private waitFor(tasks: readonly BackgroundTask[]): void {
    this.wait ??= { since: Date.now(), from: this.startOf(tasks), tasks, isTold: false };
    const { wait } = this;
    wait.tasks = tasks;
    if (wait.isTold || Date.now() - wait.from < TELL_WAIT_MS) return;
    wait.isTold = true;
    const names = tasks.map(({ name }) => `「${toLabel(name, MAX_NAME)}」`).join('、');
    const key = `wait:${tasks.map(({ id }) => id).join()}`;
    this.tell(
      key,
      `${CAUSES[this.cause]}ので引き継ぎたいが、裏の作業が終わるのを待っている: ${names}。要らなければ、AIに止めさせるか、会話を閉じて開き直す`,
    );
  }
  /** この作業を、いつから待っているか。 */
  private startOf(tasks: readonly BackgroundTask[]): number {
    const before = this.lastWait;
    const isSame = tasks.some(({ id }) => before?.tasks.some((each) => each.id === id) === true);
    return before !== undefined && isSame ? before.from : Date.now();
  }
  /** 待った長さと終わり方を残す。待たずに引き継げる作業を増やすかを決める材料にする。 */
  private endWait(how: 'gone' | 'turn' | 'stopped'): void {
    const { wait } = this;
    if (wait === undefined) return;
    this.wait = undefined;
    this.lastWait = wait;
    const { store, record, runner } = this.host;
    // ほかのウィンドウが引き取った会話の記録には書かない
    if (!this.host.holdOwner()) return;
    const left = new Set(runner.background.map(({ id }) => id));
    // 作業の終わりを読む応答が、次の見回りより先に始まることがある
    const isGone = how === 'turn' && !wait.tasks.some(({ id }) => left.has(id));
    try {
      store.handoffs.addWait(record.info.id, {
        at: new Date(wait.since).toISOString(),
        ms: Date.now() - wait.since,
        how: isGone ? 'gone' : how,
        tasks: wait.tasks.map(({ kind, name }) => ({ kind, name: toLabel(name, MAX_NAME) })),
      });
    } catch (error) {
      // 作業を止める途中にも通る。数えるための記録が書けないだけで、止める処理をやめない
      this.unwritten = reasonOf(error);
    }
  }
  private tellUnwritten(): void {
    const { unwritten } = this;
    if (unwritten === undefined) return;
    this.unwritten = undefined;
    const reason = toLabel(unwritten, MAX_NAME);
    this.tell('unwritten', `裏の作業を待った時間を、記録に残せなかった（${reason}）`);
  }

  /** 判定を待つ間に変わると、答えを捨てる物。 */
  private stamp(): string {
    const { record, turn, runner, talk } = this.host;
    const { mode, workMode, choice, queued } = record.info;
    return JSON.stringify([
      ...[turn.number, turn.isActive, countUserActs(talk.all), queued],
      ...[mode, workMode, choice, this.host.settings()],
      runner.background.map(({ id }) => id),
    ]);
  }
}

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

async function within<T>(asked: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('時間内に答えが返らなかった')), ms);
    timer.unref();
  });
  try {
    return await Promise.race([asked, late]);
  } finally {
    clearTimeout(timer);
  }
}
