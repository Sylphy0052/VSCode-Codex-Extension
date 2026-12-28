import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isEffortToken } from '../codex/modelCatalog';
import { isCodexModelFamily, resolveCodexModel } from '../codex/modelFamily';
import { killWithEscalation } from '../process/childProcess';
import { canWriteStdin, guardStdinErrors } from '../process/stdinSafety';
import {
  readClaudeTurnTokens,
  sumTokenCounts,
  tokenCount,
  tokenLogFields,
  uncachedInput,
  type TurnTokens,
  type TurnUsageRef,
} from '../provider/turnUsage';
import { consumeNdjson } from '../util/ndjson';
import {
  HeadlessSlotLock,
  priorityRank,
  type HeadlessPriority,
  type HeadlessSlot,
} from './headlessSlotLock';

export type { HeadlessPriority };

/**
 * ループの脇役（Evaluator / Advisor）をCLIのヘッドレス実行として1回だけ呼ぶ共通部。
 *
 * `goalEvaluatorProcess.ts`（issue #892）が持っていた起動処理を、Advisor（issue #957）が
 * 同じ条件で呼べるように切り出したもの。**呼び出しは毎回statelessな新規実行**で、
 * ツールを渡さず、利用者の設定（`CLAUDE.md`・hooks・skills）も読ませない。ここを緩めると
 * 脇役が自分で作業を始めたり、利用者側の口調規約でJSONを返さなくなったりする。
 */

/** 設定で選べるプロバイダの指定。`inherit`は会話しているCLIに合わせる。 */
export type HeadlessProviderSetting = 'inherit' | 'claude' | 'codex';

/** 実際に起動するCLI。 */
export type HeadlessProvider = 'claude' | 'codex';

/** `model: auto` のときにClaudeへ渡すモデル。速く安いものを既定にする。 */
export const AUTO_CLAUDE_MODEL = 'haiku';

/**
 * どちらのCLIで脇役を動かすか決める。
 *
 * 既定の`inherit`は会話しているプロバイダと同じCLIを使う。認証が済んでいる・レイテンシが
 * 小さい・プロバイダ差による挙動差が出ない、の3点による。別プロバイダで動かすことも
 * 選べるが、独立性の本質は「別のCLI」ではなく「別のcontext・別の役割・別のプロンプト」の
 * 方にあるため、既定にはしない。
 */
export function resolveHeadlessProvider(
  setting: HeadlessProviderSetting,
  host: HeadlessProvider,
): HeadlessProvider {
  return setting === 'inherit' ? host : setting;
}

/**
 * Claude CLIの起動引数（実測: claude 2.1.247）。
 *
 * - `--tools ""`: built-inツールを全て無効化する。helpの記載どおり空文字で全無効。
 * - `--setting-sources ""`: 利用者の`CLAUDE.md`・hooks・skillsを読ませない。**これが無いと
 *   判断が汚染される。** 実測では、リポジトリ直下でこれを付けずに呼ぶと、利用者側の
 *   口調規約やプロンプトインジェクション警戒の指示を被り、JSONを返さなかった。
 * - `--output-format json`: 応答本文を`result`フィールドで受け取る。
 * - `--effort <level>`: `effort`を渡したときだけ付ける（issue #1473。実測: claude 2.1.x、haikuでも受け付ける）。
 */
export function buildClaudeHeadlessArgs(model: string, effort = ''): string[] {
  const resolved = model === 'auto' || model === '' ? AUTO_CLAUDE_MODEL : model;
  return [
    '-p',
    '--tools',
    '',
    '--setting-sources',
    '',
    '--output-format',
    'json',
    '--model',
    resolved,
    ...effortArgs(effort, (value) => ['--effort', value]),
    // 裏処理のtranscriptを~/.claude/projects/へ残さない（週約590MB残っていた。Issue #1911）
    '--no-session-persistence',
  ];
}

/**
 * effortの指定を引数にする。空文字・引数として安全でない形は付けない（CLIの既定に任せる）。
 *
 * Codexには専用フラグが無いため`-c model_reasoning_effort=<値>`で渡す（`codex/types.ts`と同じ）。
 */
function effortArgs(effort: string, build: (value: string) => string[]): string[] {
  return effort !== '' && isEffortToken(effort) ? build(effort) : [];
}

/**
 * Codexが持てる能力のうち、脇役として明示的に禁止するもの（実測: codex-cli 0.148.0）。
 *
 * `--sandbox read-only`は**ローカルの書き込みを止めるだけ**で、読み取りもネットワークも
 * 止めない。実測では、この引数だけの状態でCodexが`/bin/bash -c`を起動し、作業ディレクトリ
 * の外の絶対パス・ホーム配下のファイル・環境変数のすべてを読めた。さらにシェルを止めても
 * `web__run`で外部サイトを取得でき、`mcp__codex_apps__*`（利用者のアカウントに繋がった
 * GitHub・Google Drive等）が生きていて、読み取りだけでなくファイル作成やPRのマージのような
 * 副作用を持つツールまで露出していた。これらはローカルのサンドボックスの管轄外であるため、
 * サンドボックスを固くしても防げない。
 *
 * 脇役に必要な能力はJSONを1つ書くことだけなので、能力は列挙して落とす。
 * 詳細な実測結果はissue #962に記録した。
 *
 * **守る不変条件**: Codexのヘッドレス実行は、ローカルのファイル読取・環境変数・外部
 * ネットワーク・連携アプリ（apps / plugins）のいずれにも到達できず、モデルへのプロンプトと
 * JSONの応答だけを行う。**Codex CLIを更新したときは、この文が成り立つかを実測で確かめる**
 * ——allowlistの機構が無い以上、新しい能力が既定で有効なまま追加されれば黙って露出が戻る。
 */
