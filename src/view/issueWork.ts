import type { ChatItem, ChatState } from '../appserver/chatState';
import {
  commandWordLists,
  detectForgeOperations,
  isLongOption,
  parseGitInvocation,
  programName,
} from '../orchestrator/forgeOperations';

/**
 * 会話が実行したコマンドから、Issueへの着手とmergeを拾う（Issue #2935）。
 *
 * 着手は、Issue番号つきのブランチ（`<type>/<番号>/<slug>`）を作るか、そのブランチへ切り替える・
 * 付け替えることを指す。Claude CodeのEnterWorktreeで既存のworktreeへ入ったときも含む。`cd`で入った
 * だけのときと、変数展開・エイリアス・スクリプト経由の操作は拾えない。
 */
export interface IssueWorkEvent {
  /** 根拠にした会話の項目のID。同じ操作を二度数えないために使う。 */
  itemId: string;
  kind: 'issueStart' | 'merge';
  /** `issueStart`のときのIssue番号。 */
  issue?: number;
}

export interface IssueWork {
  /** 履歴から開いただけで、このパネルではまだターンが動いていない。中身は過去の操作である。 */
  restored: boolean;
  events: readonly IssueWorkEvent[];
}

const ISSUE_BRANCH = /^(?:origin\/)?[a-z]+\/(\d{1,7})\//i;

function issueOfBranch(branch: string | undefined): number | undefined {
  const issue = Number(ISSUE_BRANCH.exec(branch ?? '')?.[1] ?? 0);
  return issue > 0 ? issue : undefined;
}

const isPositional = (arg: string): boolean => !arg.startsWith('-');

/** `-b <名前>`・`-b<名前>`・`--create=<名前>`のように、フラグの値に書いたブランチ名。 */
function branchOfFlag(
  args: readonly string[],
  letters: string,
  longOptions: readonly string[] = [],
): string | undefined {
  const short = new RegExp(`^-[A-Za-z]*?[${letters}](.*)$`);
  for (const [i, arg] of args.entries()) {
    const attached =
      short.exec(arg)?.[1] ??
      longOptions
        .filter((full) => arg === full || arg.startsWith(`${full}=`))
        .map((full) => arg.slice(full.length + 1))[0];
    if (attached !== undefined) return attached === '' ? args[i + 1] : attached;
  }
  return undefined;
}

const isDetach = (arg: string): boolean => arg === '-d' || isLongOption(arg, '--detach');
/** 拡張子で終わる語。`git checkout docs/12/a.md`は、切り替えではなくファイルの取り出しである。 */
const FILE_LIKE = /\.[A-Za-z]\w*$/;

/** `git branch`のうち、ブランチを作る・付け替える形で使うフラグ。ほかのフラグは一覧か削除である。 */
const BRANCH_WRITE_FLAG = /^(?:-[mMcCfqt]+|--(?:move|copy|force|quiet|track|no-track))$/;
const BRANCH_RENAME_FLAG = /^(?:-[fq]*[mMcC][fq]*|--(?:move|copy))$/;

/** `git`より後ろの語から、着手先のブランチ名を取る。着手でなければ`undefined`。 */
function startedBranch(words: readonly string[]): string | undefined {
  const { subcommand, args } = parseGitInvocation(words);
  const positional = args.filter(isPositional);
  switch (subcommand) {
    case 'checkout':
    case 'switch': {
      const created =
        subcommand === 'checkout'
          ? branchOfFlag(args, 'bB', ['--orphan'])
          : branchOfFlag(args, 'cC', ['--create', '--force-create', '--orphan']);
      if (created !== undefined) return created;
      // `--`や2つ目の語があれば、ブランチの切り替えではなくファイルの取り出し
      const target = positional.length === 1 ? positional[0] : undefined;
      return target === undefined ||
        args.includes('--') ||
        args.some(isDetach) ||
        (subcommand === 'checkout' && FILE_LIKE.test(target))
        ? undefined
        : target;
    }
    case 'branch':
      if (!args.every((arg) => isPositional(arg) || BRANCH_WRITE_FLAG.test(arg))) return undefined;
      return args.some((arg) => BRANCH_RENAME_FLAG.test(arg)) ? positional.at(-1) : positional[0];
    case 'worktree':
      return args[0] !== 'add' || args.some(isDetach)
        ? undefined
        : (branchOfFlag(args.slice(1), 'bB') ?? positional[2]);
    default:
      return undefined;
  }
}

