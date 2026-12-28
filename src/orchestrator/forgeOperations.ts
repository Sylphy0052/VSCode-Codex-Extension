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
const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  ...GIT_OPTIONS_WITH_VALUE,
  '--config-env',
  '--attr-source',
]);

const MERGE_MUTATIONS =
  /\b(?:mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch|mergeRequestAccept|mergeRequestSetAutoMerge)\b/i;
const DELETE_MUTATIONS = /\b(?:deleteRef|updateRefs|branchDelete|tagDelete)\b/i;
/** `pulls/<n>/merge`・`merge_requests/<n>/merge`・`repos/<o>/<r>/merges`。 */
const MERGE_PATH = /\/merges?\b/i;
const REF_PATH = /\/git\/refs\/|\/(?:branches|tags|merged_branches|protected_branches)(?:[/?]|$)/i;

export function programName(word: string): string {
  return word
    .slice(word.lastIndexOf('/') + 1)
    .toLowerCase()
    .replace(/\.exe$/, '');
}

/** 長いオプション、またはgitが受け付けるその省略形（`--del`など）。 */
export function isLongOption(arg: string, full: string): boolean {
  return arg.length >= 3 && full.startsWith(arg);
}

/** 短いフラグのまとまり（`-qd`など）が、指定の文字を含む。 */
export function hasShortFlag(arg: string, letters: string): boolean {
  return /^-[A-Za-z0-9]+$/.test(arg) && [...letters].some((c) => arg.includes(c));
}

function isDeleteFlag(arg: string, letters = 'd'): boolean {
  return hasShortFlag(arg, letters) || isLongOption(arg, '--delete');
}

/** 設定でpushを`--mirror`（強制と削除の両方）にする書き方。偽を表す値のほかは、真と見なす。 */
export const MIRROR_PUSH_CONFIG = /^remote\..+\.mirror(?:=(?!(?:false|no|off|0)?$).*)?$/i;

/** `-c remote.<name>.push=:<ref>`のように、設定でpushを削除にする書き方。 */
const DELETING_PUSH_CONFIG = /^remote\..+\.push=\+?:/i;

/** `update-ref <ref> <新しい値>`で、新しい値が空か全て0なら削除になる。 */
function isZeroUpdate(args: readonly string[]): boolean {
  const positional = args.filter((a, i) => !a.startsWith('-') && args[i - 1] !== '-m');
  return positional.length >= 2 && /^0*$/.test(positional[1] as string);
}

export interface GitInvocation {
  subcommand: string;
  /** サブコマンドより後ろの語。 */
  args: readonly string[];
  /** `-c <name>=<value>`で渡した設定。 */
  configs: readonly string[];
}

/** `git`より後ろの語を、グローバルオプションを読み飛ばしてサブコマンドと引数に分ける。 */
export function parseGitInvocation(words: readonly string[]): GitInvocation {
  const configs: string[] = [];
  let i = 0;
  while (words[i]?.startsWith('-') === true) {
    const option = words[i] as string;
    if (option === '-c') configs.push(words[i + 1] ?? '');
    i += GIT_VALUE_OPTIONS.has(option) ? 2 : 1;
  }
  return { subcommand: words[i]?.toLowerCase() ?? '', args: words.slice(i + 1), configs };
}

function isGitRefDelete(words: readonly string[]): boolean {
  const { subcommand, args, configs } = parseGitInvocation(words);
  switch (subcommand) {
    case 'push':
    case 'send-pack':
      return (
        configs.some((c) => MIRROR_PUSH_CONFIG.test(c) || DELETING_PUSH_CONFIG.test(c)) ||
        args.some(
          (a) =>
            isDeleteFlag(a) ||
            isLongOption(a, '--mirror') ||
            isLongOption(a, '--prune') ||
            /^\+?:./.test(a),
        )
      );
    case 'branch':
      return args.some((a) => isDeleteFlag(a, 'dD'));
    case 'tag':
    case 'symbolic-ref':
      return args.some((a) => isDeleteFlag(a));
    case 'update-ref':
      return args.some((a) => isDeleteFlag(a) || a === '--stdin') || isZeroUpdate(args);
    case 'fetch':
    case 'pull':
      return args.some((a) => hasShortFlag(a, 'P') || isLongOption(a, '--prune-tags'));
    default:
      return false;
  }
}

function isDeleteMethod(args: readonly string[]): boolean {
  return args.some(
    (a, i) =>
      /^(?:-[A-Za-z]*X=?|--method=)delete$/i.test(a) ||
      ((/^-[A-Za-z]*X$/.test(a) || a === '--method') && args[i + 1]?.toLowerCase() === 'delete'),
  );
}

