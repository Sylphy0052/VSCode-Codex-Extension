import type { ChatItem, ChatState } from '../appserver/chatState';
import {
  commandWordLists,
  detectForgeOperations,
  hasShortFlag,
  isLongOption,
  parseGitInvocation,
  programName,
} from '../orchestrator/forgeOperations';

/**
 * 会話が実行したコマンドから、Issueへの着手とmergeを拾う（Issue #2935）。
 *
 * 着手は、Issue番号つきのブランチ（`<type>/<番号>/<slug>`）を作るか、そのブランチへ切り替える・
 * 付け替えることを指す。Claude CodeのEnterWorktreeで既存のworktreeへ入ったときも含む。変数展開・エイリアス・スクリプト経由の操作は見分けられない。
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

/** `-b <名前>`のように、フラグの次の語に書いたブランチ名。 */
function branchAfterFlag(
  args: readonly string[],
  letters: string,
  longOptions: readonly string[],
): string | undefined {
  const at = args.findIndex(
    (arg) => hasShortFlag(arg, letters) || longOptions.some((full) => arg === full),
  );
  return at === -1 ? undefined : args[at + 1];
}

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
      const created = branchAfterFlag(args, 'bBcC', ['--create', '--force-create', '--orphan']);
      if (created !== undefined) return created;
      // `--`や2つ目の語があれば、ブランチの切り替えではなくファイルの取り出し
      const isSwitch = !args.includes('--') && positional.length === 1;
      return isSwitch && !args.some((arg) => isLongOption(arg, '--detach') || arg === '-d')
        ? positional[0]
        : undefined;
    }
    case 'branch':
      if (!args.every((arg) => isPositional(arg) || BRANCH_WRITE_FLAG.test(arg))) return undefined;
      return args.some((arg) => BRANCH_RENAME_FLAG.test(arg)) ? positional.at(-1) : positional[0];
    case 'worktree': {
      if (args[0] !== 'add' || args.some((arg) => isLongOption(arg, '--detach') || arg === '-d')) {
        return undefined;
      }
      return branchAfterFlag(args, 'bB', []) ?? positional[2];
    }
    default:
      return undefined;
  }
}

/** ヒアドキュメントの本文。ファイルへ書く文章の中のコマンド例を、実行したものと取り違えないよう除く。 */
const HEREDOC_BODY = /(<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\2[^\n]*)\n(?:[\s\S]*?\n)??[ \t]*\3(?=\n|$)/g;

const withoutHeredocs = (command: string): string => command.replace(HEREDOC_BODY, '$1');

/** コマンドが着手したIssueの番号を、書かれた順に返す。 */
export function detectIssueStarts(command: string): number[] {
  const issues = commandWordLists(withoutHeredocs(command)).flatMap((words) =>
    words.flatMap((word, i) => {
      const issue =
        programName(word) === 'git' ? issueOfBranch(startedBranch(words.slice(i + 1))) : undefined;
      return issue === undefined ? [] : [issue];
    }),
  );
  return [...new Set(issues)];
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
  const events: IssueWorkEvent[] = [
    // 1つのコマンドに両方あるときは、mergeしてから次へ移る順と見なす
    ...(detectForgeOperations(withoutHeredocs(item.detail)).merge
      ? [{ itemId: item.id, kind: 'merge' as const }]
      : []),
    ...detectIssueStarts(item.detail).map((issue) => ({
      itemId: item.id,
      kind: 'issueStart' as const,
      issue,
    })),
  ];
  parsedItems.set(item, events);
  return events;
}

/** 直前のターン（最後の発言より後）の着手とmergeを集める。無ければ`undefined`。 */
export function collectIssueWork(
  state: Pick<ChatState, 'busy' | 'turnCompletionSeq'> & { items: readonly WorkItem[] },
): IssueWork | undefined {
  const events: (readonly IssueWorkEvent[])[] = [];
  for (let i = state.items.length - 1; i >= 0; i--) {
    const item = state.items[i];
    if (item === undefined || item.kind === 'userMessage') break;
    events.push(eventsOf(item));
  }
  const flat = events.reverse().flat();
  return flat.length === 0
    ? undefined
    : { restored: !state.busy && state.turnCompletionSeq === 0, events: flat };
}
