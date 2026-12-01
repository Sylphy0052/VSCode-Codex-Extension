import {
  findOpenGate,
  gateTasksDependingOnExcluded,
  openStartConditionGate,
  refreshUnreadableStartConditionGate,
  START_CONDITION_DETAIL_SUFFIX,
} from './taskRunGates';
import {
  hasStarted,
  isTaskDone,
  isTaskOutOfScope,
  listTasks,
  type OrchestratedTask,
  type TaskRun,
} from './taskRunState';

/**
 * 着手条件（「データが溜まったら」など、満たすまで着手しないと決めた条件）の検出と、計画のタスクへの
 * 関門の立て方（Issue #2222）。
 *
 * 検出規則（行の途中の言及は対象外。コードブロックの中は読まない）:
 * - 行頭（字下げと太字の`**`・`__`を除く）が「着手条件:」（括弧の補足を挟んでもよい）のラベルの行。
 *   箇条書きの記号は除かない（起票の雛形の「用語」節にある`- 着手条件: …`という定義を拾わないため）。
 *   「着手条件を待つIssueは…」のような説明の文も拾わない（#1457の冒頭の段落に#2221・#2222が並ぶため）
 * - 見出し（`^#{1,6}\s`）の文が「着手条件」で始まる節。条件の文は見出しと、その下の最初の段落を1行にまとめる。
 *   「着手条件」を途中に含む見出し（例: 「runの範囲と着手条件を守らせる」）は対象外
 *
 * ロードマップの本文は、その子のIssue番号（`#N`）を含む行だけを見る。その行が上の規則に当たるか、
 * 「着手条件」で始まる見出しの節にあれば、その行（と直下の字下げした行）を条件の文にする。
 */

const KEYWORD = '着手条件';
const HEADING_PATTERN = /^#{1,6}\s+(.*)$/;
const FENCE_PATTERN = /^\s*(```|~~~)/;

interface BodyLine {
  text: string;
  /** 見出しの行なら見出しの文、でなければ`undefined`。 */
  heading: string | undefined;
  /** この行が属する節の見出しの文（最初の見出しより前は`undefined`）。 */
  section: string | undefined;
}

/** 本文を行に分け、コードブロックの中の行を除く。見出しと節を付ける。 */
function readLines(body: string): BodyLine[] {
  const lines: BodyLine[] = [];
  let inFence = false;
  let section: string | undefined;
  for (const text of body.split(/\r?\n/)) {
    if (FENCE_PATTERN.test(text)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    const heading = HEADING_PATTERN.exec(text)?.[1]?.trim();
    if (heading !== undefined) {
      section = heading;
    }
    lines.push({ text, heading, section });
  }
  return lines;
}

/** 行頭の字下げと、太字の記号を除いた文。 */
function leadingText(text: string): string {
  return text.trimStart().replace(/^(\*\*|__)/, '');
}

/**
 * 「着手条件: …」「着手条件（補足）: …」「**着手条件**: …」の形のラベルの行か。
 * 「着手条件を待つIssueは…」のような、着手条件について述べた文は対象外。
 */
const LABEL_LINE_PATTERN = new RegExp(`^${KEYWORD}(?:[（(][^）)]*[）)])?(?:\\*\\*|__)?\\s*[:：]`);

function startsWithKeyword(text: string): boolean {
  return LABEL_LINE_PATTERN.test(leadingText(text));
}

function oneLine(text: string): string {
  return text
    .replace(/\*\*|__/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 見出しの下の最初の段落（空行・次の見出しまで）。 */
function paragraphAfter(lines: readonly BodyLine[], headingIndex: number): string {
  const collected: string[] = [];
  for (const line of lines.slice(headingIndex + 1)) {
    if (line.heading !== undefined) {
      break;
    }
    if (line.text.trim() === '') {
      if (collected.length > 0) {
        break;
      }
      continue;
    }
    collected.push(line.text.trim());
  }
  return collected.join(' ');
}

/** Issueの本文から着手条件の文を取り出す（出現順）。無ければ空。 */
export function extractIssueStartConditions(body: string): string[] {
  const lines = readLines(body);
  const found: string[] = [];
  lines.forEach((line, i) => {
    if (line.heading !== undefined) {
      if (line.heading.startsWith(KEYWORD)) {
        const paragraph = paragraphAfter(lines, i);
        found.push(oneLine(paragraph === '' ? line.heading : `${line.heading}: ${paragraph}`));
      }
      return;
    }
    if (startsWithKeyword(line.text)) {
      found.push(oneLine(line.text));
    }
  });
  return found;
}

function indentOf(text: string): number {
  return text.length - text.trimStart().length;
}

/** `#N`への言及を含む行か（`#12`は`#123`に当たらない）。 */
function mentionsIssue(text: string, issueNumber: number): boolean {
  return new RegExp(`#${String(issueNumber)}(?!\\d)`).test(text);
}

