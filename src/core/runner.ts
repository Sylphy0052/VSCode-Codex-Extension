/** この会話のCLI。最初の発言で動かし、文と画像を渡し、止めたら手放す。 */
import { randomUUID } from 'node:crypto';
import { imageIds } from '../shared/images';
import { CLI_NAMES, type Mode } from '../shared/model';
import {
  MAX_FINISHED_KEPT,
  type AgentEvent,
  type AgentProvider,
  type AgentSession,
  type BackgroundTask,
  type FinishedTask,
  type ServerLink,
  type ToolLink,
} from './agent';
import type { ServerPlace } from './onDemand/link';
import { Family, track, waitGone } from './processGroup';
import type { Allowed } from './publish/allowed';
import { Publishing } from './publish/publishing';
import type { ConversationRecord } from './record';
import { redact } from './redact';
import { review } from './review/review';
import type { Base } from './snapshot';
import type { ConversationStore } from './store';
import type { Talk } from './talk';

/** 何も動いていないCLIを止めるまでの時間。次の発言で開き直す。 */
export const REST_MS = 30 * 60_000;

/** 会話の側に頼むこと。 */
export interface RunnerHost {
  readonly provider: AgentProvider | undefined;
  readonly store: ConversationStore;
  readonly record: ConversationRecord;
  readonly talk: Talk;
  /** Autoモードか。途中で切り替えられるので、操作のたびに読む。 */
  isAuto(): boolean;
  /** 利用者が事前に許した公開の範囲。これも、操作のたびに読む。 */
  allowedPublishing(): readonly Allowed[];
  /** 利用者が、自動の引き継ぎをオンにしているか。 */
  isAutoHandoff(): boolean;
  /** 会話の始めの、作業場所の控えを取る。取れなくても投げない。無ければ取らない。 */
  readonly takeBase: ((cwd: string, id: string, isLate: boolean) => Promise<Base>) | undefined;
  /** AIが使う、会話間のツールを作る。無ければ渡さない。 */
  makeTools(): ToolLink | undefined;
  /** 都度起動のMCPサーバーの受け口を作る。無ければ渡さない。 */
  makeServers(place: ServerPlace): ServerLink | undefined;
  /** このウィンドウを閉じる知らせ。 */
  readonly closing: AbortSignal | undefined;
  /** 動かしているのがこのウィンドウか。 */
  holdOwner(): boolean;
  handle(event: AgentEvent): void;
  /** 渡した発言を、CLIが読まないまま止まる。 */
  onUnread(): void;
  /** CLIを止めて手放す直前。isUnread: 発言が、CLIに渡っていないか。 */
  onStopping(isUnread: boolean): void;
  /** CLIを手放した。待っていた要求も、書きかけの本文も、もう続かない。 */
  onDropped(): void;
}

export class Runner {
  private running: AgentSession | undefined;
  /** 動いているCLIに渡した、会話間のツール。 */
  private tools: ToolLink | undefined;
  /** 動いているCLIに渡した、都度起動のMCPサーバー。 */
  private servers: ServerLink | undefined;
  /** CLIを起動し直すたびに変える。前のCLIから遅れて届いた出来事を捨てるため。 */
  private run = '';
  private preparing = false;
  private worked = false;
  /** 手放したCLIとMCPサーバーの本体のうち、いなくなったとまだ確かめていない物。 */
  private readonly leaving = new Set<Family>();
  /** 手放したCLIが持っていた、終わったことがAIへ届いていない作業。 */
  private left: readonly FinishedTask[] = [];
  /** 何かが動いているか、返事を待っていた最後の時刻。 */
  private busyAt = 0;
  private readonly publishing: Publishing;

  constructor(private readonly host: RunnerHost) {
    this.publishing = new Publishing(() => host.allowedPublishing());
  }

