/**
 * 会話を、新しい会話へ引き継ぐ。親と子が同時に動くことも、どちらも動かなくなることも無いように、
 * 親のCLIがいなくなったと確かめてから、「移したか、やめたか」を1回だけ決める（box.ts）。
 *
 * 状態     見出し     結果の記録       親への発言    子             途中で落ちたとき
 * なし     無い       -                送る          無い           -
 * 予約     reserved   無い             いつもどおり  無い           やめる
 * 停止中   stopping   無い             断る          無い           やめる
 * 移した   moved      moved            断る          作っている     続きを渡す
 * 渡した   moved      moved と .sent   断る          動かしてよい   何もしない
 * やめた   無い       dropped          送る          無い           何もしない
 */
import { randomUUID } from 'node:crypto';
import type { Item } from '../../shared/model';
import type { AgentProvider, BackgroundTask, FinishedTask } from '../agent';
import { voicesOf, type Voice } from '../lineage/chain';
import { OTHER_OWNER } from '../owner';
import type { ConversationRecord } from '../record';
import { redact } from '../redact';
import { bringsWords, type Carried } from '../queueRecord';
import type { ConversationStore } from '../store';
import type { Talk } from '../talk';
import type { Heir, Outcome } from './box';
import type { Judged } from './judge';
import { isAskedTooLong, makeOpening, type Inheritance } from './opening';
import { countUserActs } from './signs';
import { describeWatch, watchesIn, type Watch } from './watch';

/** 会話の側に頼むこと。 */
export interface HandoffHost {
  readonly store: ConversationStore;
  readonly record: ConversationRecord;
  readonly talk: Talk;
  readonly provider: AgentProvider | undefined;
  /** 動かしているのがこのウィンドウか。 */
  holdOwner(): boolean;
  /** 応答も、返事待ちも、すぐ始まる応答も残っていないか。待ち行列の指示は、引き継ぎ先へ移すので見ない。 */
  isAtBreak(): boolean;
  /** 裏で動いている作業の数。分からなければundefined。 */
  backgroundCount(): number | undefined;
  /** その中身。分からないCLIでは、残っていても空。 */
  background(): readonly BackgroundTask[];
  /** 応答の外で終わって、AIがまだ読んでいない作業。 */
  finished(): readonly FinishedTask[];
  /** 引き継ぎ先へ移す、送信待ちの指示。 */
  queue(): Carried | undefined;
  /** 引き継ぎ先が預かった指示を、この会話から消す。 */
  emptyQueue(): void;
  /** CLIを止めて、いなくなるのを待つ。残ったプロセスの番号を返す。呼んだその場で止め始める。 */
  stopCli(): Promise<readonly number[]>;
  /**
   * 引き継ぎ先の会話を作り、始めの文を渡す。何度呼んでも、2つは作らず、2度は渡さない。
   * isLate: 落ちたか止めた後に渡すか。利用者が続けるまで送らない。別のウィンドウが作っている途中ならfalse。
   */
  passOn(heir: Heir, isLate: boolean): boolean;
  /** 引き継ぎ先を、利用者に見せる。isAuto: 利用者が頼まずに、自動で始めた物か。 */
  show(heirId: string, isAuto: boolean): void;
}

const NOTHING = 'まだやり取りが無いので、引き継ぐ物が無い';
const STOPPING = '引き継ぎのために、前の作業を止めている。終わったら、新しい会話へ送る';
const NO_WINDOWS =
  'Windowsでは、まだ引き継げない。前の作業を動かしていたCLIが、全部止まったことを確かめられないため';
const MOVED = 'この会話は、新しい会話へ引き継いだ。続きは、新しい会話へ送る';
const NO_PLAN_FILE = '（計画の本文が残っていない。上は要約だけ）';
const REOPENED = '引き継ぎの途中で会話が閉じたので、引き継がなかった。この会話をそのまま使える';
const UNSURE =
  '裏の作業が残っているかを確かめられないので、引き継がない。会話を閉じて開き直すと、裏の作業を止めて引き継げる';
