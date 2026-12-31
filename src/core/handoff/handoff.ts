/**
 * 会話を、新しい会話へ引き継ぐ。親と子が同時に動くことも、どちらも動かなくなることも無いように、
 * 親のCLIがいなくなったと確かめてから、「移したか、やめたか」を1回だけ決める（box.ts）。
 *
 * 状態     見出し     結果の記録       親への発言    子             途中で落ちたとき
 * なし     無い       -                送る          無い           -
 * 予約     reserved   無い             待ち行列へ    無い           やめる
 * 停止中   stopping   無い             断る          無い           やめる
 * 移した   moved      moved            断る          作っている     続きを渡す
 * 渡した   moved      moved と .sent   断る          動かしてよい   何もしない
 * やめた   無い       dropped          送る          無い           何もしない
 */
import { randomUUID } from 'node:crypto';
import { CLI_NAMES, type Item } from '../../shared/model';
import type { AgentProvider } from '../agent';
import { voicesOf } from '../lineage/chain';
import { OTHER_OWNER } from '../owner';
import type { ConversationRecord } from '../record';
import { redact } from '../redact';
import type { ConversationStore } from '../store';
import type { Talk } from '../talk';
import type { Heir, Outcome } from './box';
import { makeOpening, type Inheritance } from './opening';

/** 会話の側に頼むこと。 */
export interface HandoffHost {
  readonly store: ConversationStore;
  readonly record: ConversationRecord;
  readonly talk: Talk;
  readonly provider: AgentProvider | undefined;
  /** 動かしているのがこのウィンドウか。 */
  holdOwner(): boolean;
  /** 応答も、返事待ちも、待ち行列も、裏の作業も残っていないか。 */
  isAtBreak(): boolean;
  /** CLIを止めて、いなくなったかを確かめる。呼んだその場で止め始める。 */
  stopCli(): Promise<boolean>;
  /**
   * 引き継ぎ先の会話を作り、始めの文を渡す。何度呼んでも、2つは作らず、2度は渡さない。
   * isLate: 落ちた後のやり直しか。別のウィンドウが渡していればfalse。
   */
  passOn(heir: Heir, isLate: boolean): boolean;
  /** 引き継ぎ先を、利用者に見せる。 */
  show(heirId: string): void;
}

const NOTHING = 'まだやり取りが無いので、引き継ぐ物が無い';
const STOPPING = '引き継ぎのために、前の作業を止めている。終わったら、新しい会話へ送る';
const MOVED = 'この会話は、新しい会話へ引き継いだ。続きは、新しい会話へ送る';
const REOPENED = '引き継ぎの途中で会話が閉じたので、引き継がなかった。この会話をそのまま使える';
const STILL_ALIVE =
  '前の作業を動かしていたCLIが、止まったと確かめられない。同じ作業が2つ動かないよう、引き継がなかった';

export class Handoff {
  /** 止めて渡している途中か。 */
  private isMoving = false;
  /** 渡せなかった理由。同じ理由を、照合のたびに出さないため。 */
  private failure: string | undefined;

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
  /** 引き継ぎ先へ渡し終えたか。 */
  get isOver(): boolean {
    const { current } = this;
    return current?.step === 'moved' && this.box.mark(this.parentId, current.id) === 'sent';
  }

  /** 作業の区切りで引き継ぐよう予約する。もう区切りなら、すぐ始める。できなければ理由を返す。 */
  reserve(): string | undefined {
    const { record, talk, provider } = this.host;
    if (this.refusal !== undefined) return this.refusal;
    if (!this.host.holdOwner()) return OTHER_OWNER;
    if (this.isReserved) return undefined;
    if (provider?.canHandOff !== true) {
      return `${CLI_NAMES[record.info.cli]}の会話は、まだ引き継げない`;
    }
    if (!talk.all.some(({ kind }) => kind === 'user')) return NOTHING;
    record.update({ handoff: { id: randomUUID(), step: 'reserved' } });
    this.advance();
    return undefined;
  }

  /** 予約をやめる。reason: 利用者に知らせる理由。 */
  cancel(reason: string): string | undefined {
    if (this.isReserved && !this.host.holdOwner()) return OTHER_OWNER;
    const { current } = this;
    if (current?.step === 'reserved') this.drop(current.id, reason);
    return this.refusal;
  }