export const CODEX_DENIED_FEATURES = [
  // シェル経由の任意コマンド実行。これが最も広い読み取り経路。
  'shell_tool',
  'unified_exec',
  // 利用者のアカウントに繋がった外部アプリ。ローカルsandboxの外側で副作用を起こせる。
  'apps',
  'plugins',
  // ブラウザ操作。外部への到達と持ち出しの経路になる。
  'browser_use',
  'browser_use_external',
  'browser_use_full_cdp_access',
  'in_app_browser',
  'computer_use',
  // 判定には要らない生成・分岐系。露出を減らす目的で落とす。
  'image_generation',
  'multi_agent',
  'view_image',
  // 上記を落としても、code modeが残っているとツール呼び出しの受け皿として機能する。
  'code_mode_host',
] as const;

/**
 * フラグでは落とせない能力を設定値で塞ぐ。
 *
 * - `tools.web_search=false`: 検索経由の外部到達を止める。
 * - `shell_environment_policy.inherit=none`: シェルを無効化していても残す。将来別のツールが
 *   環境変数を参照する経路への備えであり、冗長ではない。
 */
export const CODEX_CONFIG_OVERRIDES = [
  'tools.web_search=false',
  'shell_environment_policy.inherit=none',
] as const;

/**
 * Codex CLIの起動引数（実測: codex-cli 0.148.0）。
 *
 * - `--sandbox read-only`: ローカルへの書き込みを塞ぐ。**読み取りは止まらない**ため、
 *   これ単体を隔離の根拠にしない（`CODEX_DENIED_FEATURES`を参照）。
 * - `--json`: ターン終了イベントの利用量を読む。
 * - `--ephemeral`: セッションファイルを残さない。毎回statelessという方針と一致する。
 * - `--ignore-user-config`: Claudeの`--setting-sources ""`に相当する汚染対策。
 * - `--skip-git-repo-check`: リポジトリの外でも走らせられるようにする。
 * - `--disable <feature>`: 脇役に不要な能力を明示的に落とす。
 * - `-o <file>`: 最終メッセージだけをファイルへ書かせる。標準出力には進捗も混ざるため、
 *   本文の取り出しをファイル経由にする。
 *
 * 禁止の列挙はCLIの更新に弱い。allowlistの機構が無い以上、**Codex CLIを上げたときは
 * 露出するツール一覧を測り直し、許可していない新しい能力が増えていないか確認する**
 * 必要がある（issue #962の受入基準）。
 */
export function buildCodexHeadlessArgs(model: string, outputFile: string, effort = ''): string[] {
  const modelArgs = model === 'auto' || model === '' ? [] : ['-m', model];
  const denyArgs = CODEX_DENIED_FEATURES.flatMap((feature) => ['--disable', feature]);
  const configArgs = CODEX_CONFIG_OVERRIDES.flatMap((override) => ['-c', override]);
  return [
    'exec',
    '--sandbox',
    'read-only',
    '--ephemeral',
    '--ignore-user-config',
    '--skip-git-repo-check',
    '--json',
    ...denyArgs,
    ...configArgs,
    ...modelArgs,
    ...effortArgs(effort, (value) => ['-c', `model_reasoning_effort=${value}`]),
    '-o',
    outputFile,
  ];
}

/** 会話の推論先。`local`はローカルのLLM（Issue #2422）。 */
export type ConversationInference = 'cloud' | 'local';

