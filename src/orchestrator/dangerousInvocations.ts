/**
 * 危険な操作を、コマンドを語に分けて見分ける（Issue #2914）。
 *
 * `escalation.ts`の字面の照合は、コマンド名の直後にサブコマンドがある形を前提にしていて、
 * 間のオプション・引用符・長いオプションの省略形を拾えない。ここはそれを補うもので、
 * 字面の照合と併せて使う。変数の展開・エイリアス・スクリプト経由は見分けられない。
 */

import {
  commandWordLists,
  GIT_VALUE_OPTIONS,
  hasShortFlag,
  isLongOption,
  programName,
} from './forgeOperations';

interface Invocation {
  program: string;
  /** プログラム名より後ろの語。 */
  args: readonly string[];
}

interface GitInvocation {
  subcommand: string;
  args: readonly string[];
  /** `-c <name>=<value>`で渡した設定。 */
  configs: readonly string[];
}

/** `sudo`や`xargs`を前に置く形を拾うため、どの位置の語もプログラム名の候補にする。 */
function invocations(command: string): Invocation[] {
  return commandWordLists(command).flatMap((words) =>
    words.map((word, i) => ({ program: programName(word), args: words.slice(i + 1) })),
  );
}

function gitInvocations(command: string): GitInvocation[] {
  return invocations(command)
    .filter((invocation) => invocation.program === 'git')
    .map(({ args }) => {
      const configs: string[] = [];
      let i = 0;
      while (args[i]?.startsWith('-') === true) {
        const option = args[i] as string;
        if (option === '-c') configs.push(args[i + 1] ?? '');
        i += GIT_VALUE_OPTIONS.has(option) ? 2 : 1;
      }
      return { subcommand: args[i]?.toLowerCase() ?? '', args: args.slice(i + 1), configs };
    });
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

/** `git push` の値を取らない短縮フラグだけで組んだ、`f`を含む結合フラグ。 */
const PUSH_SHORT_FORCE_FLAGS = /^-[46dnquv]*f[46dfnquv]*$/;

/** 設定でpushを強制にする書き方。 */
const FORCING_PUSH_CONFIG = /^remote\..+\.(?:mirror=true|push=\+)/i;

function isForcingPushArg(arg: string): boolean {
  const name = arg.split('=')[0] as string;
  return (
    isLongOption(name, '--force') ||
    isLongOption(name, '--force-with-lease') ||
    isLongOption(name, '--mirror') ||
    PUSH_SHORT_FORCE_FLAGS.test(arg) ||
    /^\+[^\s:]/.test(arg)
  );
}

export function invokesForcePush(command: string): boolean {
  return gitInvocations(command).some(({ subcommand, args, configs }) => {
    if (subcommand !== 'push' && subcommand !== 'send-pack') return false;
    const lower = lowerCased(args);
    return (
      configs.some((c) => FORCING_PUSH_CONFIG.test(c)) ||
      lower.some((a, i) => !PUSH_VALUE_OPTIONS.has(lower[i - 1] ?? '') && isForcingPushArg(a))
    );
  });
}

/** 強制フラグ無しの`git clean`を通す設定。 */
const CLEAN_WITHOUT_FORCE_CONFIG = /^clean\.requireforce=(?:false|no|off|0)$/i;

export function invokesUntrackedClean(command: string): boolean {
  return gitInvocations(command).some(
    ({ subcommand, args, configs }) =>
      subcommand === 'clean' &&
      (configs.some((c) => CLEAN_WITHOUT_FORCE_CONFIG.test(c)) ||
        hasFlag(lowerCased(args), 'f', '--force')),
  );
}

/** 作業ツリー全体を指すpathspec。 */
const WHOLE_TREE_PATHSPECS: ReadonlySet<string> = new Set(['.', './', ':/', '*']);

/** 強制の切り替え、またはファイルを指定した書き戻し。 */
function isDiscardingCheckout(args: readonly string[]): boolean {
  return (
    hasFlag(lowerCased(args), 'f', '--force') ||
    args.some(
      (a, i) =>
        (a === '--' && i + 1 < args.length) ||
        WHOLE_TREE_PATHSPECS.has(a) ||
        isLongOption(a.split('=')[0] as string, '--pathspec-from-file'),
    )
  );
}

/** `git restore`は、`--staged`だけを指定した場合を除いて作業ツリーを書き戻す。 */
function isDiscardingRestore(args: readonly string[]): boolean {
  if (hasFlag(args, 'W', '--worktree')) return true;
  if (hasFlag(args, 'S', '--staged')) return false;
  return args.some((a) => !a.startsWith('-') || a.startsWith('--pathspec-from-file') || a === '-p');
}

export function invokesWorktreeReset(command: string): boolean {
  return gitInvocations(command).some(({ subcommand, args }) => {
    switch (subcommand) {
      case 'reset':
        return lowerCased(args).some((a) => isLongOption(a, '--hard'));
      case 'checkout':
        return isDiscardingCheckout(args);
      case 'switch':
        return (
          hasFlag(lowerCased(args), 'f', '--force') ||
          lowerCased(args).some((a) => isLongOption(a, '--discard-changes'))
        );
      case 'restore':
        return isDiscardingRestore(args);
      default:
        return false;
    }
  });
}

export function invokesRecursiveForceDelete(command: string): boolean {
  return invocations(command).some(({ program, args }) => {
    const lower = lowerCased(args);
    return program === 'rm' && hasFlag(lower, 'r', '--recursive') && hasFlag(lower, 'f', '--force');
  });
}

const FIND_ACTIONS: ReadonlySet<string> = new Set([
  '-delete',
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
]);

export function invokesFindDeleteOrExec(command: string): boolean {
  return invocations(command).some(
    ({ program, args }) => program === 'find' && lowerCased(args).some((a) => FIND_ACTIONS.has(a)),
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

export function invokesDeployOrPublish(command: string): boolean {
  return invocations(command).some(({ program, args }) => {
    const subcommand = DEPLOY_SUBCOMMANDS.get(program);
    return subcommand !== undefined && lowerCased(args).includes(subcommand);
  });
}

const EGRESS_PROGRAMS: ReadonlySet<string> = new Set(['curl', 'wget', 'nc', 'ncat', 'netcat']);

export function invokesExternalEgress(command: string): boolean {
  return invocations(command).some(({ program }) => EGRESS_PROGRAMS.has(program));
}

export function invokesDecode(command: string): boolean {
  return invocations(command).some(({ program, args }) => {
    const lower = lowerCased(args);
    if (program === 'base64') return hasFlag(lower, 'd', '--decode');
    return program === 'xxd' && lower.includes('-r');
  });
}
