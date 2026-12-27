import type { ChatItem } from '../appserver/chatState';
import type {
  ConversationInference,
  HeadlessCliDeps,
  HeadlessOutcome,
  HeadlessProvider,
} from '../loop/headlessCli';
import { runReflexJson } from '../reflex/reflexCli';
import type { MementoLike } from '../util/memento';
import { generationMarkOf, resolveGitBranch, stripGeneration } from './handoff';
import { CLASSIFIER_TIMEOUT_MS } from './handoffClassifier';
import {
  hasWorkUrl,
  resolveSessionRepository,
  sameSessionWorkTarget,
  sessionWorkTarget,
  type SessionWorkTarget,
} from './sessionWorkTarget';

/**
 * タブ名の自動付け直し（Issue #1426）。
 *
 * 会話をヘッドレスCLIに要約させ、名前の本体を `#<Issue> !<MR> <日本語slug>` にする。
 * 引き継ぎ先の名前（#1410）はhandoffプロンプトとcwdのブランチからしか材料を取らず、
 * ポインタ方式の引き継ぎでは何も取れなかった。会話そのものを材料にすれば、引き継ぎかどうかに
 * 関係なく同じ仕組みで名前を付けられる。
 */

/** slugの上限（コードポイント数）。超えて返ってきたら切る。 */
export const SLUG_MAX = 30;

/** 1件あたりの上限。長い発言をそのまま積むとプロンプトが膨らみ、要約も遅くなる。 */
const USER_MESSAGE_LIMIT = 600;
const ASSISTANT_MESSAGE_LIMIT = 800;

/**
 * 付け直しの契機になる語（Issue #1426）。
 *
 * 前後が英字でないことを単語境界とみなす。`\b` だと `MR102` のように番号が続く書き方を
 * 拾えず、`PRD` や `prompt` は英字が続くので除外したい。
 *
 * `Issue` は大文字小文字を区別しない。`MR` / `PR` は大文字で書かれたときか、直後に
 * `#` / `!` / 数字が続くときだけ拾う。大小を無視すると英文の敬称 `Mr.` でも反応する（Issue #1428）。
 */