export interface HeadlessCliDeps {
  provider: HeadlessProvider;
  /**
   * プロンプトの元になった会話の推論先。`local`なら会話の内容を外部モデルへ送らないため、
   * 起動せずに断る。必須なのは、渡し忘れを型検査で見つけるため（Issue #2422）。
   */
  conversationInference: ConversationInference;
  executable: string;
  model: string;
  timeoutMs: number;
  /** 推論の強さ（`low`など）。省略・空文字ならCLIの既定に任せる（issue #1473）。 */
  effort?: string;
  /**
   * `codex exec`の子プロセスの環境。起動のたびに評価する。`undefined`を返すと従来どおり継承する
   * （設定`codexHome`を効かせるため。Issue #2427）。
   */
  codexEnv?: () => NodeJS.ProcessEnv | undefined;
  /** 失敗の記録先。判断そのものは呼び出し側で安全側へ倒すため、ここでは記録だけ行う。 */
  logWarn?: (message: string) => void;
  /**
   * 呼び出し側が実行を打ち切るための合図（issue #1009）。
   *
   * 脇役（Evaluator / Advisor）の応答を待っている間にループが止められると、それまでは
   * `timeoutMs`（Advisorの既定は120秒）ぶんプロセスが居座り続けていた。結果は世代の
   * 判定で捨てられるため害は無いが、止めたはずのものが走り続けるのは費用の面でも
   * 説明の面でも良くない。**abortされた実行の結果は使われない前提**で、その場で回収する。
   */
  signal?: AbortSignal;
  /**
   * CLIを起動する前に限って要求を取り下げる合図（Issue #2330）。
   *
   * 順番待ちの間と、`human`の要求へ実行枠を譲って待ち直す間に効き、`superseded: true`の失敗で
   * 返す。起動済みのCLIは止めず、応答もそのまま返す（消費した分の結果と利用量を残すため）。
   */
  cancelBeforeLaunch?: AbortSignal;
  /**
   * 呼び出し元の種類（例: `Reflexの判定`・`advisor`）。呼び出し元ごとの回数と所要時間をログに残す
   * のに使う（Issue #1807）。省略時は`unknown`。
   */
  kind?: string;
  /** 呼び出し時にターンとの対応が確定している場合だけ渡す。 */
  turnUsageRef?: TurnUsageRef | undefined;
  /**
   * 同じ値を持つ要求が順番待ちに溜まったら、古いものを捨てて最新だけを実行する（Issue #1807）。
   * 捨てた要求は`superseded: true`の失敗で返す。省略時はまとめない。
   */
  coalesceKey?: string;
  /**
   * 同じ入力（CLI・モデル・effort・プロンプト）への成功した結果を、しばらく再利用してよい
   * （Issue #1807）。応答が入力だけで決まる呼び出し（Reflexの審査など）に限って渡す。応答本文を
   * 受け取り、再利用してよい応答（呼び出し側が読めるもの）なら`true`を返す。
   */
  cacheable?: (text: string) => boolean;
  /**
   * 順番待ちの優先度（Issue #1807・#2005）。省略は`background`。順番待ちはウィンドウ内でも
   * ウィンドウの間でも、高い段から先に回す。
   * - `human`: 人の操作を止めて待たせる呼び出し（skill選択）。実行中の`background`を打ち切って回す
   * - `stage`: 工程を止めて待たせる呼び出し（Reflexの判定など）。実行中の1本は打ち切らない
   * - `background`: それ以外の背景処理（分類・タブ名など）
   */
  priority?: HeadlessPriority;
}

/** 呼び出しが失敗した理由。応答が得られなかったときだけ使う。 */
export type HeadlessFailureReason = 'timeout' | 'process-error' | 'local-conversation';

/**
 * ヘッドレス実行の結果。
 *
 * 失敗を`undefined`の1値に潰さないのは、呼び出し側が「時間切れ」と「起動・終了の失敗」を
 * 人へ言い分けられるようにするため（issue #964）。判断そのものは呼び出し側の責務で、
 * ここでは何が起きたかだけを返す。
 */
export type HeadlessOutcome =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      readonly reason: HeadlessFailureReason;
      /**
       * 順番待ちの間に同じ`coalesceKey`の新しい要求が来たか、`cancelBeforeLaunch`で取り下げられて、
       * 実行せずに捨てた（Issue #1807・#2330）。
       * 理由は`process-error`にしてある。CLIの不調ではないため、呼び出し元は警告を残さない。
       */
      readonly superseded?: true;
    };

/**
 * プロンプトを1回だけ投げ、応答本文を返す。**失敗しても例外を投げず`undefined`を返す。**
 *
 * CLIが落ちた・タイムアウトした・何も返らなかったのいずれも`undefined`で、続けるか
 * 止めるかの判断は呼び出し側に委ねる。脇役の失敗でループ全体が壊れると、それまでの
 * 作業ごと失われる。
 *
 * 失敗の理由まで要るときは`runHeadlessPromptDetailed`を使う。
 */
export async function runHeadlessPrompt(
  deps: HeadlessCliDeps,
  prompt: string,
): Promise<string | undefined> {
  const outcome = await runHeadlessPromptDetailed(deps, prompt);
  return outcome.ok ? outcome.text : undefined;
}

/**
 * `runHeadlessPrompt`の、失敗の理由まで返す版。
 *
 * **例外は投げない。** 時間切れは`timeout`、起動できなかった・異常終了した・何も
 * 返らなかったは`process-error`にする。応答本文がJSONとして読めるかどうかは、その内容を
 * 知っている呼び出し側（Advisor・Evaluator）の判断であり、ここでは見ない。
 */