/** 行の直下にある、より深く字下げした行（箇条書きの子）。 */
function childLines(lines: readonly BodyLine[], index: number): string[] {
  const base = indentOf(lines[index]?.text ?? '');
  const children: string[] = [];
  for (const line of lines.slice(index + 1)) {
    if (line.heading !== undefined || line.text.trim() === '' || indentOf(line.text) <= base) {
      break;
    }
    children.push(line.text.trim());
  }
  return children;
}

/** ロードマップの本文から、子Issue #Nの着手条件の文を取り出す（出現順）。無ければ空。 */
export function extractRoadmapStartConditions(body: string, issueNumber: number): string[] {
  const lines = readLines(body);
  const found: string[] = [];
  lines.forEach((line, i) => {
    if (line.heading !== undefined || !mentionsIssue(line.text, issueNumber)) {
      return;
    }
    const inSection = line.section?.startsWith(KEYWORD) === true;
    if (!inSection && !startsWithKeyword(line.text)) {
      return;
    }
    const text = oneLine([line.text.trim(), ...childLines(lines, i)].join(' '));
    found.push(inSection ? `${line.section ?? ''}: ${text}` : text);
  });
  return found;
}

/**
 * 1件のIssueの着手条件の確認結果。`conditions`は検出した条件の文、`unreadable`は本文を取得できなかった
 * 出所（取得できなければ関門を立てる側に倒す）。どちらも空なら関門は要らない。
 */
export interface StartConditionCheck {
  conditions: readonly string[];
  unreadable: readonly string[];
}

/** 試し直しても変わらない取得の失敗（originがforgeでない等。Issue #2233）。 */
export interface PermanentStartConditionReadFailure {
  readonly permanentFailure: true;
}

export const PERMANENT_START_CONDITION_READ_FAILURE: PermanentStartConditionReadFailure = {
  permanentFailure: true,
};

/**
 * Issueの本文・ロードマップの本文を取る口。取得できなければ`undefined`（試し直す）か
 * `PERMANENT_START_CONDITION_READ_FAILURE`（試し直さない）。
 */
export type StartConditionBodyReader = (
  issueNumber: number,
) => Promise<string | undefined | PermanentStartConditionReadFailure>;

/** 本文を同時に取りに行く数の上限（ロードマップの子が多いとき、forgeのCLIを一度に起動しすぎない）。 */
const READ_CONCURRENCY = 4;

async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * 本文の取得に失敗したとき、次に試すまでの間隔（Issue #2231）。再読み込みの直後は`gh`がまだ
 * 使えないなど一時的に失敗しうるため、間隔をあけて試し直してから「取得できなかった」と決める。
 */
export const START_CONDITION_READ_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000];

/** 本文の取得の試し直し（Issue #2231）。テストは`sleep`を差し替えて待たずに回す。 */
export interface StartConditionReadRetry {
  /** 失敗した後、次に試すまでの間隔。要素の数だけ試し直す。省略時は`START_CONDITION_READ_RETRY_DELAYS_MS`。 */
  delaysMs?: readonly number[];
  /** 待つ口。`signal`が中止されたら待たずに戻る。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 中止されたら、それ以上試し直さない（ウィンドウを閉じたとき。Issue #2233）。 */
  signal?: AbortSignal | undefined;
}

const realSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/**
 * 本文をまとめて読む。失敗した分（例外を含む）だけを、間隔をあけてまとめて読み直す巡回にする
 * （Issue #2233）。待ちの合計は件数によらず間隔の和で収まる。試し直しても変わらない失敗と、
 * 中止された後は試し直さない。読めなかった番号は結果に入れない。
 */
async function readBodies(
  read: StartConditionBodyReader,
  issueNumbers: readonly number[],
  retry: StartConditionReadRetry,
): Promise<ReadonlyMap<number, string>> {
  const delays = retry.delaysMs ?? START_CONDITION_READ_RETRY_DELAYS_MS;
  const sleep = retry.sleep ?? realSleep;
  const { signal } = retry;
  // `await`の間に中止されうるため、毎回読み直す（TypeScriptの絞り込みを持ち越さない）
  const aborted = (): boolean => signal?.aborted === true;
  const bodies = new Map<number, string>();
  let pending = issueNumbers;
  for (let round = 0; ; round += 1) {
    const outcomes = await mapLimited(pending, READ_CONCURRENCY, (n) =>
      read(n).catch((): undefined => undefined),
    );
    const retryable: number[] = [];
    pending.forEach((n, i) => {
      const outcome = outcomes[i];
      if (typeof outcome === 'string') {
        bodies.set(n, outcome);
      } else if (outcome === undefined) {
        retryable.push(n);
      }
    });
    const delay = delays[round];
    if (retryable.length === 0 || delay === undefined || aborted()) {
      return bodies;
    }
    await sleep(delay, signal);
    if (aborted()) {
      return bodies;
    }
    pending = retryable;
  }
}