  get session(): AgentSession | undefined {
    return this.running;
  }
  /** 拡張機能が答えるツールの、動いている呼び出しを取りやめる。CLIは止めない。 */
  cancelTools(): void {
    this.tools?.cancel();
    this.servers?.cancel();
  }
  /** 作業場所の控えを取っていて、発言をまだCLIへ渡していないか。 */
  get isPreparing(): boolean {
    return this.preparing;
  }
  /** このウィンドウでCLIを動かしたか。 */
  get hasWorked(): boolean {
    return this.worked;
  }
  /** 応答の外で残っている作業の数。分からなければundefined。 */
  get backgroundCount(): number | undefined {
    return this.running === undefined ? 0 : this.running.backgroundCount();
  }
  /** その中身。分からないCLIでは、残っていても空。 */
  get background(): readonly BackgroundTask[] {
    return this.running?.background?.() ?? [];
  }
  /** 終わったことがAIへ届いていない作業。CLIを手放した後も持つ。 */
  get finished(): readonly FinishedTask[] {
    return [...this.left, ...(this.running?.finished?.() ?? [])].slice(-MAX_FINISHED_KEPT);
  }
  /** 裏の作業の結果を読む応答が、すぐ始まるかもしれないか。 */
  get isSettling(): boolean {
    return this.running?.isSettling?.() === true;
  }
  /** 応答の外で残っている作業。無ければundefined。 */
  get leftover(): string | undefined {
    const count = this.backgroundCount;
    if (count === undefined) return '裏の作業が残っているかを確かめられない';
    return count === 0 ? undefined : `裏の作業が${count}件残っている`;
  }

  /** このCLIへ発言を渡せない理由。計画への返事待ちは、呼ぶ側が先に見る。 */
  get refusal(): string | undefined {
    return this.host.provider === undefined
      ? `${CLI_NAMES[this.host.record.info.cli]}は、まだつながっていない`
      : undefined;
  }

  /** 渡せる文かを確かめ、付いた画像をこの会話の物にする。別のウィンドウに頼むときも、先に移しておく。 */
  claim(text: string): string | undefined {
    const reason = this.host.provider?.whyNotSay?.(text, imageIds(text).length);
    if (reason !== undefined) return reason;
    try {
      return this.host.store.images.claim(this.host.record.info.id, text);
    } catch (error) {
      return `付けた画像を移せなかった: ${redact(String(error))}`;
    }
  }

  /** 発言を渡す。動いていなければ、CLIを動かしてから渡す。 */
  send(text: string, mode: Mode): void {
    const { store, record } = this.host;
    this.afterBase(() => {
      try {
        const said = store.images.spoken(record.info.id, text);
        this.start(mode).send(said.text, mode, record.info.choice, said.images);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.host.handle({ type: 'failure', message, fatal: true });
      }
    });
  }

  /** 応答の途中へ伝える。今は渡せなければfalse。 */
  tell(id: string, text: string): boolean {
    try {
      const said = this.host.store.images.spoken(this.host.record.info.id, text);
      return this.running?.tell(id, said.text, said.images) === true;
    } catch (error) {
      this.host.talk.notice('error', redact(String(error)));
      return false;
    }
  }

  /** 別の会話からの質問に、会話の流れに残さずに答える。 */
  async ask(question: string): Promise<string> {
    const { cwd, sessionRef: ref } = this.host.record.info;
    if (this.running?.ask !== undefined) return this.running.ask(question);
    const ask = this.host.provider?.ask;
    if (ask === undefined || ref === undefined) throw new Error('この会話には質問できない');
    const { closing } = this.host;
    return track(
      ask({
        ...{ cwd, ref, question },
        ...(closing === undefined ? {} : { signal: closing }),
        onSpent: (models) => this.host.handle({ type: 'spent', purpose: 'ask', models }),
      }),
    );
  }

  drop(): void {
    const isUnread = this.preparing || this.running?.hasUnread?.() === true;
    if (isUnread && this.host.holdOwner()) this.host.onUnread();
    this.preparing = false;
    if (this.running !== undefined && this.host.holdOwner()) this.host.talk.stopAgents();
    if (this.host.holdOwner()) this.running?.beforeStop?.();
    this.host.onStopping(isUnread || this.running === undefined);
    this.run = '';
    this.left = this.finished;
    this.watchLeaving(this.running?.pid);
    this.running?.stop();
    this.running = undefined;
    this.tools?.close();
    this.tools = undefined;
    this.servers?.close();
    this.servers = undefined;
    this.host.onDropped();
  }