export async function runHeadlessPromptDetailed(
  deps: HeadlessCliDeps,
  prompt: string,
): Promise<HeadlessOutcome> {
  if (deps.conversationInference === 'local') {
    // ローカルの会話の内容は外部モデルへ送らない。キャッシュ参照・キュー投入より前で断る
    return { ok: false, reason: 'local-conversation' };
  }
  const kind = deps.kind ?? 'unknown';
  const usageRequest: UsageRequest = {
    id: randomUUID(),
    session: deps.turnUsageRef?.session ?? null,
    turn: deps.turnUsageRef?.turn ?? null,
  };
  const cacheKey = deps.cacheable === undefined ? undefined : headlessCacheKey(deps, prompt);
  const cached = cacheKey === undefined ? undefined : readCache(cacheKey);
  if (cached !== undefined) {
    recordCall(kind, 'cache', 0, 0);
    recordUsage(deps, usageRequest, 'cache', 0);
    return cached;
  }
  const outcome = await enqueue(deps, prompt, kind, usageRequest);
  if (
    cacheKey !== undefined &&
    outcome.ok &&
    outcome.text.length <= CACHE_MAX_TEXT_LENGTH &&
    deps.cacheable?.(outcome.text) === true
  ) {
    writeCache(cacheKey, outcome);
  }
  return outcome;
}

/**
 * 短命CLIを同時に1本までに絞る順番待ち（Issue #1807）。CLIは1回の起動でRSS 150〜190MB、起動時に
 * CPUを30%前後使うため、並べて起こさない。ウィンドウ内はこの順番待ちで、ウィンドウの間は
 * `HeadlessSlotLock`の実行枠で絞る（Issue #1912。枠は1つなので、上限も1のまま）。
 */
interface UsageRequest {
  readonly id: string;
  readonly session: string | null;
  readonly turn: string | null;
}

interface QueuedRequest {
  usageRequest: UsageRequest;
  deps: HeadlessCliDeps;
  prompt: string;
  kind: string;
  enqueuedAt: number;
  /** 人の要求に実行枠を譲って打ち切られた回数。上限を超えたら打ち切らず最後まで走らせる。 */
  preemptions: number;
  settle(outcome: HeadlessOutcome): void;
}

/** CLIを起動せずに捨てた要求の結果。 */
const SUPERSEDED_OUTCOME: HeadlessOutcome = {
  ok: false,
  reason: 'process-error',
  superseded: true,
};

const MAX_CONCURRENT_HEADLESS = 1;
const waiting: QueuedRequest[] = [];
let runningCount = 0;

function enqueue(
  deps: HeadlessCliDeps,
  prompt: string,
  kind: string,
  usageRequest: UsageRequest,
): Promise<HeadlessOutcome> {
  return new Promise((resolve) => {
    if (deps.signal?.aborted === true) {
      recordUsage(deps, usageRequest, 'aborted', 0);
      resolve({ ok: false, reason: 'process-error' });
      return;
    }
    if (deps.cancelBeforeLaunch?.aborted === true) {
      recordUsage(deps, usageRequest, 'coalesced', 0);
      resolve(SUPERSEDED_OUTCOME);
      return;
    }
    const onAbort = (): void => {
      const index = waiting.indexOf(request);
      if (index >= 0) {
        waiting.splice(index, 1);
        recordUsage(deps, usageRequest, 'aborted', elapsedMs(request.enqueuedAt));
        request.settle({ ok: false, reason: 'process-error' });
        // 待ち印を外すため。高い段の待ちが消えたら、他のウィンドウへすぐ知らせる
        drain();
      }
    };
    const onCancel = (): void => {
      const index = waiting.indexOf(request);
      if (index >= 0) {
        waiting.splice(index, 1);
        settleSuperseded(request);
        drain();
      }
    };
    const request: QueuedRequest = {
      usageRequest,
      deps,
      prompt,
      kind,
      enqueuedAt: performance.now(),
      preemptions: 0,
      settle: (outcome) => {
        deps.signal?.removeEventListener('abort', onAbort);
        deps.cancelBeforeLaunch?.removeEventListener('abort', onCancel);
        resolve(outcome);
      },
    };
    if (deps.coalesceKey !== undefined) {
      const index = waiting.findIndex((r) => r.deps.coalesceKey === deps.coalesceKey);
      if (index >= 0) {
        const [old] = waiting.splice(index, 1);
        if (old !== undefined) {
          settleSuperseded(old);
        }
      }
    }
    deps.signal?.addEventListener('abort', onAbort, { once: true });
    deps.cancelBeforeLaunch?.addEventListener('abort', onCancel, { once: true });
    insertWaiting(request, false);
    drain();
  });
}

/** 順番待ちから外した要求を、起動せずに捨てたものとして記録して返す。 */
function settleSuperseded(request: QueuedRequest): void {
  const waitMs = elapsedMs(request.enqueuedAt);
  recordCall(request.kind, 'coalesced', waitMs, 0);
  recordUsage(request.deps, request.usageRequest, 'coalesced', waitMs);
  request.settle(SUPERSEDED_OUTCOME);
}

/**
 * 優先度の順に順番待ちへ入れる。同じ段どうしは来た順。`front`なら同じ段の先頭へ入れる
 * （打ち切られて戻す要求が、後から来た同じ段に追い越されないようにする）。
 */
