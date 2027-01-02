/** Antigravity。`agy acp`とJSON-RPC（Agent Client Protocol）で話す（1.6.4で確かめた形）。 */
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Choice, Mode, Question } from '../../shared/model';
import type {
  AgentAnswer,
  AgentProvider,
  AgentSession,
  AgentStart,
  BackgroundTask,
  ServerLink,
} from '../agent';
import { isInside } from '../files';
import { base64Of, type ImageFile } from '../images';
import { PLAN_GUIDE } from '../plan/guide';
import { commandOf, COMPACTED } from '../speech';
import { answerText } from './answerText';
import { answeredModel, catalogAntigravity, compactAtOf } from './antigravityModels';
import { askAntigravity } from './antigravityAsk';
import { guardCall, isArtifact, writeHooks } from './antigravityGuard';
import { foldersOf } from './antigravityFamily';
import {
  greetAntigravity,
  listAntigravity,
  readAntigravity,
  BRAIN,
  transcriptOf,
  wasDelivered,
} from './antigravityHistory';
import { pathsOf } from '../edits';
import { newPicturesIn, picturesIn } from '../image/mentions';
import { describeCall, hasBadExit, outputOf, taskNameOf, toQuestions } from './antigravityItems';
import { AntigravityRequests } from './antigravityRequests';
import { registeredServers, UnreadableServers } from './antigravityServers';
import { AntigravitySettings } from './antigravitySettings';
import { environmentOf, toAsked, TRUST_GUIDE, whyNoTrust } from './antigravityTrust';
import { GuardWatch } from './antigravityWatch';
import { findCommand, missingReason, tellHandOff } from './command';
import { list, record, text, type Raw } from './raw';
import { Rpc, type Connect } from './rpc';
import { APPROVE, REPLY_WAIT_MS, STILL_WORKING, STOP_WAIT_MS, UNGUARDED } from './speaking';
import { spentIn } from './antigravityUsage';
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
  /** CLIが、会話ごとのファイルを置く場所。無ければ、CLIの決まった場所。 */
  brain?: string;
  /** 利用者がCLIに登録したMCPサーバーの名前。確かめられなければ、UnreadableServersを投げる。 */
  registered?(cwd: string): ReadonlySet<string>;
}

/** CLIが付ける題を待つ長さ。短い応答では、題のほうが後に届く。 */
const TITLE_WAIT_MS = 15_000;
const planRequest = (cwd: string, guardFolder: string): string =>
  `計画モードでの決まり:\n${PLAN_GUIDE}\n\n調べるのにコマンドは要らない。ファイルを読む道具だけで調べ、計画は必ずimplementation_plan.mdに書き、承認を待つ。コマンドを断られても、計画は出す。\n作業場所は ${cwd} だけ。${guardFolder} は計画中の見張りの設定で、作業とは関係ないので見ない。`;
const PLAN_REMINDER =
  '計画がまだ届いていない。コマンドを使わず、分かっている範囲でimplementation_plan.mdに計画を書いて、承認を待って。';

/** 1つの発言の間に、書き直しを頼む回数の上限。 */
const MAX_REWRITES = 3;

