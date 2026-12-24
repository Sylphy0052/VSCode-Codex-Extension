/**
 * 担当CLIの交代を進める（Issue #2428）。
 *
 * 前任を止めてから後任を編集できない状態で開き、受領の応答が終わるのを待って担当を移す。
 * 途中で失敗したら、後任が止まったことを確かめてから前任へ戻す。確かめられない間は、
 * 二重に編集しないよう前任も止めたままにする。
 */

import { randomUUID } from 'node:crypto';

import { CLI_INSERTED_KINDS, type ChatItem, type ChatState } from '../appserver/chatState';
import type { SourceIdentity } from '../verification/sourceIdentity';
import { newHandoffId, stateHasHandoffAcceptance } from '../view/handoffAcceptance';
import type {
  TakeoverDraft,
  TakeoverProvider,
  TakeoverSummary,
  TakeoverView,
} from '../webview/missionControl/takeoverProtocol';
import { takeoverKey, type TakeoverOwners, type TakeoverRef } from './owners';
import { buildTakeoverPrompt, draftSummary, maskSummary, sameSummary } from './summary';

export const TAKEOVER_LABELS: Record<TakeoverProvider, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

/** 前任の会話。 */
export interface TakeoverSource {
  readonly cwd: string;
  items(): readonly ChatItem[];
  /** 今は交代できない理由。 */
  blocked(): string | undefined;
}

/** 編集できない状態で開いた後任の会話。 */
export interface TakeoverSuccessor {
  readonly ref: TakeoverRef;
  /** 本文を1回だけ送る。 */
  deliver(text: string): Promise<void>;
  /** 会話の状態。閉じられていれば`undefined`。 */
  state(): ChatState | undefined;
  /** 受領の後、編集できる状態へ移す準備をする。まだ編集はできない。 */
  prepare(): Promise<void>;
  /** 編集できる状態にする。 */
  activate(): void;
  /** 止める。止まったことを確かめられたら真。 */
  stop(): Promise<boolean>;
}

export interface TakeoverDeps {
  owners: TakeoverOwners;
  source(ref: TakeoverRef): TakeoverSource | undefined;
  /** 後任を開く。開けなければ`undefined`。`onRef`は送信を受け付ける前に同期で呼ぶ。 */
  open(
    provider: TakeoverProvider,
    cwd: string,
    onRef: (ref: TakeoverRef) => void,
  ): Promise<TakeoverSuccessor | undefined>;
  /** 会話がこのウィンドウで開いているか。 */
  isOpen(ref: TakeoverRef): boolean;
  capture(cwd: string): Promise<SourceIdentity | undefined>;
  /** 未コミットの変更の一覧。 */
  changes(cwd: string): Promise<string>;
  /** 交代の結果を利用者へ知らせる。 */
  notify(outcome: string): void;
  log: { info(message: string): void; warn(message: string): void };
  /** 受領を待つ長さ。 */
  timeoutMs?: number;
  pollMs?: number;
}

const RECEIPT_TIMEOUT_MS = 300_000;
const POLL_MS = 1000;

/** 受領の応答で後任の会話に出てよい項目。ほかが出たら、ツールなどを動かしたとみなす。 */
const RECEIPT_ITEM_KINDS: ReadonlySet<ChatItem['kind']> = new Set([
  'userMessage',
  'agentMessage',
  'reasoning',
  'settingsChanged',
  'skillContext',
  'endSummary',
  ...CLI_INSERTED_KINDS,
]);

interface Run {
  /** 作業場所の識別子。同じ場所で2つの交代を並べない。 */
  readonly place: string;
  step: string;
  cancelled: boolean;
  /** 担当を移し終えた。以後は取り消せない。 */
  settled: boolean;
  /** 停止を確かめられていない後任。 */
  unconfirmed?: TakeoverSuccessor | undefined;
  rechecking?: boolean;
}

interface Draft {
  id: string;
  identity: SourceIdentity & { head: string };
}