  /** CLIとMCPサーバーの本体を止め、いなくなるのを待つ。前に手放した物も含めて、残ったプロセスの番号を返す。 */
  async stop(): Promise<number[]> {
    this.drop();
    const families = [...this.leaving];
    return (await waitGone(families)) ? [] : families.flatMap((family) => family.left());
  }
  /** 止める直前に呼ぶ。止めた後では、CLIが起動した物をたどれない。 */
  private watchLeaving(pid: number | undefined): void {
    if (pid !== undefined) this.waitLeaving(new Family(pid));
  }
  private waitLeaving(family: Family): void {
    this.leaving.add(family);
    void waitGone([family]).then((isGone) => {
      // 残しておくと、後で同じ番号を使う別の物と取り違える
      if (isGone) this.leaving.delete(family);
    });
  }

  /** 応答も返事待ちも裏の作業も無いまま時間がたったら、CLIだけを止める。 */
  restIfIdle(isBusy: boolean): void {
    if (this.running === undefined) return;
    const now = Date.now();
    if (isBusy || this.running.backgroundCount() !== 0) this.busyAt = now;
    const last = Math.max(this.busyAt, Date.parse(this.host.record.info.lastActiveAt));
    if (now - last >= REST_MS) this.drop();
  }

  /** 最初の発言の前に、作業場所の控えを取る。CLIがファイルを変え始めると、もう取れない。 */
  private afterBase(send: () => void): void {
    const { takeBase, record } = this.host;
    if (record.info.base !== undefined || takeBase === undefined) {
      send();
      return;
    }
    const run = randomUUID();
    this.run = run;
    this.preparing = true;
    const { cwd, id, sessionRef } = record.info;
    void takeBase(cwd, id, sessionRef !== undefined).then((base) => {
      // 待つ間に、中断したか閉じた
      if (this.run !== run || !this.host.holdOwner()) return;
      this.preparing = false;
      record.update({ base });
      send();
    });
  }

  private start(mode: Mode): AgentSession {
    if (this.running !== undefined) return this.running;
    const { provider, record } = this.host;
    if (provider === undefined) throw new Error(`${CLI_NAMES[record.info.cli]}は使えない`);
    const run = randomUUID();
    this.run = run;
    this.host.talk.startRun(run);
    this.worked = true;
    record.update({ profile: undefined });
    const isCurrent = (): boolean => this.run === run;
    this.tools = this.host.makeTools();
    this.servers = this.tools && this.host.makeServers(this.placeOf(this.tools));
    this.running = provider.start({
      ...(this.tools === undefined ? {} : { tools: this.tools }),
      ...(this.servers === undefined ? {} : { servers: this.servers }),
      ...(provider.canHandOff === true && this.host.isAutoHandoff() ? { willHandOff: true } : {}),
      cwd: record.info.cwd,
      mode,
      ...(record.info.sessionRef === undefined ? {} : { resume: record.info.sessionRef }),
      review: (action, doubt) => {
        const { cwd } = record.info;
        return this.publishing.offer(action, review(action, cwd, this.host.isAuto(), doubt), cwd);
      },
      ...(record.info.totals === undefined ? {} : { totals: record.info.totals }),
      onTotals: (totals) => {
        if (isCurrent() && this.host.holdOwner()) record.update({ totals });
      },
      onSession: (ref) => {
        if (!isCurrent() || ref === record.info.sessionRef || !this.host.holdOwner()) return;
        record.update({ sessionRef: ref });
      },
      emit: (event) => {
        if (isCurrent()) this.host.handle(event);
      },
      onLeave: (pid) => this.watchLeaving(pid),
    });
    return this.running;
  }

  /** 都度起動のMCPサーバーに渡す、この会話のこと。 */
  private placeOf(door: ToolLink): ServerPlace {
    const { record, talk } = this.host;
    const launched = (): readonly string[] => record.info.launchedServers ?? [];
    return {
      ...{ door, launched, cwd: record.info.cwd },
      onLeave: (family) => this.waitLeaving(family),
      notice: (text) => this.inform('error', text),
      tellOnce: (text) => {
        const isSaid = talk.all.some((item) => item.kind === 'notice' && item.text === text);
        if (!isSaid) this.inform('info', text);
      },
      onLaunch: (name) => {
        if (this.host.holdOwner()) record.update({ launchedServers: [...launched(), name] });
      },
    };
  }
  /** 会話に1行で知らせる。記録に書けなければ、この画面にだけ出す。 */
  private inform(level: 'info' | 'error', text: string): void {
    const { talk } = this.host;
    const item = { id: randomUUID(), kind: 'notice', level, text } as const;
    try {
      if (this.host.holdOwner()) talk.put(item);
    } catch {
      talk.showOnly(item);
    }
  }
}