/** GraphQLの問い合わせを、ファイル・置換・変数から読み込む指定。 */
const UNREADABLE_QUERY = /query=(?:@|`|\$[({A-Za-z_])/;

function inspectApi(args: readonly string[], found: ForgeOperations): void {
  // 本文などの値を除き、呼び出し先になりうる語だけを見る
  const endpoints = args
    .map((a) => a.split('?')[0] as string)
    .filter((a) => !a.startsWith('-') && !a.includes('=') && !/\s/.test(a));
  if (endpoints.some((a) => /(?:^|\/)graphql$/i.test(a))) {
    const text = args.join(' ');
    found.merge ||= MERGE_MUTATIONS.test(text);
    found.deleteRef ||= DELETE_MUTATIONS.test(text);
    found.opaque ||= args.some((a) => a.startsWith('--input') || UNREADABLE_QUERY.test(a));
    return;
  }
  found.merge ||= endpoints.some((a) => MERGE_PATH.test(a));
  found.deleteRef ||= isDeleteMethod(args) && endpoints.some((a) => REF_PATH.test(a));
}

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

/** 後ろに置いた文字列を、コマンドとして実行する語（`foreach`は`git submodule foreach`）。 */
const STRING_RUNNERS = ['eval', 'foreach', 'ssh', 'watch', 'parallel'];

/**
 * 引用符の中の語が、シェルに実行される文字列（`sh -c`・`eval`・`ssh`・コマンド置換・
 * `git submodule foreach`・`git rebase --exec`など）なら、その文字列を返す。
 */
function executedString(
  command: string,
  words: readonly string[],
  i: number,
  isAfter: (name: string, i: number) => boolean,
): string | undefined {
  const word = words[i] as string;
  if (!/\s/.test(word)) return undefined;
  const previous = words[i - 1] ?? '';
  if (isAfter('rebase', i)) {
    // `-x'<コマンド>'`・`--exec='<コマンド>'`のように、値を続けて書いた形
    const attached = /^(?:-[A-Za-z]*?x|--exe?c?=)([^]*)$/.exec(word);
    if (attached !== null) return attached[1];
    if (/^(?:-[A-Za-z]*x|--exe?c?)$/.test(previous)) return word;
  }
  const isExecuted =
    /^-[A-Za-z]*c$/.test(previous) ||
    STRING_RUNNERS.some((name) => isAfter(name, i)) ||
    // 単一引用符の中の置換は実行されない（本文に書いたコマンドの引用など）
    (/\$\(|`/.test(word) && !command.includes(`'${word}'`));
  return isExecuted ? word : undefined;
}

/** 指定の語が、その位置より前にあるかを調べる関数を作る。長い語の列でも位置は1回だけ探す。 */
function precedence(words: readonly string[]): (name: string, i: number) => boolean {
  const first = new Map<string, number>();
  words.forEach((word, i) => {
    if (!first.has(word)) first.set(word, i);
  });
  return (name, i) => (first.get(name) ?? Infinity) < i;
}

/**
 * リダイレクトを除く。`git 2>&1 push`のように間に書かれるとサブコマンドがずれ、
 * `-f</dev/null`のように続けて書かれるとフラグとして読めないため。
 */
function withoutRedirects(words: readonly string[]): string[] {
  const inRebase = words.includes('rebase');
  // 空白を含む語は、引用符の中の実行文字列（`bash -c '>log git ...'`）かもしれないので残す
  return words
    .filter(
      (w, i) =>
        /\s/.test(w) || (!/^\d*[<>]/.test(w) && !/^\d*(?:<<?<?|>>?)$/.test(words[i - 1] ?? '')),
    )
    .map((w) => {
      // `git rebase -x'<コマンド>'`の`<`は、実行文字列の一部
      const isAttachedCommand = inRebase && /^-[A-Za-z]*x/.test(w);
      return /^-[^\s=]*</.test(w) && !isAttachedCommand ? w.slice(0, w.indexOf('<')) : w;
    });
}

/**
 * コマンドを、連結されたコマンドごとの語の列にする。引用符の中の実行文字列（`bash -c '...'`など）も
 * 辿って列に加える。
 */
export function commandWordLists(command: string, depth = 0): string[][] {
  // `$'...'`の`$`は、語の中身に含めない
  return splitShellCommands(command.replace(/\$(?=')/g, '')).flatMap((parsed) => {
    const words = withoutRedirects(parsed.words);
    const isAfter = precedence(words);
    const nested =
      depth < MAX_NESTING
        ? words.flatMap((_, i) => {
            const executed = executedString(command, words, i, isAfter);
            return executed === undefined ? [] : commandWordLists(executed, depth + 1);
          })
        : [];
    return [words, ...nested];
  });
}

export function detectForgeOperations(command: string): ForgeOperations {
  const found: ForgeOperations = { merge: false, deleteRef: false, opaque: false };
  for (const words of commandWordLists(command)) {
    words.forEach((word, i) => {
      const program = programName(word);
      if (program === 'git') {
        found.deleteRef ||= isGitRefDelete(words.slice(i + 1));
      } else if (program === 'gh' || program === 'glab') {
        inspectForgeCli(words.slice(i + 1), found);
      }
    });
  }
  return found;
}