export function antigravityProvider(options: AntigravityOptions): AgentProvider {
  return {
    id: 'antigravity',
    canHandOff: process.platform !== 'win32',
    hasUsageBeforeEnd: true,
    blocked: () => missingReason(options.command()),
    trustBlocked: () => whyNoTrust(),
    start: (start) => new AntigravitySession(start, options),
    catalog: (cwd) => catalogAntigravity(options, cwd),
    usage: (cwd) => usageAntigravity(options, cwd),
    wasDelivered: ({ ref, marker }) => wasDelivered(ref, marker),
    listPast: (folders) => listAntigravity(options, folders),
    readPast: (past) => readAntigravity(options, past),
    ask: (query) => askAntigravity(options, query),
  };
}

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
  /** 前の応答の終わりより後に届いた文。作った画像の場所は、この中にだけ書いてある。 */
  private said = '';
  private saidId = '';
  /** 作った画像を、最後に探した時刻。 */
  private lookedAt = Date.now();
  /** 出した画像の場所。 */
  private readonly shown = new Set<string>();
  /** 下位のエージェントを始めたことがあるか。次の応答の間に画像を作り終えることもあるので、戻さない。 */
  private hasSpawned = false;
  /** 途中へ伝えて、まだ読まれていない指示と、伝えたときに届いていた文の番号。 */
  private readonly told = new Map<string, string>();
  /** 会話を開く間は、過去のやり取りが流れてくる。 */
  private isOpening = true;
  private isInterrupting = false;
  /** 会話を開き終わるのを待っている発言があるか。 */
  private isUnsent = false;
  /** 会話を要約して縮めるよう頼んだか。 */
  private isCompacting = false;
  private planPath: string | undefined;
  /** 断った操作があるか。断ると、計画を出さずに終わることがある。 */
  private hasRefused = false;
  /** 計画を出すように促したか。1つの発言につき1回だけにする。 */
  private hasReminded = false;
  /** 審査が断った操作の、書き直し方。応答の終わりに、次の発言として送る。 */
  private rewrite: string | undefined;
  private rewrites = 0;
  /** 「確認を省く」の決まりを、開いた会話へ伝えたか。 */
  private isGuided = false;
  private questions: Question[] | undefined;
  private questionCall = '';
  /** 作業が終わり、質問を画面に出して答えを待っているか。 */
  private isAsking = false;
  /** 届いた道具の番号と、始まった発言。次の発言が始まった後にも、終わったという知らせが届くことがある。 */
  private readonly known = new Map<string, number>();
  /** 終わっていない道具。裏のコマンドは、本文の後も残る。 */
  private readonly working = new Map<string, BackgroundTask>();
  /**
   * 下位のエージェントか予約を使って、まだ応答がふつうに終わっていないか。どちらも、終わったという知らせが届かない。
   * CLIは、どちらも終わるまで応答を閉じない（1.5.15から）。閉じた後に残る繰り返しの予約は、終わっていない道具として残る。
   */
  private hasUntrackable = false;
  /** CLIが付けた題と、それを待っている相手。 */
  private named = '';
  private onNamed: () => void = () => undefined;
  /** 頼まれたモデルと深さ。無ければ、CLIの設定のまま。 */
  private choice: Choice | undefined;
  private readonly watch: GuardWatch;
  private readonly settings: AntigravitySettings;
  private readonly requests: AntigravityRequests;

  constructor(
    private readonly start: AgentStart,
    private readonly options: AntigravityOptions,
  ) {
    this.mode = start.mode;
    this.ref = start.resume;
    this.watch = new GuardWatch(options.guard.folder, {
      ref: () => this.ref,
      mode: () => this.mode,
      fail: (error) => this.fail(error),
    });
    this.settings = new AntigravitySettings(start);
    this.requests = new AntigravityRequests(start, {
      rpc: () => this.rpc,
      run: () => this.run,
      mode: () => this.mode,
      isRefusing: () => this.isInterrupting || this.watch.isFrozen,
      artifacts: () => this.watch.artifacts,
      ref: () => this.ref,
      rewrite: (reason) => this.addRewrite(reason),
    });
    this.opened = this.open();
  }

  hasUnread(): boolean {
    return this.isUnsent;
  }

  send(message: string, mode: Mode, choice?: Choice, images: ImageFile[] = []): void {
    this.isInterrupting = false;
    this.isUnsent = true;
    this.watch.unfreeze();
    const isSame = JSON.stringify([mode, choice]) === JSON.stringify([this.mode, this.choice]);
    // 計画中の見張りと、「確認を省く」の囲いは、起動のときに決まる
    const isReopened =
      mode !== this.mode && [mode, this.mode].some((m) => m === 'plan' || m === 'trust');
    this.mode = mode;
    this.choice = choice;
    if (isReopened) {
      // 同じ会話を開き直す
      if (this.pid !== undefined) this.start.onLeave?.(this.pid);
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

  /** 並んだ操作を続けて断ることがあるので、直し方は全部残す。 */
  private addRewrite(reason: string): void {
    const before = this.rewrite?.split('\n') ?? [];
    this.rewrite = [...new Set([...before, reason])].join('\n');
  }

  /** CLIは、許可か質問の返事を待っている間は受け取らない。 */
  tell(id: string, message: string, images: ImageFile[] = []): boolean {
    if (this.asked === undefined || this.isAsking || this.requests.size > 0) return false;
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
    // 計画は作業の終わりに出るので、返事は次の発言として送る
    if (answer.kind === 'plan') return false;
    const sent = this.requests.answer(requestId, answer.allow);
    if (sent === undefined) return false;
    if (!answer.allow) this.hasRefused = true;
    return sent;
  }

  interrupt(): void {
    this.isInterrupting = true;
    if (this.isAsking) {
      this.clearQuestions();
      this.start.emit({ type: 'end', interrupted: true });
      return;
    }
    // 決まりにより、取り消すときは待っている要求にも応える
    this.requests.cancelAll();
    if (this.ref !== undefined) this.rpc.notify('session/cancel', { sessionId: this.ref });
  }

  freeze(): void {
    this.watch.freeze();
    // 見張りを通った後に許可を待っていた操作は、後から許可すると動く
    this.requests.rejectAll();
    // ツールの返事の前に中断すると、承認のツールも取り消される
    if (this.asked !== undefined) this.watch.waitFrozen(REPLY_WAIT_MS, () => this.halt());
    else this.halt();
  }
  /** 応答を止める。下位のエージェントと裏のコマンドも、一緒に止まる。 */
  private halt(): void {
    if (!this.watch.hasGuard()) {
      this.fail(new Error(UNGUARDED));
      return;
    }
    this.interrupt();
    this.watch.waitFrozen(STOP_WAIT_MS, () => {
      if (this.isWorking()) this.fail(new Error(STILL_WORKING));
    });
  }
  stop(): void {
    this.run += 1;
    this.watch.release();
    this.rpc.stop();
    this.watch.forget();
  }

  get pid(): number | undefined {
    return this.rpc.pid;
  }

  isWorking(): boolean {
    return this.asked !== undefined || this.working.size > 0;
  }
  backgroundCount(): number | undefined {
    return this.hasUntrackable ? undefined : this.working.size;
  }
  background(): readonly BackgroundTask[] {
    return [...this.working.values()];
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
    this.isGuided = false;
    this.requests.clear();
    this.working.clear();
    this.hasUntrackable = false;
    this.asked = undefined;
    this.told.clear();
    this.clearQuestions();
    writeHooks(this.options.guard, 'agent-sessions-plan');
    const isTrusting = this.mode === 'trust';
    this.rpc = new Rpc({
      command: findCommand(this.options.command()) ?? this.options.command(),
      args: ['acp', ...(isTrusting ? ['--sandbox'] : []), '--add-dir', this.options.guard.folder],
      cwd: this.start.cwd,
      environment: tellHandOff(
        isTrusting ? environmentOf(process.env) : process.env,
        this.start.willHandOff,
      ),
      ...(this.options.connect === undefined ? {} : { connect: this.options.connect }),
      onNotification: (method, params) => {
        if (!isCurrent() || this.isOpening || method !== 'session/update') return;
        this.onUpdate(record(params['update']));
      },
      onRequest: (id, method, params) => {
        if (isCurrent()) this.requests.onRequest(id, method, params);
      },
      onExit: ({ reason }) => {
        if (!isCurrent()) return;
        this.watch.endWatch();
        this.showPictures();
        this.start.emit({ type: 'failure', message: reason, fatal: true });
      },
    });
    return this.openSession(this.rpc).catch((error: unknown) => {
      if (isCurrent()) this.fail(error);
    });
  }

  private async openSession(rpc: Rpc): Promise<void> {
    await greetAntigravity(rpc);
    const place = { cwd: this.start.cwd, mcpServers: await this.ownServers() };
    const opened =
      this.ref === undefined
        ? await rpc.call('session/new', place)
        : await rpc.call('session/load', { ...place, sessionId: this.ref });
    const ref = this.ref ?? text(opened['sessionId']);
    this.ref = ref;
    this.watch.setGuard(ref);
    this.start.onSession(ref);
    this.settings.opened(opened);
    await this.applySettings(rpc);
    this.isOpening = false;
  }

  /** 会話間のツールと、都度起動のMCPサーバーの受け口。設定ファイルには書かず、会話を開くたびに渡す。 */
  private async ownServers(): Promise<Raw[]> {
    const { tools, servers } = this.start;
    const toServer = (name: string, { url, token }: { url: string; token: string }): Raw => {
      const headers = [{ name: 'Authorization', value: `Bearer ${token}` }];
      return { type: 'http', name, url, headers };
    };
    const made = tools === undefined ? [] : [toServer(tools.name, await tools.endpoint())];
    if (servers === undefined) return made;
    for (const name of this.onDemandNames(servers)) {
      made.push(toServer(name, await servers.endpoint(name)));
    }
    return made;
  }

  /** 都度起動にするサーバーの名前。同じ名前の登録は、agyが別に起動するので、登録のほうだけを使わせる。 */
  private onDemandNames(servers: ServerLink): readonly string[] {
    let registered: ReadonlySet<string>;
    try {
      registered = (this.options.registered ?? registeredServers)(this.start.cwd);
    } catch (error) {
      if (!(error instanceof UnreadableServers)) throw error;
      servers.tellOnce(
        `Antigravityの登録（${error.path}）を読めず、同じ名前のMCPサーバーがあるかを確かめられないので、都度起動のMCPサーバーを渡していない`,
      );
      return [];
    }
    const same = servers.names.filter((name) => registered.has(name));
    if (same.length > 0) {
      servers.tellOnce(
        `Antigravityの登録に同じ名前のMCPサーバー（${same.join('、')}）があるので、都度起動にしない。都度起動にするには、Antigravityの登録を消す`,
      );
    }
    return servers.names.filter((name) => !registered.has(name));
  }

  private applySettings(rpc: Rpc): Promise<void> {
    const { ref: sessionId, mode } = this;
    return this.settings.apply(rpc, { sessionId, mode, choice: () => this.choice });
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
      this.rewrites = 0;
    }
    this.rewrite = undefined;
    this.watch.watchGuard();
    const guide = planRequest(this.start.cwd, this.options.guard.folder);
    const command = commandOf(message);
    this.isCompacting = command?.name === 'compact';
    // `/`コマンドは、先頭に無いとただの文になる
    const needsGuide = this.mode === 'trust' && !this.isGuided && command === undefined;
    if (needsGuide) this.isGuided = true;
    await this.pass([
      ...(this.mode === 'plan' && isFirst ? [toTextPart(guide)] : []),
      ...(needsGuide ? [toTextPart(TRUST_GUIDE)] : []),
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
      // 途中へ伝えて分かれると、前の応えには量が付かず、後の応えに全部が入る（1.6.7）。中断しても付かない
      const models = spentIn(result);
      if (run === this.run && models.length > 0) this.start.emit({ type: 'spent', models });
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
      this.watch.endWatch();
      this.requests.clear();
      this.clearQuestions();
      this.showPictures();
      const reason = error instanceof Error ? error.message : String(error);
      this.start.emit({ type: 'failure', message: `Antigravity: ${reason}`, fatal: false });
    }
  }

  private onTurnEnd(stopReason: string): void {
    this.watch.endWatch();
    this.requests.withdrawAll();
    this.asked = undefined;
    const isInterrupted = stopReason === 'cancelled' || this.isInterrupting;
    // 中断したときは、読まれたか分からない
    if (!isInterrupted) for (const id of [...this.told.keys()]) this.onTold(id, true);
    this.told.clear();
    this.showPictures();
    // 中断すると裏のコマンドも止まるが、終わったという知らせは届かないことがある
    if (isInterrupted) this.working.clear();
    else if (stopReason === 'end_turn') this.hasUntrackable = false;
    if (!isInterrupted && this.isCompacting && stopReason === 'end_turn') {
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
    const { rewrite } = this;
    if (rewrite !== undefined && !isInterrupted && !this.watch.isFrozen) {
      if (this.rewrites >= MAX_REWRITES) {
        const message = `Antigravity: 断った操作を直さずに繰り返したので、続けるのをやめた（${rewrite}）`;
        this.start.emit({ type: 'failure', message, fatal: false });
        return;
      }
      this.rewrites += 1;
      void this.prompt(rewrite, false);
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

  /** 応答の途中で止めても、そこまでの文が指す画像は出す。 */
  beforeStop(): void {
    this.showPictures();
  }
  /**
   * この会話と下位のエージェントが作った画像を出す。応答の文が指す物と、前に探した後に増えた物を見る。
   * 同じ画像を2回出さないのは、会話の側が見る。文は信用せず、ほかの会話の画像は出さない。
   */
  private showPictures(): void {
    const { said, turn, run, ref, lookedAt, hasSpawned } = this;
    const { brain = BRAIN } = this.options;
    [this.said, this.lookedAt] = ['', Date.now()];
    if (ref === undefined) return;
    const told = picturesIn(said, brain);
    const lose = (reason: string): void => this.start.emit({ type: 'imageLost', reason });
    let folders = [join(brain, ref)];
    const isOwn = (path: string): boolean => folders.some((folder) => isInside(folder, path));
    if (hasSpawned || !told.paths.every(isOwn)) {
      try {
        folders = foldersOf(brain, ref);
      } catch (error) {
        lose(error instanceof Error ? error.message : String(error));
      }
    }
    const added = newPicturesIn(folders, lookedAt);
    const fresh = added.paths.filter((path) => !this.shown.has(path));
    [...new Set([...told.paths.filter(isOwn), ...fresh])].forEach((path, at) => {
      this.shown.add(path);
      const [id, title] = [`image:${run}:${turn}:${at}`, basename(path)];
      this.start.emit({ type: 'image', id, source: { path }, title });
    });
    const problem = told.problem ?? added.problem;
    if (problem !== undefined) lose(problem);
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
    this.showPictures();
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
        this.said += id === this.saidId ? part : `\n${part}`;
        this.saidId = id;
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
        const compactAt = compactAtOf(this.settings.model, limit.max);
        this.start.emit({ type: 'context', used, compactAt, ...limit });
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
    else if (!this.working.has(id)) {
      this.working.set(id, { id, kind: name, name: taskNameOf(name, args) });
    }
    // 応答を閉じた後の知らせでは立てない。次の応答が終わるまで、確かめられないままになる
    if (this.asked !== undefined && /subagent|schedule/.test(name)) this.hasUntrackable = true;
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
    if (this.mode === 'trust' && this.isMissed({ id, name, args, status }, isNew)) return;
    const isApproval =
      args['ServerName'] === this.start.tools?.name && args['ToolName'] === APPROVE;
    if (this.watch.isFrozen && isApproval && isDone) this.halt();
    const output = isDone ? outputOf(update) : '';
    if (name === 'invoke_subagent') {
      this.hasSpawned = true;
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

  /** 「確認を省く」権限で、審査を通らずに動いた道具があれば止める。 */
  private isMissed({ id, name, args, status }: Call, isNew: boolean): boolean {
    if (isNew && !this.watch.requireGuard()) return true;
    const { actions, doubt } = toAsked(name, args, new Set());
    const isHarmless =
      doubt === undefined && actions.every((each) => each.kind === 'tool' && each.isReading);
    if (status !== 'completed' || isHarmless || this.requests.isAllowed(id)) return false;
    this.fail(new Error(`道具を使う前の審査を通らずに動いた操作があるので、止めた: ${name}`));
    return true;
  }

  /** 計画中の道具を確かめる。経過に出さなくてよい物ならtrueを返す。 */
  private checkPlanning(call: Call & { isNew: boolean }): boolean {
    const { id, name, args, status, isNew } = call;
    if (isNew && !this.watch.requireGuard()) return true;
    const { artifacts } = this.watch;
    const isGuarded = guardCall(name, args, artifacts) !== undefined;
    if (isGuarded && status === 'failed') this.hasRefused = true;
    // フックが時間切れや異常で終わると、CLIは道具を通す
    if (isGuarded && status === 'completed' && !this.requests.isAllowed(id)) {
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
}
