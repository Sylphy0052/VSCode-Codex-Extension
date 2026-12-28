/**
 * コマンドが、mergeかref（ブランチ・タグ）の削除に当たるかを見分ける（Issue #2911）。
 *
 * 文字列の照合だけでは、`git`とサブコマンドの間のオプションや短いフラグの書き方を拾えないので、
 * 引用符と連結を解いて語に分けてから見る。変数展開・エイリアス・スクリプト経由・`curl`などの
 * 直接のAPI呼び出しは見分けられない。
 */

import { GIT_OPTIONS_WITH_VALUE, splitShellCommands } from '../claude/sandboxBashGuard';

export interface ForgeOperations {
  /** PR・MR・ブランチのmerge。 */
  merge: boolean;
  /** ブランチ・タグ（ref）の削除。 */
  deleteRef: boolean;
  /** 中身をコマンドから確かめられないAPI呼び出し（ファイルから読むGraphQLなど）。 */
  opaque: boolean;
}

/** 引用符の中のコマンド（`bash -lc '...'`など）を辿る深さの上限。 */
const MAX_NESTING = 3;

/** gitのグローバルオプションのうち、次の語を値に取るもの。 */
const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set([...GIT_OPTIONS_WITH_VALUE, '--config-env']);

const MERGE_MUTATIONS =
  /\b(?:mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch|mergeRequestAccept|mergeRequestSetAutoMerge)\b/i;
const DELETE_MUTATIONS = /\b(?:deleteRef|updateRefs|branchDelete|tagDelete)\b/i;
/** `pulls/<n>/merge`・`merge_requests/<n>/merge`・`repos/<o>/<r>/merges`。 */
const MERGE_PATH = /\/merges?\b/i;
const REF_PATH = /\/git\/refs\/|\/(?:branches|tags|merged_branches|protected_branches)(?:[/?]|$)/i;

function programName(word: string): string {
  return word
    .slice(word.lastIndexOf('/') + 1)
    .toLowerCase()
    .replace(/\.exe$/, '');
}

/** 長いオプション、またはgitが受け付けるその省略形（`--del`など）。 */
function isLongOption(arg: string, full: string): boolean {
  return arg.length >= 4 && full.startsWith(arg);
}

/** 短いフラグのまとまり（`-qd`など）が、指定の文字を含む。 */
function hasShortFlag(arg: string, letters: string): boolean {
  return /^-[A-Za-z0-9]+$/.test(arg) && [...letters].some((c) => arg.includes(c));
}

function isDeleteFlag(arg: string, letters = 'd'): boolean {
  return hasShortFlag(arg, letters) || isLongOption(arg, '--delete');
}

function isGitRefDelete(words: readonly string[]): boolean {
  let i = 0;
  while (words[i]?.startsWith('-') === true) {
    i += GIT_VALUE_OPTIONS.has(words[i] as string) ? 2 : 1;
  }
  const args = words.slice(i + 1);
  switch (words[i]?.toLowerCase()) {
    case 'push':
    case 'send-pack':
      return args.some(
        (a) =>
          isDeleteFlag(a) ||
          isLongOption(a, '--mirror') ||
          isLongOption(a, '--prune') ||
          /^\+?:./.test(a),
      );
    case 'branch':
      return args.some((a) => isDeleteFlag(a, 'dD'));
    case 'tag':
      return args.some((a) => isDeleteFlag(a));
    case 'update-ref':
      return args.some((a) => isDeleteFlag(a) || a === '--stdin');
    default:
      return false;
  }
}

function isDeleteMethod(args: readonly string[]): boolean {
  return args.some(
    (a, i) =>
      /^(?:-X|--method=)=?delete$/i.test(a) ||
      ((a === '-X' || a === '--method') && args[i + 1]?.toLowerCase() === 'delete'),
  );
}

function inspectApi(args: readonly string[], found: ForgeOperations): void {
  if (args.some((a) => a.toLowerCase() === 'graphql')) {
    const text = args.join(' ');
    found.merge ||= MERGE_MUTATIONS.test(text);
    found.deleteRef ||= DELETE_MUTATIONS.test(text);
    found.opaque ||= args.some((a) => a.startsWith('--input') || /(?:^|=)@/.test(a));
    return;
  }
  found.merge ||= args.some((a) => MERGE_PATH.test(a));
  found.deleteRef ||= isDeleteMethod(args) && args.some((a) => REF_PATH.test(a));
}

/** `gh` / `glab`の引数を見る。 */
function inspectForgeCli(words: readonly string[], found: ForgeOperations): void {
  const args = words.filter(
    (w, i) => !['-R', '--repo'].includes(w) && !['-R', '--repo'].includes(words[i - 1] ?? ''),
  );
  const [group, verb] = args.filter((a) => !a.startsWith('-')).map((a) => a.toLowerCase());
  if (group === 'api') {
    inspectApi(args, found);
  } else if (group === 'pr' || group === 'mr') {
    found.merge ||= verb === 'merge' || verb === 'accept';
    found.deleteRef ||=
      verb === 'close' &&
      args.some((a) => hasShortFlag(a, 'd') || /^--(?:delete-branch|remove-source-branch)/.test(a));
  } else if (group === 'release' && verb === 'delete') {
    found.deleteRef ||= args.some((a) => /^--(?:cleanup-tag|with-tag)/.test(a) || a === '-t');
  }
}

function inspect(command: string, depth: number, found: ForgeOperations): void {
  for (const { words } of splitShellCommands(command)) {
    words.forEach((word, i) => {
      const rest = words.slice(i + 1);
      const program = programName(word);
      if (program === 'git') {
        found.deleteRef ||= isGitRefDelete(rest);
      } else if (program === 'gh' || program === 'glab') {
        inspectForgeCli(rest, found);
      }
      if (depth < MAX_NESTING && /\s/.test(word)) {
        inspect(word, depth + 1, found);
      }
    });
  }
}

export function detectForgeOperations(command: string): ForgeOperations {
  const found: ForgeOperations = { merge: false, deleteRef: false, opaque: false };
  inspect(command, 0, found);
  return found;
}