function insertWaiting(request: QueuedRequest, front: boolean): void {
  const rank = priorityRank(request.deps.priority);
  const index = waiting.findIndex((r) => {
    const other = priorityRank(r.deps.priority);
    return front ? other <= rank : other < rank;
  });
  waiting.splice(index < 0 ? waiting.length : index, 0, request);
}

/** 順番待ちの先頭の段。待ちが無ければ`-1`。 */
function waitingTopRank(): number {
  return waiting.length === 0 ? -1 : priorityRank(waiting[0]?.deps.priority);
}

/** ウィンドウ間の実行枠。未設定（テスト・共有先なし）ならウィンドウ内の順番待ちだけで絞る。 */
let slotLock: HeadlessSlotLock | undefined;
/** 実行枠を取りに行っている最中か。取りに行くのは同時に1回まで。 */
let acquiring = false;
/** 他のウィンドウが枠を持っていたときに、取り直すまでの間隔。 */
const SLOT_RETRY_MS = 250;
/**
 * 自分が枠を手放した後、次を取りに行くまでの間隔。手放してすぐ取り直すと、ポーリングで待つ
 * 他のウィンドウが解放の瞬間を拾えず、待ちが残る限り同じウィンドウが枠を取り続ける。
 * `SLOT_RETRY_MS`より長くして、待っている他のウィンドウへ順番を回す。
 */
const SLOT_HANDOFF_MS = 600;
/** この時刻までは、新しい要求が来ても枠を取りに行かない（`SLOT_HANDOFF_MS`）。 */
let handoffUntil = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleDrain(delayMs: number): void {
  if (retryTimer !== undefined) {
    return;
  }
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    drain();
  }, delayMs);
  retryTimer.unref?.();
}

/**
 * 短命CLIの実行枠をウィンドウの間で共有する（拡張の起動時に1回）。`dir`は
 * `ExtensionContext.globalStorageUri.fsPath`を渡す。`undefined`で解除する。
 */
export function configureHeadlessCliSharedDir(
  dir: string | undefined,
  logWarn?: (message: string) => void,
): void {
  // 作り直すと識別子が変わり、旧い待ち印が自分自身を止める。先に消しておく
  void slotLock?.setWanted(-1);
  slotLock = dir === undefined ? undefined : new HeadlessSlotLock(dir, logWarn);
}

function drain(): void {
  // 高い段の要求を待たせていることを、他のウィンドウへ知らせる（Issue #2005）
  void slotLock?.setWanted(waitingTopRank());
  if (slotLock === undefined) {
    while (runningCount < MAX_CONCURRENT_HEADLESS && waiting.length > 0) {
      startNext(undefined);
    }
    return;
  }
  if (acquiring || runningCount >= MAX_CONCURRENT_HEADLESS || waiting.length === 0) {
    return;
  }
  const handoffLeft = handoffUntil - Date.now();
  if (handoffLeft > 0) {
    // 手放した直後は、待っている他のウィンドウへ順番を回す
    scheduleDrain(handoffLeft);
    return;
  }
  acquiring = true;
  void slotLock
    .tryAcquire(waiting[0]?.deps.priority)
    .catch(() => undefined)
    .then((slot) => {
      acquiring = false;
      if (slot === undefined) {
        // 他のウィンドウが実行中。時間をおいて取り直す
        scheduleDrain(SLOT_RETRY_MS);
        return;
      }
      if (!startNext(slot)) {
        // 枠を取っている間に、待っていた要求が打ち切られた
        void slot.release();
      }
      drain();
    });
}

/**
 * 人の要求に実行枠を譲るため、実行中の背景処理を打ち切るかを確かめる間隔（Issue #2005）。
 * 待ち印のmtimeを更新し直す間隔も兼ねる。
 */
const PREEMPT_POLL_MS = 500;
/** 1つの要求を打ち切る回数の上限。人の要求が続いても、背景処理が飢えないようにする。 */
const MAX_PREEMPTIONS = 2;

/** 実行中の背景処理の`request`を譲るべきか。このウィンドウか他のウィンドウが人の要求を待たせているとき。 */
async function shouldYield(request: QueuedRequest): Promise<boolean> {
  const rank = priorityRank(request.deps.priority);
  if (rank > priorityRank('background') || request.preemptions >= MAX_PREEMPTIONS) {
    return false;
  }
  const human = priorityRank('human');
  if (waiting.some((r) => priorityRank(r.deps.priority) >= human)) {
    return true;
  }
  return (await slotLock?.hasHigherWaiter(priorityRank('stage'))) === true;
}

