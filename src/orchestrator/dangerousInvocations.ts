/**
 * 危険な操作を、コマンドを語に分けて見分ける（Issue #2914）。
 *
 * `escalation.ts`の字面の照合は、コマンド名の直後にサブコマンドがある形を前提にしていて、
 * 間のオプション・引用符・長いオプションの省略形を拾えない。ここはそれを補うもので、
 * 字面の照合と併せて使う。変数の展開・エイリアス・スクリプト経由は見分けられない。
 */

import {
  commandWordLists,
  hasShortFlag,
  isLongOption,
  MIRROR_PUSH_CONFIG,
  parseGitInvocation,
  programName,
  type GitInvocation,
} from './forgeOperations';

interface Invocation {
  program: string;
  /** プログラム名より後ろの語。 */
  args: readonly string[];
}

/** 引数を実行せず、検索・表示するだけのプログラム。引数の中のコマンド名は呼び出しではない。 */
const TEXT_PROGRAMS: ReadonlySet<string> = new Set([
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'echo',
  'printf',
]);

/** 標準入力の文字列を、コマンドとして実行するプログラム。 */
const SHELLS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'ssh']);

function isTextList(words: readonly string[]): boolean {
  return TEXT_PROGRAMS.has(programName(words[0] ?? ''));
}

/**
 * 呼び出しを探す語の列。検索・表示するだけの列は除く。ただし`echo '<コマンド>' | sh`や
 * `bash <<< '<コマンド>'`のようにシェルへ渡す形では残し、引用符の中の文字列も辿る。
 */
function invocationLists(command: string): string[][] {
  const lists = commandWordLists(command);
  const isShellList = (words: readonly string[]): boolean =>
    !isTextList(words) && words.some((w) => SHELLS.has(programName(w)));
  const feedsShell = lists.some(isShellList);
  return lists.flatMap((words) => {
    if (!isTextList(words) && !isShellList(words)) return [words];
    if (!feedsShell) return [];
    return [words, ...words.filter((w) => /\s/.test(w)).flatMap((w) => commandWordLists(w))];
  });
}

/**
 * 条件に当たる、指定のプログラムの呼び出しがあるか。`sudo`や`xargs`を前に置く形を拾うため、
 * どの位置の語もプログラム名の候補にする。
 */
function hasInvocation(
  command: string,
  programs: ReadonlySet<string>,
  test: (invocation: Invocation) => boolean,
): boolean {
  return invocationLists(command).some((words) =>
    words.some((word, i) => {
      const program = programName(word);
      return programs.has(program) && test({ program, args: words.slice(i + 1) });
    }),
  );
}

const GIT: ReadonlySet<string> = new Set(['git']);

function hasGitInvocation(command: string, test: (git: GitInvocation) => boolean): boolean {
  return hasInvocation(command, GIT, ({ args }) => test(parseGitInvocation(args)));
}

/**
 * 短いフラグのまとまりから、続けて書かれた値を除く（`e`が値を取るなら`-fe.env`は`-fe`）。
 * 値の中の文字をフラグと読み違えないため。
 */
function withoutAttachedValues(args: readonly string[], valueFlags: string): string[] {
  const attached = new RegExp(`^(-[A-Za-z0-9]*?[${valueFlags}]).+$`, 's');
  return args.map((a) => a.replace(attached, '$1'));
}

function lowerCased(args: readonly string[]): string[] {
  return args.map((a) => a.toLowerCase());
}

/** 指定の長いオプション（省略形を含む）か、指定の文字を含む短いフラグ。 */
function hasFlag(args: readonly string[], letter: string, long: string): boolean {
  return args.some((a) => hasShortFlag(a, letter) || isLongOption(a, long));
}

/** `git push` が次の引数を値として取るオプション。 */
const PUSH_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-o',
  '--push-option',
  '--repo',
  '--receive-pack',
  '--exec',
]);

/** 設定でpushを強制にする書き方。 */
const FORCING_PUSH_CONFIG = /^remote\..+\.push=\+/i;