const ISSUE_REFERENCE = /(?<![A-Za-z])issue(?![A-Za-z])/iu;
const UPPER_MR_PR_REFERENCE = /(?<![A-Za-z])(?:MR|PR)(?![A-Za-z])/u;
const NUMBERED_MR_PR_REFERENCE = /(?<![A-Za-z])(?:mr|pr)\s?[#!\d]/iu;

/** 1ターン分の発言。応答が複数に分かれていれば改行でつなぐ。 */
export interface AutoNameTurn {
  user: string;
  assistant: string;
}

/** 会話を、ユーザー発言を区切りにしたターンの並びにする。 */
export function splitTurns(items: readonly ChatItem[]): AutoNameTurn[] {
  const turns: AutoNameTurn[] = [];
  for (const item of items) {
    if (item.kind === 'userMessage' && item.text.trim() !== '') {
      turns.push({ user: item.text, assistant: '' });
      continue;
    }
    const current = turns.at(-1);
    if (current !== undefined && item.kind === 'agentMessage' && item.text.trim() !== '') {
      current.assistant =
        current.assistant === '' ? item.text : `${current.assistant}\n${item.text}`;
    }
  }
  return turns;
}

/** 発言に `Issue` / `MR` / `PR` の語が出ているか。 */
export function hasWorkReference(text: string): boolean {
  return (
    ISSUE_REFERENCE.test(text) ||
    UPPER_MR_PR_REFERENCE.test(text) ||
    NUMBERED_MR_PR_REFERENCE.test(text)
  );
}

/**
 * ターン完了時に付け直すか（Issue #1426の契機）。
 *
 * 最初のターンなら必ず付け直す。以降は、そのターンのユーザー発言か応答に `Issue` / `MR` /
 * `PR` の語か対象URLが出たときに絞る。
 */
export function shouldAutoName(items: readonly ChatItem[]): boolean {
  const turns = splitTurns(items);
  const latest = turns.at(-1);
  if (latest === undefined) {
    return false;
  }
  const text = `${latest.user}\n${latest.assistant}`;
  return turns.length === 1 || hasWorkReference(text) || hasWorkUrl(text);
}

/** 要約の材料。 */
export interface SessionAutoNameInput {
  items: readonly ChatItem[];
  /** 今の名前（接頭辞なし）。世代の印は材料から外し、付け直した名前へ残す。 */
  currentName: string | undefined;
  gitBranch: string | undefined;
}

/** CLIへ渡す材料。番号の検証にも同じ文字列を使う。 */
interface AutoNameMaterial {
  firstUser: string;
  firstAssistant: string;
  latest: AutoNameTurn | undefined;
  currentName: string | undefined;
  gitBranch: string | undefined;
}

function fold(text: string, limit: number): string {
  const single = text.replace(/\s+/gu, ' ').trim();
  return single.length <= limit ? single : `${single.slice(0, limit)}…`;
}

/** 先頭と末尾を残して真ん中を落とす。応答は結論が末尾に来やすい。 */
function foldEnds(text: string, limit: number): string {
  const single = text.replace(/\s+/gu, ' ').trim();
  if (single.length <= limit) {
    return single;
  }
  const head = Math.floor(limit / 2);
  return `${single.slice(0, head)}…（中略）…${single.slice(single.length - (limit - head))}`;
}

function buildMaterial(input: SessionAutoNameInput): AutoNameMaterial | undefined {
  const turns = splitTurns(input.items);
  const first = turns[0];
  if (first === undefined) {
    return undefined;
  }
  const last = turns.length > 1 ? turns.at(-1) : undefined;
  const current = input.currentName === undefined ? undefined : stripGeneration(input.currentName);
  return {
    firstUser: fold(first.user, USER_MESSAGE_LIMIT),
    firstAssistant: foldEnds(first.assistant, ASSISTANT_MESSAGE_LIMIT),
    latest:
      last === undefined
        ? undefined
        : {
            user: fold(last.user, USER_MESSAGE_LIMIT),
            assistant: foldEnds(last.assistant, ASSISTANT_MESSAGE_LIMIT),
          },
    currentName: current?.trim() === '' ? undefined : current?.trim(),
    gitBranch: input.gitBranch,
  };
}

/** 番号の検証に使う、CLIへ渡した材料の全文。 */
function materialText(material: AutoNameMaterial): string {
  return [
    material.firstUser,
    material.firstAssistant,
    material.latest?.user ?? '',
    material.latest?.assistant ?? '',
    material.currentName ?? '',
    material.gitBranch ?? '',
  ].join('\n');
}

function orNone(text: string): string {
  return text === '' ? '（無し）' : text;
}

/** 要約を頼むプロンプトを組み立てる。 */
function buildPrompt(material: AutoNameMaterial): string {
  const lines: string[] = [];
  lines.push(
    'あなたはコーディング支援の会話セッションに短い名前を付ける係です。下の会話から、作業の対象になっているIssue番号・GitLabのMR番号・GitHubのPR番号と、作業内容を表す日本語の短い名前（slug）を返してください。',
  );
  lines.push('');
  lines.push('会話の作業そのものは行わないでください。名前を付けるだけです。');
  lines.push('');
  lines.push('## 規則');
  lines.push('');
  lines.push(
    '- 番号は下の材料に書かれているものだけを使う。書かれていなければnullにする。推測で番号を作らない',
  );
  lines.push(
    '- 複数の番号が出てくるときは、いま作業の対象になっているものを選ぶ。直近のターンの話題を優先する',
  );
  lines.push('- GitLabのマージリクエストはmr、GitHubのプルリクエストはprに入れる');
  lines.push(
    '- slugは日本語で20字前後、30字以内。作業の中身が分かる名詞句にする（例: タブ名の自動付け直し）。番号・記号・「Issue」「MR」「PR」の語は含めない',
  );
  lines.push('- 今の名前が作業を正しく表していれば、同じ内容を返してよい');
  lines.push('');
  lines.push('## 材料');
  lines.push('');
  lines.push(`- 今の名前: ${material.currentName ?? '（無し）'}`);
  lines.push(`- gitブランチ: ${material.gitBranch ?? '不明'}`);
  lines.push('');
  lines.push('### 最初のユーザー発言');
  lines.push('');
  lines.push(orNone(material.firstUser));
  lines.push('');
  lines.push('### 最初の応答');
  lines.push('');
  lines.push(orNone(material.firstAssistant));
  if (material.latest !== undefined) {
    lines.push('');
    lines.push('### 直近のユーザー発言');
    lines.push('');
    lines.push(orNone(material.latest.user));
    lines.push('');
    lines.push('### 直近の応答');
    lines.push('');
    lines.push(orNone(material.latest.assistant));
  }
  lines.push('');
  lines.push('## 出力');
  lines.push('');
  lines.push(
    'JSONオブジェクトを1つだけ出力してください。前後に説明・コードブロックの記号・その他の文字を付けないこと。',
  );
  lines.push('');
  lines.push('{"issue": null, "mr": null, "pr": null, "slug": "<日本語の短い名前>"}');
  return lines.join('\n');
}

/** 要約の結果。番号は材料に現れたものだけが残る。 */
export interface SessionAutoNameResult {
  issue: number | undefined;
  mr: number | undefined;
  pr: number | undefined;
  slug: string;
}

/** slugを1行に畳み、`SLUG_MAX` 字（コードポイント単位）で切る。 */
export function truncateSlug(slug: string): string {
  const single = slug.replace(/\s+/gu, ' ').trim();
  return [...single].slice(0, SLUG_MAX).join('').trim();
}

/**
 * 番号を読む。正の整数で、かつ材料のテキストに数字の並びとして現れるものだけを受け付ける
 * （捏造の防止）。`12` は `123` の一部としては数えない。
 */
function readNumber(value: unknown, source: string): number | undefined {
  const number =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/u.test(value.trim())
        ? Number(value.trim())
        : undefined;
  if (number === undefined || !Number.isSafeInteger(number) || number <= 0) {
    return undefined;
  }
  return new RegExp(`(?<!\\d)${number}(?!\\d)`, 'u').test(source) ? number : undefined;
}

/**
 * CLIの応答を読む。JSONとして読めなければ `undefined`。
 *
 * `source` は材料の全文で、ここに現れない番号は捨てる。
 */
export function parseAutoNameResponse(
  raw: string,
  source: string,
): SessionAutoNameResult | undefined {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end < start) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const slug = record['slug'];
  return {
    issue: readNumber(record['issue'], source),
    mr: readNumber(record['mr'], source),
    pr: readNumber(record['pr'], source),
    slug: typeof slug === 'string' ? truncateSlug(slug) : '',
  };
}