const stillAlive = (pids: readonly number[]): string =>
  '前の作業を動かしていたCLIが、止まったと確かめられない。同じ作業が2つ動かないよう、引き継がなかった。' +
  `残ったCLI（プロセスの番号 ${pids.join('、')}）を終わらせてから、この会話を続ける`;

/** 自動で始めた理由。judged: 続きがあると答えたAIの判断。送信待ちの発言が理由なら、AIには聞いていない。 */
export interface AutoStart {
  judged?: Judged;
}

export class Handoff {
  /** 止めて渡している途中か。 */
  private isMoving = false;
  /** 止めている間に、やめるよう頼まれた理由。 */
  private canceled: string | undefined;
  /** 利用者が続けるまで送らせないか。落ちた後か、止めた後。渡し終えるまで変えない。 */
  private isLate = false;
  private isDisposed = false;
  /** 渡せなかった理由。同じ理由を、照合のたびに出さないため。 */
  private failure: string | undefined;
  /** 自動で始めたなら、その理由。 */
  private auto: AutoStart | undefined;
  /** 親と一緒に止める、外のジョブの見張り。引き継ぎ先が見張り直す。 */
  private watches: readonly Watch[] = [];
  /** 親のAIが結果を読まないまま終わった作業。CLIを止めると読めなくなるので、先に控える。 */
  private finished: readonly FinishedTask[] = [];

  constructor(private readonly host: HandoffHost) {}

  /** 親へ発言を送れない理由。 */
  get refusal(): string | undefined {
    const step = this.current?.step;
    if (step === 'moved') return MOVED;
    return step === 'stopping' ? STOPPING : undefined;
  }
  /** 予約したか、渡している途中か。 */
  get isPending(): boolean {
    return this.current !== undefined && !this.isOver;
  }
  get isReserved(): boolean {
    return this.current?.step === 'reserved';
  }
  /** もう始められる予約があるか。次の指示は、この会話では送らずに引き継ぎ先へ移す。 */
  get isStarting(): boolean {
    return this.isReserved && this.host.isAtBreak() && this.movable !== undefined;
  }
  /** 引き継ぎ先へ渡し終えたか。 */
  get isOver(): boolean {
    const { current } = this;
    return current?.step === 'moved' && this.box.mark(this.parentId, current.id) === 'sent';
  }

  /** 利用者が何も言わないまま、自動の引き継ぎが続いた回数。 */
  get autoRuns(): number {
    return countUserActs(this.host.talk.all) > 0 ? 0 : (this.received?.autoRuns ?? 0);
  }
  /** 利用者の最後の答えの前にAIが尋ねた文が、切らないと渡せない長さか。 */
  get isAskedTooLong(): boolean {
    return isAskedTooLong({ voices: this.voices, before: this.received });
  }

  /**
   * 作業の区切りで引き継ぐよう予約する。もう区切りなら、すぐ始める。できなければ理由を返す。
   * auto: 自動で始めるときの理由。区切りの時だけ渡す。
   */
  reserve(auto?: AutoStart): string | undefined {
    const { record, talk, provider } = this.host;
    if (this.refusal !== undefined) return this.refusal;
    if (!this.host.holdOwner()) return OTHER_OWNER;
    if (this.isReserved) return undefined;
    if (provider?.canHandOff !== true) return NO_WINDOWS;
    if (!talk.all.some(({ kind }) => kind === 'user')) return NOTHING;
    if (this.host.backgroundCount() === undefined) return UNSURE;
    this.auto = auto;
    record.update({ handoff: { id: randomUUID(), step: 'reserved' } });
    this.advance();
    return undefined;
  }

  /** 予約をやめる。前の作業を止めている間なら、止め終えてからやめる。reason: 利用者に知らせる理由。 */
  cancel(reason: string): string | undefined {
    if (this.isReserved && !this.host.holdOwner()) return OTHER_OWNER;
    const { current } = this;
    // 移すと決めた後は、取り消せない。まだ渡していなければ、利用者が続けるまで送らない
    if (current?.step === 'moved') this.isLate = true;
    if (current?.step === 'reserved') this.drop(current.id, reason);
    else if (this.isMoving) {
      this.canceled = reason;
      return undefined;
    }
    return this.refusal;
  }