  /** 進められるなら進める。応答の終わりと、定期的に呼ぶ。動かしているウィンドウだけが呼ぶ。 */
  advance(): void {
    const { current } = this;
    if (current === undefined || this.isMoving || this.isOver) return;
    if (current.step === 'moved') this.follow(current.id, false);
    else if (current.step === 'stopping') this.drop(current.id, REOPENED);
    else if (this.host.isAtBreak()) void this.move(current.id);
  }

  /** 会話を開き直した。まだ移していなければやめ、移していれば続きを渡す。 */
  recover(): void {
    const { current } = this;
    if (current === undefined || this.isOver) return;
    if (current.step === 'moved') this.follow(current.id, true);
    else this.drop(current.id, REOPENED, true);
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

  private async move(id: string): Promise<void> {
    const { host } = this;
    this.isMoving = true;
    try {
      host.record.update({ handoff: { id, step: 'stopping' } });
      const isGone = await host.stopCli();
      // 待つ間に、閉じたか、ほかのウィンドウが引き取った。引き取った側が決める
      if (!host.holdOwner()) return;
      if (isGone) this.settle(id, { kind: 'moved', at: now(), heir: this.makeHeir(id) }, false);
      else this.drop(id, STILL_ALIVE);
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

  private drop(id: string, reason: string, isLate = false): void {
    this.settle(id, { kind: 'dropped', at: now(), reason }, isLate);
  }

  /** 結果を決める。先に決まっていれば、そちらに従う。 */
  private settle(id: string, wanted: Outcome, isLate: boolean): void {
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
    this.follow(id, isLate);
  }

  /** 移すと決めた物を渡す。できなければ、次の照合でやり直す。 */
  private follow(id: string, isLate: boolean): void {
    try {
      const outcome = this.box.read(this.parentId, id);
      if (outcome?.kind !== 'moved') throw new Error('移した記録が見つからない');
      if (!this.host.passOn(outcome.heir, isLate)) return;
      this.box.markSent(this.parentId, id);
      this.failure = undefined;
      // 続きは引き継ぎ先にある。この会話を、返事や作業を待つ物に数えない
      this.host.record.update({ closed: true });
      this.show(outcome.heir.id);
    } catch (error) {
      this.report(`新しい会話へ渡せない: ${reasonOf(error)}。渡せるまで、やり直す`);
    }
  }
  /** 開けなくても、続きはもう動いている。渡し直さない。 */
  private show(heirId: string): void {
    try {
      this.host.show(heirId);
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
    const { text, purpose, said } = makeOpening(this.inheritance(talk.all));
    return {
      ...{ id: randomUUID(), openingId: randomUUID(), text, purpose, said },
      ...{ title, cli, cwd, mode, origin: { conversationId, handoff } },
      ...(workMode === undefined ? {} : { workMode }),
      ...(choice === undefined ? {} : { choice }),
    };
  }

  private inheritance(items: Item[]): Inheritance {
    const { store, record } = this.host;
    const { id, title, origin, ended } = record.info;
    const received =
      origin === undefined ? undefined : store.handoffs.read(origin.conversationId, origin.handoff);
    if (origin !== undefined && received?.kind !== 'moved') {
      throw new Error('この会話が引き継いだ時の記録が見つからない');
    }
    const plan = items.findLast((item) => item.kind === 'plan');
    const saved = plan === undefined ? undefined : store.readPlan(id, plan.version);
    const paths = items.flatMap((item) => (item.kind === 'tool' ? (item.paths ?? []) : []));
    return {
      title,
      before: received?.kind === 'moved' ? received.heir : undefined,
      voices: items.flatMap((item) => voicesOf(store, id, item)),
      ...(plan === undefined || saved === undefined
        ? {}
        : { plan: { ...saved, state: plan.state } }),
      // 後で変えた物を、後ろに並べる
      files: [...new Set(paths.reverse())].reverse(),
      isCut: ended !== undefined && ended.how !== 'done',
    };
  }
}

const now = (): string => new Date().toISOString();
const reasonOf = (error: unknown): string =>
  redact(error instanceof Error ? error.message : String(error));