/**
 * 名前を組み立てる。取れた要素だけを並べ、今の名前の世代の印 `(続きN)` を末尾に残す。
 * 番号もslugも無ければ `undefined`（付け直さない）。
 */
export function buildAutoSessionName(
  result: SessionAutoNameResult,
  currentName: string | undefined,
): string | undefined {
  const parts = [
    result.issue === undefined ? undefined : `#${result.issue}`,
    result.mr === undefined ? undefined : `!${result.mr}`,
    result.pr === undefined ? undefined : `PR#${result.pr}`,
    result.slug === '' ? undefined : result.slug,
  ].filter((part): part is string => part !== undefined);
  if (parts.length === 0) {
    return undefined;
  }
  const mark = generationMarkOf(currentName);
  return mark === undefined ? parts.join(' ') : `${parts.join(' ')} ${mark}`;
}

export interface SessionAutoNameDeps {
  /** 会話しているCLI。 */
  provider: HeadlessProvider;
  /** 会話の推論先。`local`なら外部モデルへ送らず断る（Issue #2422）。 */
  conversationInference: ConversationInference;
  executable: string;
  logWarn?: (message: string) => void;
  timeoutMs?: number;
  /** CLIを起動する前に限って要約を取り下げる合図（Issue #2330）。 */
  cancelBeforeLaunch?: AbortSignal;
  /** テストから差し替えるための口。既定は実際のヘッドレス実行。 */
  run?: ((deps: HeadlessCliDeps, prompt: string) => Promise<HeadlessOutcome>) | undefined;
}

/**
 * 会話を要約して新しい名前を返す。失敗したとき・材料が無いときは `undefined` で、理由は
 * `logWarn` へ出す。例外は投げない。
 */
export async function summarizeSessionName(
  deps: SessionAutoNameDeps,
  input: SessionAutoNameInput,
): Promise<string | undefined> {
  const material = buildMaterial(input);
  if (material === undefined) {
    return undefined;
  }
  const result = await runReflexJson(
    {
      provider: deps.provider,
      conversationInference: deps.conversationInference,
      executable: deps.executable,
      timeoutMs: deps.timeoutMs ?? CLASSIFIER_TIMEOUT_MS,
      priority: 'background',
      ...(deps.logWarn === undefined ? {} : { logWarn: deps.logWarn }),
      ...(deps.cancelBeforeLaunch === undefined
        ? {}
        : { cancelBeforeLaunch: deps.cancelBeforeLaunch }),
      ...(deps.run === undefined ? {} : { run: deps.run }),
    },
    buildPrompt(material),
    'タブ名の自動付け直し',
    (text) => parseAutoNameResponse(text, materialText(material)),
  );
  if (result === undefined) {
    return undefined;
  }
  const name = buildAutoSessionName(result, input.currentName);
  if (name === undefined) {
    deps.logWarn?.('タブ名の自動付け直しの応答に番号もslugもありませんでした');
  }
  return name;
}

