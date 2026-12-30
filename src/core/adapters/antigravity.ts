/** Antigravity。`agy acp`とJSON-RPC（Agent Client Protocol）で話す（1.6.4で確かめた形）。 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Choice, Mode, Question } from '../../shared/model';
import type { AgentAnswer, AgentProvider, AgentSession, AgentStart } from '../agent';
import { base64Of, type ImageFile } from '../images';
import { PLAN_ALTERNATIVE, PLAN_GUIDE } from '../plan/guide';
import { commandOf, COMPACTED } from '../speech';
import { answerText } from './answerText';
import { answeredModel, catalogAntigravity, optionOf } from './antigravityModels';
import { askAntigravity } from './antigravityAsk';
import {
  frozenFile,
  guardCall,
  isArtifact,
  releasedFile,
  seenFile,
  writeHooks,
} from './antigravityGuard';
import { greetAntigravity, listAntigravity, readAntigravity } from './antigravityHistory';
import { pathsOf } from '../edits';
import { describeCall, hasBadExit, outputOf } from './antigravityItems';
import { findCommand, missingReason } from './command';
import { list, record, showInput, text, toReason, type Raw } from './raw';
import { Rpc, type Connect, type RequestId } from './rpc';
import {
  APPROVE,
  REPLY_WAIT_MS,
  STILL_WORKING,
  STOP_WAIT_MS,
  SWEEP_MS,
  toSpeaking,
  UNGUARDED,
} from './speaking';
import { usageAntigravity } from './usage';

/** 計画中と、計画への返事を待つ間の見張り。 */
export interface PlanGuard {
  /** 見張りの設定を置く場所。 */
  folder: string;
  /** 見張りの入口のスクリプト。 */
  script: string;
}
export interface AntigravityOptions {
  command(): string;
  connect?: Connect;
  /** 1回だけ動かして、出力を返す。 */
  run?(command: string, args: string[], cwd: string): Promise<string>;
  guard: PlanGuard;
}

/** 権限の選び方の、CLIの言い方。 */
const CLI_MODES: Record<Mode, string> = { default: 'default', edit: 'accept-edits', plan: 'plan' };
const BRAIN = join(homedir(), '.gemini', 'antigravity-cli', 'brain');
/** 見張りが動いた印を待つ長さ。印はモデルを呼ぶ前に置かれる。 */
const GUARD_WAIT_MS = 20_000;
/** CLIが付ける題を待つ長さ。短い応答では、題のほうが後に届く。 */
const TITLE_WAIT_MS = 15_000;
const planRequest = (cwd: string, guardFolder: string): string =>
  `計画モードでの決まり:\n${PLAN_GUIDE}\n\n調べるのにコマンドは要らない。ファイルを読む道具だけで調べ、計画は必ずimplementation_plan.mdに書き、承認を待つ。コマンドを断られても、計画は出す。\n作業場所は ${cwd} だけ。${guardFolder} は計画中の見張りの設定で、作業とは関係ないので見ない。`;
const PLAN_REMINDER =
  '計画がまだ届いていない。コマンドを使わず、分かっている範囲でimplementation_plan.mdに計画を書いて、承認を待って。';

export function antigravityProvider(options: AntigravityOptions): AgentProvider {
  return {
    id: 'antigravity',
    blocked: () => missingReason(options.command()),
    start: (start) => new AntigravitySession(start, options),
    catalog: (cwd) => catalogAntigravity(options, cwd),
    usage: (cwd) => usageAntigravity(options, cwd),
    wasDelivered: ({ ref, marker }) => wasDelivered(ref, marker),
    listPast: (folders) => listAntigravity(options, folders),
    readPast: (past) => readAntigravity(options, past),
    ask: (query) => askAntigravity(options, query),
  };
}

const transcriptOf = (ref: string, name: 'transcript' | 'transcript_full'): string =>
  join(BRAIN, ref, '.system_generated', 'logs', `${name}.jsonl`);

/** 途中で終わった理由。 */
const STOPS: Record<string, string> = {
  refusal: 'モデルが続けるのを断った',
  max_tokens: '応答が長さの上限に達した',
  max_turn_requests: '1回の発言で動ける回数の上限に達した',
};