/**
 * Issueごとに本文（とロードマップの本文の行）から着手条件を確かめる。渡したIssueすべての結果を返す
 * （条件が無いIssueは`conditions`と`unreadable`が空）。取得の失敗（例外を含む）は、間隔をあけて
 * 試し直し、使い切ってもまだ失敗したらそのIssueの`unreadable`に数える（Issue #2231）。試し直しは
 * 1回の確認ごとの巡回にする（Issue #2233）。
 */
export async function checkStartConditions(
  read: StartConditionBodyReader,
  issueNumbers: readonly number[],
  roadmapIssueNumber: number | undefined,
  retry: StartConditionReadRetry = {},
): Promise<ReadonlyMap<number, StartConditionCheck>> {
  const checks = new Map<number, StartConditionCheck>();
  const unique = [...new Set(issueNumbers)];
  if (unique.length === 0) {
    return checks;
  }
  const bodies = await readBodies(
    read,
    roadmapIssueNumber === undefined || unique.includes(roadmapIssueNumber)
      ? unique
      : [roadmapIssueNumber, ...unique],
    retry,
  );
  const roadmapBody = roadmapIssueNumber === undefined ? undefined : bodies.get(roadmapIssueNumber);
  unique.forEach((n) => {
    const body = bodies.get(n);
    const unreadable = [
      ...(body === undefined ? [`Issue #${String(n)}の本文`] : []),
      ...(roadmapIssueNumber !== undefined && roadmapBody === undefined
        ? [`ロードマップIssue #${String(roadmapIssueNumber)}の本文`]
        : []),
    ];
    const conditions = [
      ...(body === undefined ? [] : extractIssueStartConditions(body)),
      ...(roadmapBody === undefined ? [] : extractRoadmapStartConditions(roadmapBody, n)),
    ];
    checks.set(n, { conditions, unreadable });
  });
  return checks;
}

/**
 * 着手条件を確かめる対象のタスクか。runの範囲内で、未着手・未完了の既存Issueのタスク（ロードマップで
 * 完了済みを除く）。このrunで人が「満たした」と決着させたIssueと、関門が開いているタスクは除く。ただし
 * 本文を取得できずに立てた関門は、読み直すために対象にする（Issue #2226）。
 */
export function needsStartConditionCheck(run: TaskRun, task: OrchestratedTask): boolean {
  const issue = task.existingIssueNumber;
  const open = findOpenGate(task);
  return (
    issue !== undefined &&
    task.completedInRoadmap !== true &&
    !isTaskDone(task) &&
    !hasStarted(task) &&
    !isTaskOutOfScope(run, task) &&
    (open === undefined || open.startConditionUnreadable === true) &&
    !(run.startConditionsMet ?? []).includes(issue)
  );
}

function gateDetail(issueNumber: number, check: StartConditionCheck): string {
  // 取得の失敗は、長い条件の文の切り詰めで再試行の手段が落ちないように先頭へ置く
  const parts = [
    ...(check.unreadable.length === 0
      ? []
      : [
          `${check.unreadable.join('と')}を取得できず、着手条件を確かめられなかった` +
            '（一時的な失敗の可能性がある。Kanbanでrunを一時停止してから解くと読み直す）',
        ]),
    ...(check.conditions.length === 0
      ? []
      : [`Issue #${String(issueNumber)}の着手条件: ${check.conditions.join(' / ')}`]),
  ];
  if (parts.length === 0) {
    parts.push(`Issue #${String(issueNumber)}を読み直した結果、着手条件は見つからなかった`);
  }
  return `${parts.join('。')}。満たしていれば「満たした」、今回は着手しないなら${START_CONDITION_DETAIL_SUFFIX}`;
}

/**
 * 確かめた結果に従って、計画のタスクへ着手条件の関門を立てる（取り込み・`propose_plan`・範囲の置き換え）。
 * 着手条件で外したタスクに依存するタスクにも立てる（出し直しで依存を足した・作り直したタスクを含む）。
 * 状態の更新の直列の中で呼び、関門を立てるまでの間に工程が始まらないようにする。対象の判定は
 * `needsStartConditionCheck`で確かめ直す（問い合わせの間に状態が動いていても、着手済みのタスクには立てない）。
 */
export function openStartConditionGates(
  run: TaskRun,
  checks: ReadonlyMap<number, StartConditionCheck>,
  newId: () => string,
  now: Date,
): TaskRun {
  let next = run;
  for (const task of listTasks(run)) {
    const issue = task.existingIssueNumber;
    const check = issue === undefined ? undefined : checks.get(issue);
    if (issue === undefined || check === undefined || !needsStartConditionCheck(next, task)) {
      continue;
    }
    const input = { gateId: newId(), detail: gateDetail(issue, check) };
    const unreadable = check.unreadable.length > 0;
    if (findOpenGate(task) !== undefined) {
      next = refreshUnreadableStartConditionGate(next, task.taskId, { ...input, unreadable }, now);
    } else if (unreadable || check.conditions.length > 0) {
      next = openStartConditionGate(
        next,
        task.taskId,
        { ...input, issueNumber: issue, unreadable },
        now,
      );
    }
  }
  return gateTasksDependingOnExcluded(next, newId, now);
}