interface SessionNameSuggestion {
  name: string;
  target: SessionWorkTarget | undefined;
  turnCount: number;
}

/** 進行中の要約。起動前なら`cancel`で取り下げられる。 */
interface PendingAutoName {
  readonly sessionId: string;
  readonly turnCount: number;
  readonly cancel: AbortController;
  /** リポジトリを調べ終えて、対象を比べられるか。 */
  isResolved: boolean;
  origin: Awaited<ReturnType<typeof resolveSessionRepository>>;
  target: SessionWorkTarget | undefined;
  /** 要約を始めた後に完了した最新のターンまでの会話。 */
  latestItems: readonly ChatItem[] | undefined;
}

/**
 * タブ名にリポジトリは含まれないため、保存できた名前と、その材料から特定できた対象を結び付ける。
 * 進行中の要約も持ち、不要になったら起動前に取り下げる（Issue #2330）。
 */
export class SessionAutoNameTarget {
  private saved: (SessionNameSuggestion & { sessionId: string }) | undefined;
  private pending: PendingAutoName | undefined;

  /**
   * 新しいターンが完了したときに呼ぶ。別の作業へ移っていれば、進行中の要約を起動前に取り下げる。
   * 同じ対象への追記と、対象を特定できない依頼では取り下げない（待ち順を失わせないため）。呼び出し側は、続けて必ず要約を
   * 頼み直す。
   */
  supersede(sessionId: string, items: readonly ChatItem[]): void {
    this.leaveSession(sessionId);
    if (this.pending !== undefined) {
      this.pending.latestItems = items;
      this.cancelIfRetargeted(this.pending);
    }
  }

  /** 会話が切り替わっていれば、前の会話の要約を起動前に取り下げる。識別子が未定の間は判断しない。 */
  leaveSession(currentSessionId: string | undefined): void {
    if (currentSessionId !== undefined && this.pending?.sessionId !== currentSessionId) {
      this.cancel();
    }
  }

  /** 進行中の要約を起動前に取り下げる。手動の改名とタブを閉じたときに呼ぶ。 */
  cancel(): void {
    this.pending?.cancel.abort();
  }

  private cancelIfRetargeted(pending: PendingAutoName): void {
    const { latestItems } = pending;
    if (!pending.isResolved || latestItems === undefined) {
      return;
    }
    let target = pending.target;
    for (const turn of splitTurns(latestItems).slice(pending.turnCount)) {
      const text = `${turn.user}\n${turn.assistant}`;
      // 番号にもURLにも触れないターンは、直前の作業の続きとみなす
      if (hasWorkReference(text) || hasWorkUrl(text)) {
        target = sessionWorkTarget(
          turn.user,
          turn.assistant,
          pending.origin,
          target,
          hasWorkReference,
        );
      }
    }
    // 対象を特定できないときは、同じ作業への追記かもしれないため取り下げない
    if (
      target !== undefined &&
      (pending.target === undefined || !sameSessionWorkTarget(pending.target, target))
    ) {
      pending.cancel.abort();
    }
  }

  async suggest(
    deps: SessionAutoNameDeps,
    input: Omit<SessionAutoNameInput, 'gitBranch'> & { sessionId: string; cwd: string | undefined },
  ): Promise<SessionNameSuggestion | undefined> {
    const turns = splitTurns(input.items);
    if (turns.length === 0) return undefined;
    const pending: PendingAutoName = {
      sessionId: input.sessionId,
      turnCount: turns.length,
      cancel: new AbortController(),
      isResolved: false,
      origin: undefined,
      target: undefined,
      latestItems: undefined,
    };
    this.pending = pending;
    try {
      return await this.suggestPending(deps, input, turns, pending);
    } finally {
      if (this.pending === pending) {
        this.pending = undefined;
      }
    }
  }