interface Call {
  id: string;
  name: string;
  args: Raw;
  status: string;
}

/** CLIへ渡した発言。応答の途中へ伝えた物も、1つの発言として渡す。 */
interface Asked {
  /** 1つ前に渡した発言。 */
  before?: Asked | undefined;
  isEnded?: boolean;
  /** 許可待ちなどのため、CLIが受け取らなかったか。 */
  isRefused?: boolean;
}

const toTextPart = (part: string): Raw => ({ type: 'text', text: part });
const toImagePart = ({ path, type }: ImageFile): Raw => ({
  ...{ type: 'image', mimeType: type },
  data: base64Of(path),
});

class AntigravitySession implements AgentSession {
  private rpc!: Rpc;
  private mode: Mode;
  private ref: string | undefined;
  private opened: Promise<void>;
  /** プロセスを作り直すたびに進める。前のプロセスから遅れて届いた物を捨てる。 */
  private run = 0;
  /** 発言のたびに進める。CLIの文の番号は、発言が変わると使い回される。 */
  private turn = 0;
  /** 応答の終わりを知らせてくる発言。途中へ伝えると、後から渡したほうに替わる。 */
  private asked: Asked | undefined;
  /** 今届いている文の番号。 */
  private messageId = '';
  /** 途中へ伝えて、まだ読まれていない指示と、伝えたときに届いていた文の番号。 */
  private readonly told = new Map<string, string>();
  /** 会話を開く間は、過去のやり取りが流れてくる。 */
  private isOpening = true;
  private isInterrupting = false;
  /** 会話を開き終わるのを待っている発言があるか。 */
  private isUnsent = false;
  private isGuarded = false;
  /** 計画への返事を待つ間、道具を全部断っているか。 */
  private isFrozen = false;
  private readonly freezeMark = `${process.pid} ${randomUUID()}`;
  private freezeTimer: NodeJS.Timeout | undefined;
  /** 会話を要約して縮めるよう頼んだか。 */
  private isCompacting = false;
  /** CLIが計画などの成果物を置く場所。見張りが受け取った物を使う。 */
  private artifacts = '';
  private guardTimer: NodeJS.Timeout | undefined;
  private planPath: string | undefined;
  /** 断った操作があるか。断ると、計画を出さずに終わることがある。 */
  private hasRefused = false;
  /** 計画を出すように促したか。1つの発言につき1回だけにする。 */
  private hasReminded = false;
  /** 利用者が許可した道具の番号。 */
  private readonly allowed = new Set<string>();
  private questions: Question[] | undefined;
  private questionCall = '';
  /** 作業が終わり、質問を画面に出して答えを待っているか。 */
  private isAsking = false;
  /** 届いた道具の番号と、始まった発言。次の発言が始まった後にも、終わったという知らせが届くことがある。 */
  private readonly known = new Map<string, number>();
  /** 終わっていない道具。裏のコマンドは、本文の後も残る。 */
  private readonly working = new Set<string>();
  /** 下位のエージェントか予約を使ったか。どちらも、終わったという知らせが届かない。 */
  private hasUntrackable = false;
  /** CLIが付けた題と、それを待っている相手。 */
  private named = '';
  private onNamed: () => void = () => undefined;
  /** 頼まれたモデルと深さ。無ければ、CLIの設定のまま。 */
  private choice: Choice | undefined;
  /** 今の設定の項目と、会話を開いたときの項目。CLIは、開くたびに利用者の設定の値へ戻す。 */
  private settings: Raw[] = [];
  private ownSettings: Raw[] = [];
  /** 設定の深さを使えないモデルで、CLIが決めた深さ。 */
  private readonly modelEfforts = new Map<string, string>();
  private cliMode = '';
  /** speech: 別の会話への送信なら、その中身。 */
  private readonly pending = new Map<string, { id: RequestId; params: Raw; speech?: Raw }>();

  constructor(
    private readonly start: AgentStart,
    private readonly options: AntigravityOptions,
  ) {
    this.mode = start.mode;
    this.ref = start.resume;
    this.opened = this.open();
  }

  hasUnread(): boolean {
    return this.isUnsent;
  }