/** 順番待ちの先頭を起こす。待ちが空なら`false`。`slot`は実行が終わったら返す。 */
function startNext(slot: HeadlessSlot | undefined): boolean {
  const request = waiting.shift();
  if (request === undefined) {
    return false;
  }
  runningCount += 1;
  const startedAt = performance.now();
  const waitMs = Math.round(startedAt - request.enqueuedAt);
  const { deps, prompt } = request;
  // 人の要求に譲るときだけ打ち切る。呼び出し元が止めた場合とは区別する
  const yielding = new AbortController();
  const runDeps: HeadlessCliDeps = {
    ...deps,
    signal:
      deps.signal === undefined ? yielding.signal : AbortSignal.any([deps.signal, yielding.signal]),
  };
  let checking = false;
  const watcher = setInterval(() => {
    void slotLock?.setWanted(waitingTopRank());
    // fsが遅いときに確認を重ねない
    if (!yielding.signal.aborted && !checking) {
      checking = true;
      void shouldYield(request)
        .then((yes) => {
          if (yes) {
            yielding.abort();
          }
        })
        .finally(() => {
          checking = false;
        });
    }
  }, PREEMPT_POLL_MS);
  watcher.unref?.();
  const usage: ProcessUsage = { launched: false };
  // Codexは実行枠を取った後にも起動準備がある。準備中の取消しでは、取消し時点までを待ちとする。
  let abortedAt: number | undefined;
  const recordAbortTime = (): void => {
    abortedAt = performance.now();
  };
  runDeps.signal?.addEventListener('abort', recordAbortTime, { once: true });
  const run =
    deps.provider === 'claude'
      ? runClaude(runDeps, prompt, usage)
      : runCodex(runDeps, prompt, usage);
  void run
    .catch((): HeadlessOutcome => ({ ok: false, reason: 'process-error' }))
    .then((outcome) => {
      clearInterval(watcher);
      runDeps.signal?.removeEventListener('abort', recordAbortTime);
      // 打ち切る前に応答が揃っていれば、その結果を使う。取り下げられた要求は待ち行列へ戻さない
      const preempted =
        !outcome.ok &&
        outcome.superseded !== true &&
        yielding.signal.aborted &&
        deps.signal?.aborted !== true;
      const result = outcome.ok
        ? 'ok'
        : preempted
          ? 'preempted'
          : outcome.superseded === true
            ? 'coalesced'
            : outcome.reason;
      recordCall(request.kind, result, waitMs, elapsedMs(startedAt));
      recordUsage(
        deps,
        request.usageRequest,
        !outcome.ok && !preempted && deps.signal?.aborted === true ? 'aborted' : result,
        Math.round((usage.startedAt ?? abortedAt ?? performance.now()) - request.enqueuedAt),
        usage,
        request.preemptions > 0,
      );
      if (preempted) {
        requeuePreempted(request);
        return;
      }
      request.settle(outcome);
    })
    .finally(async () => {
      if (slot === undefined) {
        runningCount -= 1;
        drain();
        return;
      }
      // 手放し終えるまでは実行中として数え、その間の要求に枠を取りに行かせない
      await slot.release();
      // 人の要求が待っているなら、順番を回さず先に取らせる（Issue #2005）
      handoffUntil = waitingTopRank() >= priorityRank('human') ? 0 : Date.now() + SLOT_HANDOFF_MS;
      runningCount -= 1;
      drain();
    });
  return true;
}

/**
 * 打ち切られた要求を失敗にせず、順番待ちへ戻して後で取り直す（Issue #2005）。待っている間に
 * 同じ`coalesceKey`の新しい要求が来ているか、`cancelBeforeLaunch`で取り下げられていれば、
 * この要求は捨てる。
 */
function requeuePreempted(request: QueuedRequest): void {
  const key = request.deps.coalesceKey;
  if (
    request.deps.cancelBeforeLaunch?.aborted === true ||
    (key !== undefined && waiting.some((r) => r.deps.coalesceKey === key))
  ) {
    recordUsage(request.deps, request.usageRequest, 'coalesced', 0);
    request.settle(SUPERSEDED_OUTCOME);
    return;
  }
  request.preemptions += 1;
  // 打ち切るまでの待ちと実行は記録済み。次の記録の「待ち」は戻した時点から数える
  request.enqueuedAt = performance.now();
  insertWaiting(request, true);
}

/** 同じ入力への成功した結果を再利用する期間と件数の上限（Issue #1807）。 */
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX_ENTRIES = 64;
/** これを超える応答本文はキャッシュしない。対象はReflex系の短い応答だけ（Issue #1829）。 */
const CACHE_MAX_TEXT_LENGTH = 16_384;
const cache = new Map<string, { outcome: HeadlessOutcome; at: number }>();

function headlessCacheKey(deps: HeadlessCliDeps, prompt: string): string {
  return createHash('sha256')
    .update(JSON.stringify([deps.provider, deps.executable, deps.model, deps.effort ?? '', prompt]))
    .digest('hex');
}

function readCache(key: string): HeadlessOutcome | undefined {
  const hit = cache.get(key);
  if (hit === undefined) {
    return undefined;
  }
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key);
    return undefined;
  }
  return hit.outcome;
}

function writeCache(key: string, outcome: HeadlessOutcome): void {
  cache.delete(key);
  cache.set(key, { outcome, at: Date.now() });
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cache.delete(oldest);
  }
}

/** 呼び出し元ごとの回数（Issue #1807）。どの呼び出し元が短命CLIを多く起こしているかをログで追う。 */
const callCounts = new Map<string, number>();
let headlessLog: ((message: string) => void) | undefined;