  /** 進められるなら進める。応答の終わりと、定期的に呼ぶ。動かしているウィンドウだけが呼ぶ。 */
  advance(): void {
    const { current } = this;
    if (current === undefined || this.isMoving || this.isOver) return;
    if (current.step === 'moved') this.follow(current.id);
    else if (current.step === 'stopping') this.drop(current.id, REOPENED);
    else if (this.host.isAtBreak()) {
      if (this.host.backgroundCount() === undefined) this.drop(current.id, UNSURE);
      else if (this.movable !== undefined) void this.move(current.id, this.movable);
    }
  }
  /** 裏の作業から見て引き継いでよいなら、引き継ぎ先が見張り直す物。待つ必要があればundefined。 */
  private get movable(): readonly Watch[] | undefined {
    const count = this.host.backgroundCount();
    return count === undefined ? undefined : watchesIn(count, this.host.background());
  }

  /** 会話を開き直した。まだ移していなければやめ、移していれば続きを渡す。 */
  recover(): void {
    const { current } = this;
    if (current === undefined || this.isOver) return;
    this.isLate = true;
    if (current.step === 'moved') this.follow(current.id);
    else this.drop(current.id, REOPENED);
  }

  /** 会話を手放した。止め終えるのを待っていても、もう何も決めない。 */
  dispose(): void {
    this.isDisposed = true;
  }

  private get current() {
    return this.host.record.info.handoff;
  }
  private get parentId(): string {
    return this.host.record.info.id;
  }
  private get box(): ConversationStore['handoffs'] {
    return this.host.store.handoffs;
  }

  private async move(id: string, watches: readonly Watch[]): Promise<void> {
    const { host } = this;
    this.watches = watches;
    this.finished = host.finished();
    this.isMoving = true;
    this.isLate = false;
    this.canceled = undefined;
    try {
      const watching = watches.map(describeWatch).join('、');
      // 途中で落ちても、見張りが止まったことを知らせられるように残す
      const kept = watching === '' ? {} : { watching };
      host.record.update({ handoff: { id, step: 'stopping', ...kept } });
      const left = await host.stopCli();
      // 待つ間に、閉じたか、ほかのウィンドウが引き取った。引き取った側が決める
      if (this.isDisposed || !host.holdOwner()) return;
      if (left.length > 0) this.drop(id, stillAlive(left));
      else if (this.canceled !== undefined) this.drop(id, this.canceled);
      else this.settle(id, { kind: 'moved', at: now(), heir: this.makeHeir(id) });
    } catch (error) {
      this.dropOnError(id, error);
    } finally {
      this.isMoving = false;
    }
  }

  /** 引き継ぎ先を作れない。移したと決まっていなければ、親へ戻す。 */
  private dropOnError(id: string, error: unknown): void {
    const reason = `引き継げなかった: ${reasonOf(error)}。この会話をそのまま使える`;
    try {
      this.drop(id, reason);
    } catch (again) {
      // 記録へ書けない。書けるようになるまで、照合のたびにやり直す（advance）
      this.report(`引き継ぎの記録へ書けない: ${reasonOf(again)}`);
    }
  }

  private drop(id: string, why: string): void {
    // CLIと一緒に見張りも止めた。見張り直さないと、ジョブの終わりに誰も気付かない
    const watching = this.current?.watching;
    const reason =
      watching === undefined
        ? why
        : `${why}。外のジョブの見張りにも止めるよう伝えたので、要るならAIに見張り直させる（${watching}）`;
    this.settle(id, { kind: 'dropped', at: now(), reason });
  }

  /** 結果を決める。先に決まっていれば、そちらに従う。 */
  private settle(id: string, wanted: Outcome): void {
    const { record, talk } = this.host;
    const outcome = this.box.decide(this.parentId, id, wanted);
    // 予約の間に終わった作業は、終わったと知らせていない
    if (record.info.ended === undefined) record.markEnd('done');
    if (outcome.kind === 'dropped') {
      record.update({ handoff: undefined });
      talk.notice('info', outcome.reason);
      return;
    }
    record.update({ handoff: { id, step: 'moved', heir: outcome.heir.id } });
    this.follow(id);
  }