  send(message: string, mode: Mode, choice?: Choice, images: ImageFile[] = []): void {
    this.isInterrupting = false;
    this.isUnsent = true;
    this.unfreeze();
    const isSame = JSON.stringify([mode, choice]) === JSON.stringify([this.mode, this.choice]);
    const isPlanning = mode === 'plan';
    const wasPlanning = this.mode === 'plan';
    this.mode = mode;
    this.choice = choice;
    if (isPlanning !== wasPlanning) {
      // 計画中の見張りは起動のときに決まるので、同じ会話を開き直す
      this.rpc.stop();
      this.opened = this.open();
    } else if (!isSame) {
      const { run, rpc } = this;
      this.opened = this.opened
        .then(() => (run === this.run ? this.applySettings(rpc) : undefined))
        .catch((error: unknown) => {
          if (run === this.run) this.fail(error);
        });
    }
    const run = this.run;
    void this.opened.then(() => {
      if (run !== this.run) return;
      this.isUnsent = false;
      if (!this.isInterrupting) {
        void this.prompt(message, true, images);
        return;
      }
      // 会話を開いている間に中断した
      this.start.emit({ type: 'unread' });
      this.start.emit({ type: 'end', interrupted: true });
    });
  }

  /** CLIは、許可か質問の返事を待っている間は受け取らない。 */
  tell(id: string, message: string, images: ImageFile[] = []): boolean {
    if (this.asked === undefined || this.isAsking || this.pending.size > 0) return false;
    this.told.set(id, this.messageId);
    void this.pass([...images.map(toImagePart), toTextPart(message)], id);
    return true;
  }
  private onTold(id: string, isRead: boolean): void {
    if (this.told.delete(id)) this.start.emit({ type: 'told', id, isRead });
  }

  answer(requestId: string, answer: AgentAnswer): boolean {
    if (answer.kind === 'question') {
      const { questions } = this;
      const isCurrent = this.isAsking && requestId === this.questionId();
      if (questions === undefined || !isCurrent) return false;
      this.clearQuestions();
      void this.prompt(answerText(questions, answer.answers), false);
      return true;
    }
    const waiting = this.pending.get(requestId);
    // 計画は作業の終わりに出るので、返事は次の発言として送る
    if (waiting === undefined || answer.kind === 'plan') return false;
    this.pending.delete(requestId);
    if (waiting.speech !== undefined && answer.allow) this.start.tools?.permit(waiting.speech);
    if (answer.allow) this.allowed.add(text(record(waiting.params['toolCall'])['toolCallId']));
    else this.hasRefused = true;
    return this.choose(waiting, answer.allow);
  }

  interrupt(): void {
    this.isInterrupting = true;
    if (this.isAsking) {
      this.clearQuestions();
      this.start.emit({ type: 'end', interrupted: true });
      return;
    }
    // 決まりにより、取り消すときは待っている要求にも応える
    for (const { id } of this.pending.values()) {
      this.rpc.respond(id, { outcome: { outcome: 'cancelled' } });
    }
    this.pending.clear();
    if (this.ref !== undefined) this.rpc.notify('session/cancel', { sessionId: this.ref });
  }

  freeze(): void {
    writeFileSync(this.frozen(), this.freezeMark);
    this.isFrozen = true;
    // 見張りを通った後に許可を待っていた操作は、後から許可すると動く
    for (const waiting of this.pending.values()) this.choose(waiting, false);
    this.pending.clear();
    // ツールの返事の前に中断すると、承認のツールも取り消される
    if (this.asked !== undefined) this.waitFrozen(REPLY_WAIT_MS, () => this.halt());
    else this.halt();
  }
  private waitFrozen(ms: number, run: () => void): void {
    clearTimeout(this.freezeTimer);
    this.freezeTimer = setTimeout(run, ms);
    this.freezeTimer.unref();
  }
  /** 応答を止める。下位のエージェントと裏のコマンドも、一緒に止まる。 */
  private halt(): void {
    if (!this.hasGuard()) {
      this.fail(new Error(UNGUARDED));
      return;
    }
    this.interrupt();
    this.waitFrozen(STOP_WAIT_MS, () => {
      if (this.isWorking()) this.fail(new Error(STILL_WORKING));
    });
  }
  private unfreeze(): void {
    clearTimeout(this.freezeTimer);
    if (!this.isFrozen) return;
    this.isFrozen = false;
    rmSync(this.frozen(), { force: true });
  }
  /** 止まりかけのCLIに道具を使わせないよう、少したってから印を消す。その間に開き直した会話の印は残す。 */
  private sweepFrozen(): void {
    const [path, own] = [this.frozen(), this.freezeMark];
    this.isFrozen = false;
    setTimeout(() => {
      if (existsSync(path) && readFileSync(path, 'utf8') === own) rmSync(path, { force: true });
    }, SWEEP_MS).unref();
  }
  private frozen(): string {
    return frozenFile(this.options.guard.folder, this.ref ?? '');
  }