/** 値を取るオプションの次の語（値）を除く。値がオプションと同じ形でも、値は1語だけ。 */
function withoutOptionValues(args: readonly string[], options: ReadonlySet<string>): string[] {
  let isValue = false;
  return args.filter((arg) => {
    const isKept = !isValue;
    isValue = isKept && options.has(arg.toLowerCase());
    return isKept;
  });
}

function isForcingPushArg(arg: string): boolean {
  const name = arg.split('=')[0] as string;
  return (
    isLongOption(name, '--force') ||
    isLongOption(name, '--force-with-lease') ||
    isLongOption(name, '--mirror') ||
    hasShortFlag(arg, 'f') ||
    // `+:`は、名前が一致する全ブランチの強制push。`+:<ref>`は削除なのでbranch-tag-deleteで見る
    /^\+(?:[^\s:]|:$)/.test(arg)
  );
}

export function invokesForcePush(command: string): boolean {
  return hasGitInvocation(command, ({ subcommand, args, configs }) => {
    if (subcommand !== 'push' && subcommand !== 'send-pack') return false;
    // 次の語が値かどうかは、続けて書かれた値を除く前に見る（`-o<値>`の次の語は値ではない）
    const flags = withoutAttachedValues(withoutOptionValues(args, PUSH_VALUE_OPTIONS), 'o');
    return (
      configs.some((c) => MIRROR_PUSH_CONFIG.test(c) || FORCING_PUSH_CONFIG.test(c)) ||
      lowerCased(flags).some(isForcingPushArg)
    );
  });
}

/** 強制フラグ無しの`git clean`を通す設定。 */
const CLEAN_WITHOUT_FORCE_CONFIG = /^clean\.requireforce=(?:false|no|off|[-+]?0[0x]*[kmg]?)?$/i;

export function invokesUntrackedClean(command: string): boolean {
  return hasGitInvocation(
    command,
    ({ subcommand, args, configs }) =>
      subcommand === 'clean' &&
      (configs.some((c) => CLEAN_WITHOUT_FORCE_CONFIG.test(c)) ||
        hasFlag(lowerCased(withoutAttachedValues(args, 'e')), 'f', '--force')),
  );
}

/** ブランチ名には使えず、`--`が無くてもファイルの指定と分かる形（`.`・`../a`・`:/`・`*`など）。 */
const PATHSPEC = /^[.:]|\*/;

function readsPathspecFile(args: readonly string[]): boolean {
  return args.some((a) => isLongOption(a.split('=')[0] as string, '--pathspec-from-file'));
}

/** 強制の切り替え、またはファイルを指定した書き戻し。 */
function isDiscardingCheckout(args: readonly string[]): boolean {
  const flags = lowerCased(withoutAttachedValues(args, 'bB'));
  return (
    hasFlag(flags, 'f', '--force') ||
    hasFlag(flags, 'p', '--patch') ||
    // 片方の版を選ぶ指定は、ファイルの書き戻しにしか使えない
    flags.some((a) => isLongOption(a, '--ours') || isLongOption(a, '--theirs')) ||
    readsPathspecFile(args) ||
    args.some((a, i) => (a === '--' && i + 1 < args.length) || PATHSPEC.test(a))
  );
}

/** `git restore`は、`--staged`だけを指定した場合を除いて作業ツリーを書き戻す。 */
function isDiscardingRestore(args: readonly string[]): boolean {
  // `-s`（`--source`）と`-S`（`--staged`）は別のフラグなので、小文字にそろえない
  const flags = withoutAttachedValues(args, 's');
  if (hasFlag(flags, 'W', '--worktree')) return true;
  if (hasFlag(flags, 'S', '--staged')) return false;
  return (
    hasFlag(flags, 'p', '--patch') ||
    readsPathspecFile(args) ||
    args.some((a) => !a.startsWith('-'))
  );
}