const HEREDOC_MARK = /(?<![<\d])<<(-?)[ \t]*(['"]?)([A-Za-z_]\w*)\2/g;

/**
 * ヒアドキュメントの本文を除く。ファイルへ書く文章の中のコマンド例を、実行したものと取り違えないため。
 * 終わりの行が無い`<<`（算術のシフトなど）は、ヒアドキュメントと見なさない。
 */
function withoutHeredocs(command: string): string {
  if (!command.includes('<<')) return command;
  const lines = command.split('\n');
  const lastLineOf = new Map(lines.map((line, i) => [line, i] as const));
  const lastTabbedLineOf = new Map(lines.map((line, i) => [line.replace(/^\t+/, ''), i] as const));
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    kept.push(line);
    for (const [, dash, , word = ''] of line.matchAll(HEREDOC_MARK)) {
      const isEnd = (text: string) => (dash === '' ? text : text.replace(/^\t+/, '')) === word;
      if (((dash === '' ? lastLineOf : lastTabbedLineOf).get(word) ?? -1) <= i) continue;
      do i++;
      while (!isEnd(lines[i] as string));
    }
  }
  return kept.join('\n');
}

/** 引数を実行せずに表示・検索するだけのコマンド。 */
const TEXT_ONLY_PROGRAMS: ReadonlySet<string> = new Set(['echo', 'printf', 'grep', 'rg']);
/** mergeしない`pr merge`（使い方の表示と、自動mergeの取り消し）。 */
const NOT_MERGING = /^(?:--help|-h|--disable-auto)$/;

type ParsedWork = Omit<IssueWorkEvent, 'itemId'>;

/** コマンドの中の着手とmergeを、書かれた順に返す。 */
export function detectIssueWork(command: string): ParsedWork[] {
  return commandWordLists(withoutHeredocs(command)).flatMap((words): ParsedWork[] => {
    const at = words.findIndex((word) => /^(?:git|gh|glab)$/.test(programName(word)));
    if (at === -1 || TEXT_ONLY_PROGRAMS.has(programName(words[0] ?? ''))) return [];
    const args = words.slice(at + 1);
    if (programName(words[at] as string) === 'git') {
      const issue = issueOfBranch(startedBranch(args));
      return issue === undefined ? [] : [{ kind: 'issueStart', issue }];
    }
    const quoted = words.slice(at).map((word) => `'${word.replaceAll("'", `'\\''`)}'`);
    return !args.some((arg) => NOT_MERGING.test(arg)) &&
      detectForgeOperations(quoted.join(' ')).merge
      ? [{ kind: 'merge' }]
      : [];
  });
}

type WorkItem = Pick<ChatItem, 'id' | 'kind' | 'detail' | 'status' | 'text'>;

/** EnterWorktreeの結果に出る、入った先のブランチ名。 */
const ENTERED_BRANCH = /^(?:Entered|Created) worktree at .+? on branch [“"]([^”"\n]+)[”"]/;

const MAY_BE_WORK = /\b(?:git|gh|glab)\b/i;

/** 成功して終わったコマンドの結果。項目は作り直されるまで同じものなので、解析は1回で済ませる。 */
const parsedItems = new WeakMap<WorkItem, readonly IssueWorkEvent[]>();

function eventsOf(item: WorkItem): readonly IssueWorkEvent[] {
  const status = item.status?.trim();
  if (status !== 'completed' && status !== 'exit 0') {
    return [];
  }
  if (item.kind === 'mcpToolCall' && item.detail === 'EnterWorktree') {
    const issue = issueOfBranch(ENTERED_BRANCH.exec(item.text)?.[1]);
    return issue === undefined ? [] : [{ itemId: item.id, kind: 'issueStart', issue }];
  }
  if (item.kind !== 'commandExecution' || !MAY_BE_WORK.test(item.detail)) {
    return [];
  }
  const known = parsedItems.get(item);
  if (known !== undefined) return known;
  const events = detectIssueWork(item.detail).map((work) => ({ itemId: item.id, ...work }));
  parsedItems.set(item, events);
  return events;
}

/**
 * さかのぼるターンの数。着手の直後に次の発言が届いても、拾い落とさないよう1つ前まで見る。発言が
 * 増えるたびに（`STATE_POST_INTERVAL_MS`の間引きの後で）見直すので、2つ前より古い分は記録済みである。
 */
const TURNS_TO_SCAN = 2;

/** 直近のターンの着手とmergeを集める。同じ操作を何度も返すので、`itemId`で重複を除いて使う。 */
export function collectIssueWork(
  state: Pick<ChatState, 'busy' | 'turnCompletionSeq'> & { items: readonly WorkItem[] },
): IssueWork | undefined {
  const events: (readonly IssueWorkEvent[])[] = [];
  let turns = 0;
  for (let i = state.items.length - 1; i >= 0 && turns < TURNS_TO_SCAN; i--) {
    const item = state.items[i] as WorkItem;
    if (item.kind === 'userMessage') turns += 1;
    else events.push(eventsOf(item));
  }
  const flat = events.reverse().flat();
  return flat.length === 0
    ? undefined
    : { restored: !state.busy && state.turnCompletionSeq === 0, events: flat };
}