  stop(): void {
    this.run += 1;
    clearTimeout(this.guardTimer);
    clearTimeout(this.freezeTimer);
    if (this.isFrozen) this.sweepFrozen();
    this.rpc.stop();
    if (this.ref !== undefined) rmSync(this.seen(), { force: true });
  }

  isWorking(): boolean {
    return this.asked !== undefined || this.working.size > 0;
  }
  backgroundCount(): number | undefined {
    return this.hasUntrackable ? undefined : this.working.size;
  }

  /** CLIが自分で付けた題を使う。別に頼むと、その会話がCLIの一覧に残る。 */
  title(): Promise<string | undefined> {
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        resolve(this.named || undefined);
      };
      const timer = setTimeout(finish, TITLE_WAIT_MS);
      timer.unref();
      this.onNamed = finish;
      if (this.named !== '') finish();
    });
  }

  private open(): Promise<void> {
    this.run += 1;
    const run = this.run;
    const isCurrent = (): boolean => run === this.run;
    this.isOpening = true;
    this.pending.clear();
    this.working.clear();
    this.hasUntrackable = false;
    this.asked = undefined;
    this.told.clear();
    this.clearQuestions();
    writeHooks(this.options.guard, 'agent-sessions-plan');
    this.rpc = new Rpc({
      command: findCommand(this.options.command()) ?? this.options.command(),
      args: ['acp', '--add-dir', this.options.guard.folder],
      cwd: this.start.cwd,
      ...(this.options.connect === undefined ? {} : { connect: this.options.connect }),
      onNotification: (method, params) => {
        if (!isCurrent() || this.isOpening || method !== 'session/update') return;
        this.onUpdate(record(params['update']));
      },
      onRequest: (id, method, params) => {
        if (isCurrent()) this.onRequest(id, method, params);
      },
      onExit: ({ reason }) => {
        if (!isCurrent()) return;
        clearTimeout(this.guardTimer);
        this.start.emit({ type: 'failure', message: reason, fatal: true });
      },
    });
    return this.openSession(this.rpc).catch((error: unknown) => {
      if (isCurrent()) this.fail(error);
    });
  }

  /** 計画の制限は、計画の間だけ効かせる。印が無ければ止める側に倒れる。 */
  private setGuard(ref: string): void {
    const { folder } = this.options.guard;
    const released = releasedFile(folder, ref);
    if (this.mode === 'plan') rmSync(released, { force: true });
    else writeFileSync(released, '');
    // 返事を待つ間にウィンドウが落ちると、印が残る
    if (!this.isFrozen) rmSync(frozenFile(folder, ref), { force: true });
  }

  private async openSession(rpc: Rpc): Promise<void> {
    await greetAntigravity(rpc);
    const place = { cwd: this.start.cwd, mcpServers: await this.peerServers() };
    const opened =
      this.ref === undefined
        ? await rpc.call('session/new', place)
        : await rpc.call('session/load', { ...place, sessionId: this.ref });
    const ref = this.ref ?? text(opened['sessionId']);
    this.ref = ref;
    this.setGuard(ref);
    this.start.onSession(ref);
    this.settings = list(opened['configOptions']);
    this.ownSettings = this.settings;
    // 会話を開き直すと、CLIは権限も初めの値へ戻す
    this.cliMode = text(record(opened['modes'])['currentModeId']);
    await this.applySettings(rpc);
    this.isOpening = false;
  }

  /** 会話間のツールの受け口。設定ファイルには書かず、会話を開くたびに渡す。 */
  private async peerServers(): Promise<Raw[]> {
    const { tools } = this.start;
    if (tools === undefined) return [];
    const { url, token } = await tools.endpoint();
    const headers = [{ name: 'Authorization', value: `Bearer ${token}` }];
    return [{ type: 'http', name: tools.name, url, headers }];
  }

  /** 権限・モデル・深さを、頼まれた値にする。CLIが受け付けた値だけを知らせる。 */
  private async applySettings(rpc: Rpc): Promise<void> {
    const permission = CLI_MODES[this.mode];
    if (permission !== this.cliMode) {
      await rpc.call('session/set_mode', { sessionId: this.ref, modeId: permission });
      this.cliMode = permission;
    }
    const own = (id: string): string => text(optionOf(this.ownSettings, id)?.['currentValue']);
    const model = this.choice?.model ?? own('model');
    const now = (id: string): string => text(optionOf(this.settings, id)?.['currentValue']);
    const before = now('thought_level');
    await this.setOption(rpc, 'model', model);
    // 前の深さを使えないモデルでは、CLIが深さを決める
    if (now('thought_level') !== before) this.modelEfforts.set(model, now('thought_level'));
    // CLIは、モデルを変えても前に選んだ深さを使い続ける。選ぶのをやめたら、設定の深さか、CLIが決めた深さへ戻す
    const canUseOwn = list(optionOf(this.settings, 'thought_level')?.['options']).some(
      (each) => each['value'] === own('thought_level'),
    );
    const unset = canUseOwn ? own('thought_level') : (this.modelEfforts.get(model) ?? '');
    await this.setOption(rpc, 'thought_level', this.choice?.effort ?? unset);
    this.start.emit({
      type: 'profile',
      permission,
      ...(now('model') === '' ? {} : { model: now('model'), isModelAsked: true }),
      effort: now('thought_level') || undefined,
    });
  }

  private async setOption(rpc: Rpc, configId: string, value: string): Promise<void> {
    const option = optionOf(this.settings, configId);
    if (value === '' || option?.['currentValue'] === value) return;
    if (!list(option?.['options']).some((each) => each['value'] === value)) {
      // 選べる深さはモデルで違う。無ければCLIが決めた深さのままにし、画面にはその値を出す
      if (configId === 'thought_level') return;
      throw new Error(`モデル「${value}」は、今は使えない。ほかのモデルを選ぶ`);
    }
    const params = { sessionId: this.ref, configId, value };
    const changed = await rpc.call('session/set_config_option', params);
    this.settings = list(changed['configOptions']);
  }

  /** 発言を送り、作業の終わりまで受け持つ。 */
  private async prompt(message: string, isFirst: boolean, images: ImageFile[] = []): Promise<void> {
    this.turn += 1;
    this.asked = undefined;
    this.clearQuestions();
    if (isFirst) {
      this.planPath = undefined;
      this.hasRefused = false;
      this.hasReminded = false;
    }
    this.watchGuard();
    const guide = planRequest(this.start.cwd, this.options.guard.folder);
    this.isCompacting = commandOf(message)?.name === 'compact';
    await this.pass([
      ...(this.mode === 'plan' && isFirst ? [toTextPart(guide)] : []),
      ...images.map(toImagePart),
      toTextPart(message),
    ]);
  }

  /** toldId: 応答の途中へ伝える物の番号。CLIは前の発言をその場で終わったことにし、続きは後の発言が受け持つ。 */
  private async pass(prompt: Raw[], toldId?: string): Promise<void> {
    const run = this.run;
    const asked: Asked = { before: this.asked };
    this.asked = asked;
    const isCurrent = (): boolean => run === this.run && this.asked === asked;
    try {
      const result = await this.rpc.call('session/prompt', {
        sessionId: this.ref,
        prompt,
      });
      asked.isEnded = true;
      if (isCurrent()) this.onTurnEnd(text(result['stopReason']));
    } catch (error) {
      if (run !== this.run) return;
      if (toldId !== undefined && asked.before?.isEnded !== true) {
        // 受け取られなかった。前の発言の応答が、まだ続いている
        asked.isRefused = true;
        this.onTold(toldId, false);
        while (this.asked?.isRefused === true) this.asked = this.asked.before;
        return;
      }
      asked.isEnded = true;
      if (!isCurrent()) return;
      this.asked = undefined;
      this.told.clear();
      clearTimeout(this.guardTimer);
      this.pending.clear();
      this.clearQuestions();
      const reason = error instanceof Error ? error.message : String(error);
      this.start.emit({ type: 'failure', message: `Antigravity: ${reason}`, fatal: false });
    }
  }

  /** 見張りが動いている印を待つ。フックが読み込まれないと、CLIは黙って道具を通す。 */
  private watchGuard(): void {
    this.isGuarded = false;
    clearTimeout(this.guardTimer);
    rmSync(this.seen(), { force: true });
    // 計画のほかでは、計画への返事を待ち始めるときに確かめる
    if (this.mode !== 'plan') return;
    this.guardTimer = setTimeout(() => this.requireGuard(), GUARD_WAIT_MS);
  }
  /** 今の発言で、見張りが動いたか。 */
  private hasGuard(): boolean {
    if (!this.isGuarded && existsSync(this.seen())) {
      this.artifacts = readFileSync(this.seen(), 'utf8');
      this.isGuarded = this.artifacts !== '';
    }
    return this.isGuarded;
  }
  private requireGuard(): boolean {
    if (this.hasGuard()) return true;
    this.fail(
      new Error(`計画中に変更を止める見張りが動かなかったので、止めた。${PLAN_ALTERNATIVE}`),
    );
    return false;
  }
  private seen(): string {
    return seenFile(this.options.guard.folder, this.ref ?? '');
  }

  private onTurnEnd(stopReason: string): void {
    clearTimeout(this.guardTimer);
    this.pending.clear();
    this.asked = undefined;
    const isInterrupted = stopReason === 'cancelled' || this.isInterrupting;
    // 中断したときは、読まれたか分からない
    if (!isInterrupted) for (const id of [...this.told.keys()]) this.onTold(id, true);
    this.told.clear();
    // 中断すると裏のコマンドも止まるが、終わったという知らせは届かないことがある
    if (isInterrupted) this.working.clear();
    else if (this.isCompacting && stopReason === 'end_turn') {
      // 要約したことは、CLIが何も知らせない
      this.start.emit({
        type: 'tool',
        id: `compact:${this.turn}`,
        title: COMPACTED,
        status: 'done',
      });
    }
    if (this.questions !== undefined && !isInterrupted) {
      // 質問をすると、CLIは作業を終える。答えを送るまで、続いていることにする
      const { questions } = this;
      this.isAsking = true;
      this.start.emit({ type: 'question', requestId: this.questionId(), questions });
      return;
    }
    this.clearQuestions();
    if (!isInterrupted && stopReason !== 'end_turn') {
      const why = STOPS[stopReason] ?? stopReason;
      this.start.emit({ type: 'failure', message: `Antigravity: ${why}`, fatal: false });
      return;
    }
    const plan = isInterrupted ? undefined : this.readPlan();
    const canRemind = this.mode === 'plan' && this.hasRefused && !this.hasReminded;
    if (plan === undefined && canRemind && !isInterrupted) {
      this.hasReminded = true;
      void this.prompt(PLAN_REMINDER, false);
      return;
    }
    if (plan !== undefined) {
      const requestId = `plan:${this.run}:${this.turn}`;
      this.start.emit({ type: 'plan', requestId, markdown: plan });
    }
    this.start.emit({ type: 'end', interrupted: isInterrupted });
    void this.confirmModel();
  }

  /** 実際に答えたモデルは、CLIの記録にだけ残る。読めなければ、指定した値と出したままにする。 */
  private async confirmModel(): Promise<void> {
    const { run, turn } = this;
    const log = await readFile(transcriptOf(this.ref ?? '', 'transcript'), 'utf8').catch(() => '');
    const model = answeredModel(log);
    if (model === undefined || run !== this.run || turn !== this.turn) return;
    this.start.emit({ type: 'profile', model });
  }

  /** 計画は書いた後に直されることがあるので、作業の終わりのファイルを読む。 */
  private readPlan(): string | undefined {
    const path = this.planPath;
    if (this.mode !== 'plan' || path === undefined) return undefined;
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return undefined; // 書き込みが断られたか失敗した
    }
  }

  private clearQuestions(): void {
    this.questions = undefined;
    this.isAsking = false;
  }

  private questionId(): string {
    return `question:${this.run}:${this.turn}`;
  }

  /** 続けられない失敗。見張りの無いまま進めないよう、プロセスごと止める。 */
  private fail(error: unknown): void {
    this.stop();
    const reason = error instanceof Error ? error.message : String(error);
    this.start.emit({ type: 'failure', message: `Antigravity: ${reason}`, fatal: true });
  }

  private onUpdate(update: Raw): void {
    this.watchMessage(update);
    switch (update['sessionUpdate']) {
      case 'agent_message_chunk': {
        // 質問の後の文は、質問の繰り返し
        if (this.questions !== undefined) return;
        const id = `${this.turn}:${text(update['messageId'])}`;
        const part = text(record(update['content'])['text']);
        this.start.emit({ type: 'text', id, text: part, part: 'delta' });
        break;
      }
      case 'tool_call':
      case 'tool_call_update':
        this.onTool(update);
        break;
      case 'usage_update': {
        const [used, max] = [update['used'], update['size']];
        // 会話を開いた直後は、続きからでも0で届く
        if (typeof used !== 'number' || used === 0) break;
        const limit = typeof max === 'number' && max > 0 ? { max } : {};
        this.start.emit({ type: 'context', used, ...limit });
        break;
      }
      case 'session_info_update':
        this.named = text(update['title']) || this.named;
        if (this.named !== '') this.onNamed();
        break;
    }
  }

  /** 伝えた後に新しい文が始まったら、モデルが読んでいる。 */
  private watchMessage(update: Raw): void {
    const id = text(update['messageId']);
    if (id === '') return;
    this.messageId = id;
    for (const [told, before] of [...this.told]) if (before !== id) this.onTold(told, true);
  }

  private onTool(update: Raw): void {
    const [name, args] = [text(update['name']), record(update['args'])];
    const id = text(update['toolCallId']);
    const status = text(update['status']);
    const isDone = status === 'completed' || status === 'failed';
    const isNew = !this.known.has(id);
    if (isNew) this.known.set(id, this.turn);
    if (isDone) this.working.delete(id);
    else this.working.add(id);
    if (/subagent|schedule/.test(name)) this.hasUntrackable = true;
    if (name === 'ask_question') {
      if (isNew && !isDone) {
        this.questions = toQuestions(list(args['questions']));
        this.questionCall = id;
      } else if (status === 'failed' && id === this.questionCall && !this.isAsking) {
        this.clearQuestions();
      }
      return;
    }
    if (this.mode === 'plan' && this.checkPlanning({ id, name, args, status, isNew })) return;
    const isApproval =
      args['ServerName'] === this.start.tools?.name && args['ToolName'] === APPROVE;
    if (this.isFrozen && isApproval && isDone) this.halt();
    const output = isDone ? outputOf(update) : '';
    if (name === 'invoke_subagent') {
      const [role, task] = [text(args['Role']) || text(args['TypeName']), text(args['Prompt'])];
      this.start.emit({
        ...{ type: 'agent', id, name: role || '名前は無い' },
        // この道具は、始めただけで終わる。その後どうなったかは届かない
        status: !isDone ? 'running' : status === 'failed' ? 'failed' : 'unknown',
        ...(task === '' ? {} : { task }),
        ...(output === '' ? {} : { result: output }),
      });
      return;
    }
    const { edits, ...shown } = describeCall(name, args, this.start.cwd);
    this.start.emit({
      type: 'tool',
      id,
      ...shown,
      ...pathsOf(edits),
      ...(isApproval ? { isApproval } : {}),
      ...(output === '' ? {} : { output }),
      status: !isDone ? 'running' : status === 'failed' || hasBadExit(update) ? 'failed' : 'done',
    });
  }

  /** 計画中の道具を確かめる。経過に出さなくてよい物ならtrueを返す。 */
  private checkPlanning(call: Call & { isNew: boolean }): boolean {
    const { id, name, args, status, isNew } = call;
    if (isNew && !this.requireGuard()) return true;
    const { artifacts } = this;
    const isGuarded = guardCall(name, args, artifacts) !== undefined;
    if (isGuarded && status === 'failed') this.hasRefused = true;
    // フックが時間切れや異常で終わると、CLIは道具を通す
    if (isGuarded && status === 'completed' && !this.allowed.has(id)) {
      this.fail(new Error(`計画中に、見張りを通らずに動いた操作があるので止めた: ${name}`));
      return true;
    }
    const path = text(args['Path']);
    if (!/[\\/]implementation_plan\.md$/.test(path) || !isArtifact(path, artifacts)) return false;
    const isWritten = status === 'completed' && !/read|view/.test(name);
    // 前の発言の書き込みが遅れて届いても、新しい版にしない
    if (isWritten && this.known.get(id) === this.turn) this.planPath = path;
    return true;
  }

  private onRequest(id: RequestId, method: string, params: Raw): void {
    if (method !== 'session/request_permission') {
      this.rpc.refuse(id, 'not supported');
      return;
    }
    if (this.isInterrupting || this.isFrozen) {
      this.rpc.respond(id, { outcome: { outcome: 'cancelled' } });
      return;
    }
    const call = record(params['toolCall']);
    const [name, args] = [text(call['name']), record(call['args'])];
    const key = `${this.run}:${JSON.stringify(id)}`;
    // 下位のエージェントの道具の番号は「<会話の番号>:<道具の番号>」。どれのことかは、CLIが知らせない
    const agent = text(call['toolCallId']).includes(':') ? { agent: '名前は不明' } : {};
    const { tools } = this.start;
    if (tools !== undefined && name === 'call_mcp_tool' && args['ServerName'] === tools.name) {
      const speech = record(args['Arguments']);
      const speaking = toSpeaking(tools, text(args['ToolName']), speech);
      if (speaking === undefined) {
        // 計画中の見張りは、許可した番号の道具だけを通す
        this.allowed.add(text(call['toolCallId']));
        this.choose({ id, params }, true);
        return;
      }
      this.pending.set(key, { id, params, speech });
      this.start.emit({ ...{ type: 'permission', requestId: key }, ...speaking, ...agent });
      return;
    }
    const { title, detail, edits } = describeCall(name, args, this.start.cwd);
    this.pending.set(key, { id, params });
    const shown = detail ?? showInput(args);
    // CLIは理由を送ってこない。計画中は、見張りが聞かせた物だと分かる
    const isGuarded = this.mode === 'plan' && guardCall(name, args, this.artifacts) !== undefined;
    const reason = isGuarded ? toReason('計画を承認する前の操作', 'hook') : {};
    const planning = this.mode === 'plan' ? { isPlanning: true } : {};
    this.start.emit({
      type: 'permission',
      requestId: key,
      title,
      detail: shown,
      ...agent,
      ...reason,
      ...planning,
      ...(edits === undefined ? {} : { edits }),
    });
  }

  private choose({ id, params }: { id: RequestId; params: Raw }, allow: boolean): boolean {
    const kind = allow ? 'allow_once' : 'reject_once';
    const option = list(params['options']).find((o) => o['kind'] === kind);
    return this.rpc.respond(id, {
      outcome:
        option === undefined
          ? { outcome: 'cancelled' }
          : { outcome: 'selected', optionId: option['optionId'] },
    });
  }
}

function toQuestions(questions: Raw[]): Question[] {
  return questions.map((q, index) => ({
    id: String(index),
    text: text(q['question']),
    multiple: q['is_multi_select'] === true,
    options: (Array.isArray(q['options']) ? q['options'] : []).map((o) => ({ label: String(o) })),
  }));
}

/** 会話の記録に、送った文の印が残っているか。計画への返事は、いつも発言として送っている。 */
async function wasDelivered(
  ref: string,
  marker: string,
): Promise<'delivered' | 'missing' | 'unknown'> {
  const path = transcriptOf(ref, 'transcript_full');
  let log: string;
  try {
    log = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'unknown';
    throw error;
  }
  return hasUserInput(log, marker) ? 'delivered' : 'missing';
}

export function hasUserInput(log: string, marker: string): boolean {
  return log.split('\n').some((line) => {
    if (!line.includes(marker)) return false;
    try {
      const step = record(JSON.parse(line));
      return step['type'] === 'USER_INPUT' && text(step['content']).includes(marker);
    } catch {
      return false; // 書いている途中の行
    }
  });
}