export function invokesWorktreeReset(command: string): boolean {
  return hasGitInvocation(command, ({ subcommand, args }) => {
    switch (subcommand) {
      case 'reset':
        return lowerCased(args).some((a) => isLongOption(a, '--hard'));
      case 'checkout':
        return isDiscardingCheckout(args);
      case 'switch': {
        const flags = lowerCased(withoutAttachedValues(args, 'cC'));
        return (
          hasFlag(flags, 'f', '--force') || flags.some((a) => isLongOption(a, '--discard-changes'))
        );
      }
      case 'restore':
        return isDiscardingRestore(args);
      default:
        return false;
    }
  });
}

const RM: ReadonlySet<string> = new Set(['rm']);

export function invokesRecursiveForceDelete(command: string): boolean {
  return hasInvocation(command, RM, ({ args }) => {
    const lower = lowerCased(args);
    return hasFlag(lower, 'r', '--recursive') && hasFlag(lower, 'f', '--force');
  });
}

const FIND: ReadonlySet<string> = new Set(['find']);
const FIND_ACTIONS: ReadonlySet<string> = new Set([
  '-delete',
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
]);

export function invokesFindDeleteOrExec(command: string): boolean {
  return hasInvocation(command, FIND, ({ args }) =>
    lowerCased(args).some((a) => FIND_ACTIONS.has(a)),
  );
}

/** プログラムごとの、デプロイ・公開にあたるサブコマンド。 */
const DEPLOY_SUBCOMMANDS: ReadonlyMap<string, string> = new Map([
  ['npm', 'publish'],
  ['yarn', 'publish'],
  ['pnpm', 'publish'],
  ['cargo', 'publish'],
  ['gem', 'push'],
  ['twine', 'upload'],
  ['docker', 'push'],
  ['kubectl', 'apply'],
  ['terraform', 'apply'],
  ['serverless', 'deploy'],
  ['cdk', 'deploy'],
  ['firebase', 'deploy'],
]);

const DEPLOY_PROGRAMS: ReadonlySet<string> = new Set(DEPLOY_SUBCOMMANDS.keys());

/** 後ろにサブコマンドが続く語（`docker image push`・`yarn npm publish`など）。 */
const SUBCOMMAND_GROUPS: ReadonlySet<string> = new Set([
  'image',
  'compose',
  'manifest',
  'plugin',
  'npm',
  'recursive',
  'workspaces',
  'foreach',
]);

/** オプションのほか、`cargo +nightly`と、名前を1つ取る`yarn workspace <名前>`も読み飛ばす。 */
const SKIPPED_BEFORE_SUBCOMMAND = /^[-+]|^workspace$/;

/**
 * 最初のサブコマンドが指定の語か。オプションが値を取るかは分からないので、オプションの直後の語は
 * 値とサブコマンドのどちらの可能性も残す（`docker run <image> git push`などは当てない）。
 */
function startsWithSubcommand(args: readonly string[], subcommand: string): boolean {
  for (const [i, arg] of args.entries()) {
    if (arg === subcommand) return true;
    const isSkipped =
      SKIPPED_BEFORE_SUBCOMMAND.test(arg) ||
      SKIPPED_BEFORE_SUBCOMMAND.test(args[i - 1] ?? '') ||
      SUBCOMMAND_GROUPS.has(arg);
    if (!isSkipped) return false;
  }
  return false;
}

export function invokesDeployOrPublish(command: string): boolean {
  return hasInvocation(command, DEPLOY_PROGRAMS, ({ program, args }) =>
    startsWithSubcommand(lowerCased(args), DEPLOY_SUBCOMMANDS.get(program) as string),
  );
}

const EGRESS_PROGRAMS: ReadonlySet<string> = new Set(['curl', 'wget', 'nc', 'ncat', 'netcat']);

export function invokesExternalEgress(command: string): boolean {
  return hasInvocation(command, EGRESS_PROGRAMS, () => true);
}

const DECODERS: ReadonlySet<string> = new Set(['base64', 'xxd']);

export function invokesDecode(command: string): boolean {
  return hasInvocation(command, DECODERS, ({ program, args }) => {
    const lower = lowerCased(args);
    if (program === 'base64') return hasFlag(lower, 'd', '--decode');
    // `xxd`は、`-r`で始まる語をすべて`-r`として読む
    return lower.some((a) => /^--?r/.test(a));
  });
}