/** 短命CLIの呼び出しの記録先を設定する（拡張の起動時に1回）。 */
export function configureHeadlessCliLog(log: ((message: string) => void) | undefined): void {
  headlessLog = log;
}

function recordCall(kind: string, result: string, waitMs: number, runMs: number): void {
  const count = (callCounts.get(kind) ?? 0) + 1;
  callCounts.set(kind, count);
  headlessLog?.(
    `[headless] ${kind}: ${result}（待ち ${String(waitMs)}ms / 実行 ${String(runMs)}ms / ` +
      `累計 ${String(count)}回 / 順番待ち ${String(waiting.length)}件）`,
  );
}

function elapsedMs(start: number): number {
  return Math.round(performance.now() - start);
}

interface ProcessUsage {
  startedAt?: number;
  runMs?: number;
  launched: boolean;
  tokens?: TurnTokens | undefined;
}

type UsageOutcome = 'ok' | 'cache' | 'coalesced' | 'aborted' | 'preempted' | HeadlessFailureReason;

function recordUsage(
  deps: HeadlessCliDeps,
  request: UsageRequest,
  outcome: UsageOutcome,
  waitMs: number,
  usage?: ProcessUsage,
  retry = false,
): void {
  const launched = usage?.launched === true;
  const interrupted = outcome === 'aborted' || outcome === 'preempted' || outcome === 'timeout';
  headlessLog?.(
    `[auxUsage] ${JSON.stringify({
      provider: deps.provider,
      purpose: deps.kind ?? 'unknown',
      outcome,
      request: request.id,
      session: request.session,
      turn: request.turn,
      waitMs,
      runMs: usage?.runMs ?? 0,
      launches: Number(launched),
      skipped: Number(
        outcome === 'cache' ||
          outcome === 'coalesced' ||
          (!launched && (outcome === 'aborted' || outcome === 'preempted')),
      ),
      interrupted: Number(launched && interrupted),
      retries: Number(retry),
      ...tokenLogFields(usage?.tokens),
    })}`,
  );
}

/** テスト用: 順番待ち・キャッシュ・回数を初期状態へ戻す。 */
let defaultCodexEnv: (() => NodeJS.ProcessEnv | undefined) | undefined;

/**
 * `codex exec`の既定の環境を設定する（拡張の起動時に1回）。呼び出し元が多いため、設定`codexHome`は
 * ここで一括して効かせる。`deps.codexEnv`があればそちらを優先する（Issue #2427）。
 */
export function configureHeadlessCliCodexEnv(
  env: (() => NodeJS.ProcessEnv | undefined) | undefined,
): void {
  defaultCodexEnv = env;
}

export function resetHeadlessCliStateForTest(): void {
  waiting.length = 0;
  runningCount = 0;
  handoffUntil = 0;
  acquiring = false;
  if (retryTimer !== undefined) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
  cache.clear();
  callCounts.clear();
}