function sameIdentity(a: SourceIdentity, b: SourceIdentity | undefined): boolean {
  return (
    b !== undefined &&
    a.repoId === b.repoId &&
    a.worktreeId === b.worktreeId &&
    a.head === b.head &&
    a.dirtyStateId === b.dirtyStateId
  );
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class Takeovers {
  private readonly drafts = new Map<string, Draft>();
  private readonly runs = new Map<string, Run>();
  private readonly outcomes = new Map<string, string>();

  constructor(private readonly deps: TakeoverDeps) {}

  status(ref: TakeoverRef): Pick<TakeoverView, 'state' | 'step' | 'outcome'> {
    const key = takeoverKey(ref);
    const run = this.runs.get(key);
    const outcome = this.outcomes.get(key);
    if (run?.unconfirmed) return { state: 'unconfirmed', outcome };
    if (run) return { state: 'running', step: run.step };
    const owned = this.deps.owners.state(ref);
    if (owned === 'receiving') return { state: 'running', step: '受領の確認' };
    return { state: owned === 'moved' || owned === 'void' ? owned : 'idle', outcome };
  }

  /** 要約の下書きを作り、この時点の版を控える。 */
  async draft(ref: TakeoverRef): Promise<TakeoverDraft> {
    const source = this.usableSource(ref);
    const identity = await this.deps.capture(source.cwd);
    const head = identity?.head;
    if (identity === undefined || head === undefined)
      throw new Error('コミットのあるGitのフォルダーではないため、交代できません。');
    const summary = draftSummary(source.items(), await this.deps.changes(source.cwd));
    const id = randomUUID();
    this.drafts.set(takeoverKey(ref), { id, identity: { ...identity, head } });
    return { id, summary };
  }

  /**
   * 承認された要約で交代を始める。伏せ字で文面が変わるときは始めず、直した文面を返す。
   * 始めた後の経過は`status`で読む。`done`は交代が終わるか、後任の停止の確認待ちになると解決する。
   */
  transfer(
    ref: TakeoverRef,
    draftId: string,
    destination: TakeoverProvider,
    approved: TakeoverSummary,
  ): { review: TakeoverDraft } | { done: Promise<void> } {
    const key = takeoverKey(ref);
    const draft = this.drafts.get(key);
    if (draft?.id !== draftId)
      throw new Error('下書きが古くなっています。下書きを作り直してください。');
    if (destination === ref.provider) throw new Error('今と同じCLIには交代できません。');
    const summary = maskSummary(approved);
    if (!sameSummary(summary, approved)) return { review: { id: draftId, summary } };
    const source = this.usableSource(ref);
    const place = draft.identity.worktreeId;
    if ([...this.runs.values()].some((run) => run.place === place))
      throw new Error('同じ作業フォルダーで、別の会話が交代の途中です。終わるまでお待ちください。');
    if (!this.deps.owners.hold(ref)) throw new Error('この会話は既に交代に関わっています。');
    this.drafts.delete(key);
    this.outcomes.delete(key);
    const run: Run = { place, step: '作業フォルダーの確認', cancelled: false, settled: false };
    this.runs.set(key, run);
    return { done: this.run(ref, source, run, draft.identity, destination, summary) };
  }

  cancel(ref: TakeoverRef): boolean {
    const run = this.runs.get(takeoverKey(ref));
    if (run === undefined || run.settled || run.unconfirmed) return false;
    run.cancelled = true;
    return true;
  }

  /** 停止を確かめられなかった後任を、もう一度止めて前任へ戻す。 */
  async recheck(ref: TakeoverRef): Promise<boolean> {
    const key = takeoverKey(ref);
    const run = this.runs.get(key);
    const successor = run?.unconfirmed;
    if (run === undefined || successor === undefined || run.rechecking) return false;
    run.rechecking = true;
    const stopped = await this.stop(successor);
    run.rechecking = false;
    if (!stopped) return false;
    this.deps.owners.void(successor.ref);
    this.deps.owners.release(ref);
    this.runs.delete(key);
    this.finish(key, '後任の停止を確かめました。担当はこの会話のままです。');
    return true;
  }

  /** 渡した担当を戻す。後任が開いたままなら、二重に編集しないよう断る。 */
  release(ref: TakeoverRef): void {
    const { owners } = this.deps;
    if (owners.state(ref) !== 'moved') throw new Error('戻す担当がありません。');
    const peer = owners.peer(ref);
    if (peer !== undefined && owners.state(peer) === 'moved')
      throw new Error(
        '交代先の会話が、さらに別の会話へ交代しています。先にそちらで戻してください。',
      );
    if (peer !== undefined && this.deps.isOpen(peer))
      throw new Error(
        '交代先の会話が開いています。処理を止めて会話を閉じてから、もう一度戻してください。',
      );
    owners.takeBack(ref);
    this.finish(takeoverKey(ref), '担当をこの会話へ戻しました。');
  }

  private usableSource(ref: TakeoverRef): TakeoverSource {
    const source = this.deps.source(ref);
    if (source === undefined) throw new Error('この会話は、タブで開いていないため交代できません。');
    const reason = this.deps.owners.refusal(ref) ?? source.blocked();
    if (reason !== undefined) throw new Error(reason);
    return source;
  }

  /** 交代の結果を残し、画面の外でも知らせる。交代先のタブが前に出て、交代の画面は隠れている。 */
  private finish(key: string, outcome: string): void {
    this.outcomes.set(key, outcome);
    this.deps.notify(outcome);
  }

  private async run(
    ref: TakeoverRef,
    source: TakeoverSource,
    run: Run,
    identity: Draft['identity'],
    destination: TakeoverProvider,
    summary: TakeoverSummary,
  ): Promise<void> {
    const { owners, log } = this.deps;
    const key = takeoverKey(ref);
    let successor: TakeoverSuccessor | undefined;
    let opened: TakeoverRef | undefined;
    const next = (step: string): void => {
      if (run.cancelled) throw new Error('交代を取り消しました');
      run.step = step;
    };
    const verify = async (): Promise<void> => {
      if (!sameIdentity(identity, await this.deps.capture(source.cwd)))
        throw new Error(
          '作業フォルダーの内容かHEADが、下書きを作った時から変わっているため止めました',
        );
    };
    try {
      await verify();
      next('交代先の会話を開いています');
      successor = await this.deps.open(destination, source.cwd, (successorRef) => {
        opened = successorRef;
        owners.receiving(successorRef);
      });
      if (successor === undefined) throw new Error('交代先の会話を開けませんでした');
      next('要約を送っています');
      const receiptId = newHandoffId(new Date());
      const before = successor.state()?.turnCompletionSeq ?? 0;
      await successor.deliver(
        buildTakeoverPrompt({
          from: TAKEOVER_LABELS[ref.provider],
          cwd: source.cwd,
          head: identity.head,
          summary,
          receiptId,
        }),
      );
      next('受領の応答を待っています');
      await this.waitForReceipt(successor, run, receiptId, before);
      next('担当を移しています');
      await successor.prepare();
      await verify();
      next('担当を移しています');
      if (successor.state() === undefined) throw new Error('交代先の会話が閉じられました');
      // ここから`activate`まで`await`を挟まない。前任と後任の両方が編集できる瞬間を作らない
      if (!owners.move(ref, successor.ref)) throw new Error('担当の記録が変わっていました');
      run.settled = true;
      successor.activate();
      this.runs.delete(key);
      this.finish(
        key,
        `${TAKEOVER_LABELS[destination]}へ交代しました。続きは交代先の会話で指示してください。`,
      );
      log.info(`担当CLIを交代しました: ${key} → ${takeoverKey(successor.ref)}`);
    } catch (error) {
      const reason = errorText(error);
      log.warn(`担当CLIの交代に失敗しました: ${key}: ${reason}`);
      if (run.settled) {
        this.runs.delete(key);
        this.finish(key, `担当は移りましたが、交代先の準備に失敗しました: ${reason}`);
        return;
      }
      run.step = '交代先を止めています';
      if (successor !== undefined && !(await this.stop(successor))) {
        run.unconfirmed = successor;
        this.finish(
          key,
          `${reason}。交代先が止まったことを確かめられないため、この会話も止めています。`,
        );
        return;
      }
      if (opened !== undefined) owners.void(opened);
      owners.release(ref);
      this.runs.delete(key);
      this.finish(key, `${reason}。担当はこの会話のままです。`);
    }
  }

  private async stop(successor: TakeoverSuccessor): Promise<boolean> {
    try {
      return await successor.stop();
    } catch (error) {
      this.deps.log.warn(`交代先の会話を止められませんでした: ${errorText(error)}`);
      return false;
    }
  }

  /** 受領の行を含む応答が終わるまで待つ。それ以外の動きがあれば例外。 */
  private async waitForReceipt(
    successor: TakeoverSuccessor,
    run: Run,
    receiptId: string,
    before: number,
  ): Promise<void> {
    const deadline = Date.now() + (this.deps.timeoutMs ?? RECEIPT_TIMEOUT_MS);
    for (;;) {
      if (run.cancelled) throw new Error('交代を取り消しました');
      const state = successor.state();
      if (state === undefined) throw new Error('交代先の会話が閉じられました');
      if (
        state.approvals.length > 0 ||
        state.prompts.length > 0 ||
        state.items.some((item) => !RECEIPT_ITEM_KINDS.has(item.kind))
      )
        throw new Error('交代先が、受領の前にツールを使おうとしました');
      if (!state.busy) {
        if (state.turnFailed) throw new Error('交代先の応答が失敗しました');
        if (state.turnCompletionSeq > before) {
          if (stateHasHandoffAcceptance(state, receiptId)) return;
          throw new Error('交代先が受領を返しませんでした');
        }
      }
      if (Date.now() >= deadline) throw new Error('交代先の受領を待つ時間が過ぎました');
      await new Promise((resolve) => setTimeout(resolve, this.deps.pollMs ?? POLL_MS));
    }
  }
}
