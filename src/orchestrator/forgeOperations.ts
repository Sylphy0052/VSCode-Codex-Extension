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
export const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set([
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

/** `-c remote.<name>.push=:<ref>`のように、設定でpushを削除にする書き方。 */
const DELETING_PUSH_CONFIG = /^remote\..+\.(?:mirror=true|push=\+?:)/i;

/** `update-ref <ref> <新しい値>`で、新しい値が空か全て0なら削除になる。 */
function isZeroUpdate(args: readonly string[]): boolean {
  const positional = args.filter((a, i) => !a.startsWith('-') && args[i - 1] !== '-m');
  return positional.length >= 2 && /^0*$/.test(positional[1] as string);
}

function isGitRefDelete(words: readonly string[]): boolean {
  let i = 0;
  let deletingConfig = false;
  while (words[i]?.startsWith('-') === true) {
    deletingConfig ||= words[i] === '-c' && DELETING_PUSH_CONFIG.test(words[i + 1] ?? '');
    i += GIT_VALUE_OPTIONS.has(words[i] as string) ? 2 : 1;
  }
  const args = words.slice(i + 1);
  switch (words[i]?.toLowerCase()) {
    case 'push':
    case 'send-pack':
      return (
        deletingConfig ||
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

/** 引用符の中の語が、シェルに実行される文字列か（`sh -c`・`eval`・コマンド置換）。 */
function isExecutedString(command: string, words: readonly string[], i: number): boolean {
  const word = words[i] as string;
  return (
    /\s/.test(word) &&
    (/^-[A-Za-z]*c$/.test(words[i - 1] ?? '') ||
      words.slice(0, i).includes('eval') ||
      // 単一引用符の中の置換は実行されない（本文に書いたコマンドの引用など）
      (/\$\(|`/.test(word) && !command.includes(`'${word}'`)))
  );
}

/** リダイレクトの語を除く。`git 2>&1 push`のように間に書かれると、サブコマンドがずれるため。 */
function withoutRedirects(words: readonly string[]): string[] {
  // 空白を含む語は、引用符の中の実行文字列（`bash -c '>log git ...'`）かもしれないので残す
  return words.filter(
    (w, i) =>
      /\s/.test(w) || (!/^\d*[<>]/.test(w) && !/^\d*(?:<<?<?|>>?)$/.test(words[i - 1] ?? '')),
  );
}

/**
 * コマンドを、連結されたコマンドごとの語の列にする。引用符の中の実行文字列（`bash -c '...'`など）も
 * 辿って列に加える。
 */
export function commandWordLists(command: string, depth = 0): string[][] {
  // `$'...'`の`$`は、語の中身に含めない
  return splitShellCommands(command.replace(/\$(?=')/g, '')).flatMap((parsed) => {
    const words = withoutRedirects(parsed.words);
    const nested =
      depth < MAX_NESTING
        ? words.flatMap((word, i) =>
            isExecutedString(command, words, i) ? commandWordLists(word, depth + 1) : [],
          )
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