  private async suggestPending(
    deps: SessionAutoNameDeps,
    input: Omit<SessionAutoNameInput, 'gitBranch'> & { sessionId: string; cwd: string | undefined },
    turns: readonly AutoNameTurn[],
    pending: PendingAutoName,
  ): Promise<SessionNameSuggestion | undefined> {
    const latest = turns.at(-1);
    if (latest === undefined) return undefined;

    const saved =
      this.saved?.sessionId === input.sessionId && this.saved.name === input.currentName
        ? this.saved
        : undefined;
    const origin = await resolveSessionRepository(input.cwd);
    const target = sessionWorkTarget(
      latest.user,
      latest.assistant,
      origin,
      saved?.turnCount === turns.length - 1 ? saved.target : undefined,
      hasWorkReference,
    );
    if (
      turns.length > 1 &&
      saved?.target !== undefined &&
      target !== undefined &&
      sameSessionWorkTarget(saved.target, target)
    ) {
      saved.turnCount = turns.length;
      return undefined;
    }

    pending.origin = origin;
    pending.target = target;
    pending.isResolved = true;
    this.cancelIfRetargeted(pending);
    const gitBranch = await resolveGitBranch(input.cwd);
    // 取り下げた要約では名前が変わらない。保存済みの名前と対象は次の判定に使うため残す
    if (pending.cancel.signal.aborted) return undefined;

    const name = await summarizeSessionName(
      { ...deps, cancelBeforeLaunch: pending.cancel.signal },
      { items: input.items, currentName: input.currentName, gitBranch },
    );
    if (name === undefined && pending.cancel.signal.aborted) return undefined;
    this.saved = undefined;
    if (name === undefined) return undefined;

    // 番号を含まない名前や複数の番号を採った名前では、次回の省略を許可しない。
    const prefix = /^(#\d+|!\d+|PR#\d+)(?:\s+|$)/u;
    const match = prefix.exec(name);
    const expected =
      target === undefined
        ? undefined
        : `${{ issue: '#', pr: 'PR#', mr: '!' }[target.kind]}${target.number}`;
    return {
      name,
      target:
        match !== null && match[1] === expected && !prefix.test(name.slice(match[0].length))
          ? target
          : undefined,
      turnCount: turns.length,
    };
  }

  remember(sessionId: string, suggestion: SessionNameSuggestion): void {
    this.saved = { ...suggestion, sessionId };
  }
}

/**
 * 1セッションで同時に1本だけ走らせる（Issue #1426）。
 *
 * 実行中に次の契機が来たら、終わってから1回だけ走らせ直す。契機が何度来ても走らせ直しは
 * 1回にまとめる。走らせ直すときの材料は、その時点の会話から読み直す（`job` の責務）。
 */
export class SerialRerun {
  private running = false;
  private again = false;

  constructor(
    private readonly job: () => Promise<void>,
    /** `job` が例外を投げたときの報告先。投げても次の契機では走らせる。 */
    private readonly onError: (error: unknown) => void,
  ) {}

  request(): void {
    if (this.running) {
      this.again = true;
      return;
    }
    void this.drain();
  }

  private async drain(): Promise<void> {
    this.running = true;
    try {
      do {
        this.again = false;
        await this.job().catch(this.onError);
      } while (this.again);
    } finally {
      this.running = false;
    }
  }
}

/** `MementoLike`（実体は `context.globalState`）に保存するときのキー。 */
export const MANUALLY_NAMED_SESSIONS_KEY = 'agent.manuallyNamedSessions';

/**
 * 人が手で名前を変えたセッションの印（Issue #1426）。
 *
 * 印の付いたセッションは自動で付け直さない。再読み込み後も効かせるため `globalState` に
 * 持つ。キーは `pinKeyFor` と同じ `<provider>:<sessionId>`。
 */
export class ManuallyNamedSessionStore {
  constructor(private readonly memento: MementoLike) {}

  has(key: string): boolean {
    return this.memento.get<string[]>(MANUALLY_NAMED_SESSIONS_KEY, []).includes(key);
  }

  async add(key: string): Promise<void> {
    const current = this.memento.get<string[]>(MANUALLY_NAMED_SESSIONS_KEY, []);
    if (current.includes(key)) {
      return;
    }
    await this.memento.update(MANUALLY_NAMED_SESSIONS_KEY, [...current, key]);
  }
}

/**
 * 画面（`ChatViewManager` / `ClaudeChatViewManager`）へ渡す自動付け直しの口（Issue #1426）。
 * 渡さなければ自動付け直し自体をしない（テストで実際のCLIを起こさないため）。
 */
export interface SessionAutoNameHost {
  marks: ManuallyNamedSessionStore;
  /** テストから差し替えるための口。既定は実際のヘッドレス実行。 */
  run?: SessionAutoNameDeps['run'];
}