  /** 移すと決めた物を渡す。できなければ、次の照合でやり直す。 */
  private follow(id: string): void {
    try {
      const outcome = this.box.read(this.parentId, id);
      if (outcome?.kind !== 'moved') throw new Error('移した記録が見つからない');
      if (!this.host.passOn(outcome.heir, this.isLate)) return;
      // 渡した印より先に消す。間で落ちても、次に渡し直す時に、作ってある引き継ぎ先を見つけて消す
      this.host.emptyQueue();
      this.box.markSent(this.parentId, id);
      this.failure = undefined;
      // 続きは引き継ぎ先にある。この会話を、返事や作業を待つ物に数えない
      this.host.record.update({ closed: true });
      this.show(outcome.heir);
    } catch (error) {
      this.report(`新しい会話へ渡せない: ${reasonOf(error)}。渡せるまで、やり直す`);
    }
  }
  /** 開けなくても、続きはもう動いている。渡し直さない。 */
  private show({ id, autoRuns }: Heir): void {
    try {
      this.host.show(id, autoRuns !== undefined);
    } catch (error) {
      this.report(`新しい会話のタブを開けない: ${reasonOf(error)}。「いま」から開く`);
    }
  }

  private report(reason: string): void {
    if (this.failure === reason) return;
    this.failure = reason;
    this.host.talk.notice('error', reason);
  }

  private makeHeir(handoff: string): Heir {
    const { record, talk } = this.host;
    const { id: conversationId, cli, cwd, title, mode, workMode, choice } = record.info;
    const { auto, autoRuns } = this;
    const queue = this.host.queue();
    const opening = makeOpening(this.inheritance(talk.all, queue));
    return {
      ...{ id: randomUUID(), openingId: randomUUID(), ...opening },
      ...{ title, cli, cwd, mode, origin: { conversationId, handoff } },
      ...(workMode === undefined ? {} : { workMode }),
      ...(choice === undefined ? {} : { choice }),
      ...(auto === undefined ? {} : { autoRuns: autoRuns + 1 }),
      ...(queue === undefined ? {} : { queue }),
    };
  }

  /** この会話が、前の会話から受け取った物。引き継いだ会話でなければundefined。 */
  private get received(): Heir | undefined {
    const { origin } = this.host.record.info;
    if (origin === undefined) return undefined;
    const outcome = this.box.read(origin.conversationId, origin.handoff);
    if (outcome?.kind === 'moved') return outcome.heir;
    throw new Error('この会話が引き継いだ時の記録が見つからない');
  }

  private get voices(): Voice[] {
    const { store, talk } = this.host;
    return talk.all.flatMap((item) => voicesOf(store, this.parentId, item));
  }
  private inheritance(items: Item[], queue: Carried | undefined): Inheritance {
    const { store, record } = this.host;
    const { id, title, ended } = record.info;
    const plan = items.findLast((item) => item.kind === 'plan');
    const saved = plan === undefined ? undefined : store.readPlan(id, plan.version);
    const paths = items.flatMap((item) => (item.kind === 'tool' ? (item.paths ?? []) : []));
    return {
      title,
      before: this.received,
      judged: this.auto?.judged,
      watches: this.watches,
      leavesFinished: this.host.provider?.leavesFinished === true,
      finished: this.finished.map(({ name, isFailed, output }) => ({
        ...{ name: redact(name), isFailed, output: redact(output) },
      })),
      hasNext: queue !== undefined && bringsWords(queue),
      voices: this.voices,
      ...(plan === undefined
        ? {}
        : { plan: { ...plan, markdown: saved?.markdown ?? `${plan.summary}\n${NO_PLAN_FILE}` } }),
      // 後で変えた物を、後ろに並べる
      files: [...new Set(paths.reverse())].reverse(),
      isCut: ended !== undefined && ended.how !== 'done',
    };
  }
}

const now = (): string => new Date().toISOString();
const reasonOf = (error: unknown): string =>
  redact(error instanceof Error ? error.message : String(error));