async function runClaude(
  deps: HeadlessCliDeps,
  prompt: string,
  usage: ProcessUsage,
): Promise<HeadlessOutcome> {
  const result = await runProcess(
    deps.executable,
    buildClaudeHeadlessArgs(deps.model, deps.effort),
    prompt,
    deps.timeoutMs,
    usage,
    undefined,
    deps.signal,
  );
  const parsed = parseObject(result.stdout);
  usage.tokens = readClaudeTurnTokens(parsed?.['usage']);
  if (!result.ok) {
    // 打ち切りは利用者が止めた結果であり、CLIの不調ではない。警告として残さない
    if (deps.signal?.aborted !== true) {
      deps.logWarn?.('claudeのヘッドレス実行が応答しませんでした');
    }
    return { ok: false, reason: result.reason };
  }
  const body = claudeResultText(result.stdout, parsed);
  // `result`が空文字だった場合も「何も返らなかった」として扱う
  return body === undefined ? { ok: false, reason: 'process-error' } : { ok: true, text: body };
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    return asObject(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** `--output-format json` の応答から本文（`result`）だけを取り出す。 */
export function readClaudeResult(stdout: string): string | undefined {
  return claudeResultText(stdout, parseObject(stdout));
}

function claudeResultText(
  stdout: string,
  result: Record<string, unknown> | undefined,
): string | undefined {
  const text = result?.['result'];
  return typeof text === 'string' ? text : stdout.trim() === '' ? undefined : stdout;
}

function readCodexOutput(stdout: string): {
  text: string | undefined;
  tokens: TurnTokens | undefined;
} {
  const { values } = consumeNdjson(`${stdout}\n`);
  let text: string | undefined;
  let tokens: TurnTokens | undefined;
  let completed = false;
  for (const event of values) {
    if (event['type'] === 'item.completed') {
      const item = asObject(event['item']);
      if (item?.['type'] === 'agent_message' && typeof item['text'] === 'string') {
        text = item['text'];
      }
    } else if (event['type'] === 'turn.completed' && !completed) {
      completed = true;
      const fields = asObject(event['usage']);
      const input = tokenCount(fields?.['input_tokens']);
      const cacheRead = tokenCount(fields?.['cached_input_tokens']);
      const cacheWrite = tokenCount(fields?.['cache_write_input_tokens']);
      const output = tokenCount(fields?.['output_tokens']);
      // execは通知が無い場合にも0で埋めたusageを返す。全0では実測値と区別できない。
      if (
        [input, cacheRead, cacheWrite, output].some((count) => count !== undefined && count > 0)
      ) {
        tokens = {
          inputTokens: uncachedInput(input, cacheRead),
          totalInputTokens: input,
          cachedInputTokens: cacheRead,
          cacheWriteInputTokens: cacheWrite,
          outputTokens: output,
          totalTokens: sumTokenCounts(input, output),
        };
      }
    }
  }
  return { text, tokens };
}

async function runCodex(
  deps: HeadlessCliDeps,
  prompt: string,
  usage: ProcessUsage,
): Promise<HeadlessOutcome> {
  const dir = await mkdtemp(join(tmpdir(), 'loop-headless-'));
  const outputFile = join(dir, `${randomUUID()}.txt`);
  try {
    // 系統名は起動の直前に最新の版へ解決する（Issue #2923）
    const model = isCodexModelFamily(deps.model) ? await resolveCodexModel(deps.model) : deps.model;
    // 一時ディレクトリを作る間に取り下げられたら起動しない
    if (deps.cancelBeforeLaunch?.aborted === true) {
      return SUPERSEDED_OUTCOME;
    }
    // 空の一時ディレクトリで動かす。ツールは落としてあるが、作業ディレクトリを
    // 渡す理由が無い以上、渡さない側へ倒す（issue #962）
    const result = await runProcess(
      deps.executable,
      buildCodexHeadlessArgs(model, outputFile, deps.effort),
      prompt,
      deps.timeoutMs,
      usage,
      dir,
      deps.signal,
      (deps.codexEnv ?? defaultCodexEnv)?.(),
    );
    const parsed = readCodexOutput(result.stdout);
    usage.tokens = parsed.tokens;
    if (!result.ok) {
      if (deps.signal?.aborted !== true) {
        deps.logWarn?.('codexのヘッドレス実行が応答しませんでした');
      }
      return { ok: false, reason: result.reason };
    }
    const written = await readFile(outputFile, 'utf8').catch(() => '');
    return { ok: true, text: written.trim() === '' ? (parsed.text ?? '') : written };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

type ProcessResult =
  { ok: true; stdout: string } | { ok: false; reason: HeadlessFailureReason; stdout: string };

/**
 * プロンプトを標準入力から渡してCLIを1回だけ実行し、標準出力を返す。
 *
 * プロンプトには会話の抜粋（ファイル内容やコマンド出力）が含まれるため、引数ではなく
 * 標準入力で渡す。引数に載せるとプロセス一覧から他の利用者に読めてしまう。
 *
 * 応答が無いまま居座らせない。時間切れは`timeout`、起動失敗・異常終了は`process-error`。
 *
 * `cwd`を渡すと、その場所で起動する。省略すると拡張機能ホストの作業ディレクトリを継ぐ。
 */
function runProcess(
  executable: string,
  args: string[],
  stdin: string,
  timeoutMs: number,
  usage: ProcessUsage,
  cwd?: string,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    // 起動前に既に打ち切られていれば、プロセスを作らずに返す
    if (signal?.aborted === true) {
      resolve({ ok: false, reason: 'process-error', stdout: '' });
      return;
    }
    const launchedAt = performance.now();
    usage.startedAt = launchedAt;
    const proc = spawn(executable, args, {
      stdio: ['pipe', 'pipe', 'ignore'],
      ...(cwd === undefined ? {} : { cwd }),
      ...(env === undefined ? {} : { env }),
    });
    usage.launched = proc.pid !== undefined;
    let stdout = '';
    let settled = false;

    const finish = (value: ProcessResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (usage.launched) usage.runMs = elapsedMs(launchedAt);
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      // SIGTERMに応答しないプロセスも回収できるよう、共通処理へ寄せる
      killWithEscalation(proc);
      resolve(value);
    };
    const fail = (reason: HeadlessFailureReason): void => finish({ ok: false, reason, stdout });

    // 打ち切りは時間切れとは分けて`process-error`にする。時間切れなら設定を延ばす、が
    // 次の手になるが、打ち切りは利用者が止めただけで設定は関係ない
    const onAbort = (): void => fail('process-error');
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => fail('timeout'), timeoutMs);

    proc.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    proc.on('error', () => fail('process-error'));
    proc.on('close', (code) => {
      finish(code === 0 ? { ok: true, stdout } : { ok: false, reason: 'process-error', stdout });
    });

    // 起動後に相手が終了した状態への書き込みで飛ぶEPIPE等は、ここで捕まえないと
    // Nodeの未捕捉例外になる（design.md §14.31）
    guardStdinErrors(proc, () => fail('process-error'));
    if (canWriteStdin(proc)) {
      proc.stdin.end(stdin);
    }
  });
}
