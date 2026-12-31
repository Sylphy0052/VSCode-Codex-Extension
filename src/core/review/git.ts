/** gitのコマンドのうち、利用者に聞く物。 */
import {
  hasLong,
  hasShort,
  irreversible,
  operands,
  publish,
  security,
  values,
  type Finding,
} from './finding';

export interface GitCall {
  sub: string;
  args: string[];
  /** `-c 名前=値`。 */
  config: string[];
}

const TAKING = new Set(
  '-C -c --git-dir --work-tree --namespace --config-env --super-prefix --exec-path'.split(' '),
);

export function readGit(args: readonly string[]): GitCall {
  const config: string[] = [];
  let i = 0;
  for (; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (!arg.startsWith('-')) break;
    if (arg.startsWith('--config-env=')) config.push(arg.slice('--config-env='.length));
    if (!TAKING.has(arg)) continue;
    i += 1;
    if (arg === '-c' || arg === '--config-env') config.push(args[i] ?? '');
  }
  return { sub: (args[i] ?? '').toLowerCase(), args: args.slice(i + 1), config };
}

const isOff = (value: string): boolean => /^(?:false|no|off|0|)$/i.test(value);

function cleans({ args, config }: GitCall): boolean {
  const isUnlocked = config.some((entry) => {
    const [, name = '', value = ''] = /^([^=]*)=(.*)$/s.exec(entry) ?? [];
    return name.toLowerCase() === 'clean.requireforce' && isOff(value);
  });
  return isUnlocked || hasLong(args, '--force', '--f') || hasShort(args, 'f', 'e');
}

function overwritesByCheckout({ args }: GitCall): boolean {
  const after = args.indexOf('--');
  return (
    hasShort(args, 'fp', 'bB') ||
    hasLong(args, '--force', '--f') ||
    hasLong(args, '--patch', '--patc') ||
    hasLong(args, '--ours', '--ou') ||
    hasLong(args, '--theirs', '--th') ||
    hasLong(args, '--pathspec-from-file', '--pathspec-fr') ||
    operands(args).some((arg) => /^[.:]|\*/.test(arg)) ||
    (after >= 0 && after < args.length - 1)
  );
}

function losesFiles(call: GitCall): string | undefined {
  const { sub, args } = call;
  const [first] = operands(args);
  const isForced = hasShort(args, 'f', 'cC') || hasLong(args, '--force', '--f');
  switch (sub) {
    case 'clean':
      return cleans(call) ? 'gitに無いファイルを消す（git clean）' : undefined;
    case 'reset': {
      const isHard = hasLong(args, '--hard', '--h') || hasLong(args, '--merge', '--me');
      return isHard ? 'commitしていない変更を捨てる（git reset）' : undefined;
    }
    case 'checkout':
      return overwritesByCheckout(call)
        ? 'commitしていない変更を捨てる（git checkout）'
        : undefined;
    case 'switch':
      return isForced || hasLong(args, '--discard-changes', '--di')
        ? 'commitしていない変更を捨てる（git switch）'
        : undefined;
    case 'restore': {
      const isStaged = hasShort(args, 'S', 's') || hasLong(args, '--staged', '--st');
      const isWork = hasShort(args, 'W', 's') || hasLong(args, '--worktree', '--w');
      return isStaged && !isWork ? undefined : 'commitしていない変更を捨てる（git restore）';
    }
    case 'stash':
      return first === 'drop' || first === 'clear'
        ? `退避した変更を消す（git stash ${first}）`
        : undefined;
    case 'worktree':
      return first === 'remove' && isForced
        ? '変更の残るworktreeを消す（git worktree remove）'
        : undefined;
    default:
      return undefined;
  }
}

function losesHistory({ sub, args }: GitCall): string | undefined {
  const [first, second] = operands(args);
  const isDeleting = hasLong(args, '--delete', '--d');
  switch (sub) {
    case 'branch':
      return isDeleting || hasShort(args, 'dD', 'u') ? 'ブランチを消す' : undefined;
    case 'tag':
      return isDeleting || hasShort(args, 'd', 'muF') ? 'タグを消す' : undefined;
    case 'symbolic-ref':
      return isDeleting || hasShort(args, 'd', 'm') ? '参照を消す' : undefined;
    case 'update-ref': {
      const isEmpty = second !== undefined && /^0*$/.test(second);
      return isEmpty || hasShort(args, 'd', 'm') || hasLong(args, '--stdin', '--s')
        ? '参照を消す（git update-ref）'
        : undefined;
    }
    case 'fetch':
    case 'pull':
      return hasShort(args, 'P', 'ojX') || hasLong(args, '--prune-tags', '--prune-')
        ? '手元のタグを消す'
        : undefined;
    case 'reflog':
      return first === 'expire' || first === 'delete'
        ? '履歴の控えを消す（git reflog）'
        : undefined;
    case 'gc':
      return hasLong(args, '--prune', '--pr') ? '履歴の控えを消す（git gc）' : undefined;
    case 'prune':
    case 'filter-branch':
    case 'filter-repo':
      return `履歴を書き換えるか消す（git ${sub}）`;
    default:
      return undefined;
  }
}

/** 書き換えると、後のgitが別のコマンドを動かすか、別の相手へ送る設定。 */
const GUARDED =
  /^(?:core\.(?:hookspath|sshcommand|fsmonitor|editor|pager|askpass)|credential\.|alias\.|url\.|filter\.|remote\..+\.(?:push)?url|include)/i;
const HAS_CHECKS = new Set('commit merge push rebase am cherry-pick revert'.split(' '));

function changesGuard({ sub, args, config }: GitCall): string | undefined {
  if (config.some((entry) => /^(?:core\.(?:hookspath|ssh|fsm|ask)|credential\.)/i.test(entry))) {
    return 'gitのフックか認証の設定を変えて動かす';
  }
  if (sub.startsWith('credential')) return 'gitの認証情報を扱う';
  if (sub === 'config') {
    const rest = operands(args, ['-f', '--file', '--type', '--default', '--blob']);
    const [name = '', ...more] = rest[0] === 'set' || rest[0] === 'unset' ? rest.slice(1) : rest;
    const isWriting =
      more.length > 0 || rest[0] === 'unset' || hasLong(args, '--unset-all', '--un');
    if (isWriting && GUARDED.test(name)) return `gitの設定を変える（${name}）`;
    if (hasShort(args, 'e', 'f') || hasLong(args, '--edit', '--e')) return 'gitの設定を書き換える';
  }
  const isSkipping =
    hasLong(args, '--no-verify', '--no-veri') ||
    (sub === 'commit' && hasShort(args, 'n', 'mFCcSut'));
  return HAS_CHECKS.has(sub) && isSkipping ? 'commitやpushの前の検査を飛ばす' : undefined;
}

function reviewPush({ args, config }: GitCall): Finding[] {
  const targets = operands(args, ['-o', '--push-option', '--repo', '--receive-pack', '--exec']);
  const isMirror =
    hasLong(args, '--mirror', '--m') || config.some((c) => /^remote\..+\.mirror/i.test(c));
  const isDeleting =
    isMirror ||
    hasShort(args, 'd', 'o') ||
    hasLong(args, '--delete', '--de') ||
    hasLong(args, '--prune', '--pru') ||
    [...targets, ...config.map((c) => c.replace(/^remote\..+\.push=/i, ''))].some((t) =>
      /^\+?:/.test(t),
    );
  const isForced =
    isMirror ||
    hasShort(args, 'f', 'o') ||
    hasLong(args, '--force', '--forc') ||
    hasLong(args, '--force-with-lease', '--force-w') ||
    targets.some((target) => target.startsWith('+')) ||
    config.some((entry) => /^remote\..+\.push=\+/i.test(entry));
  return [
    publish('リポジトリへ送る（git push）'),
    ...(isDeleting ? [irreversible('リモートのブランチかタグを消す')] : []),
    ...(isForced ? [irreversible('リモートの履歴を上書きする（強制push）')] : []),
  ];
}

export function reviewGit(call: GitCall): Finding[] {
  const lost = [losesFiles(call), losesHistory(call)].filter((reason) => reason !== undefined);
  const guard = changesGuard(call);
  return [
    ...(call.sub === 'push' || call.sub === 'send-pack' ? reviewPush(call) : []),
    ...lost.map(irreversible),
    ...(guard === undefined ? [] : [security(guard)]),
  ];
}

/** gitが起動する別のコマンド。シェルの文として読み直す。 */
export function launchedByGit({ sub, args, config }: GitCall): string[] {
  const aliases = config.flatMap((entry) => /^alias\.[^=]+=!([\s\S]*)$/i.exec(entry)?.[1] ?? []);
  const each = args.indexOf('foreach');
  if (sub === 'rebase') return [...aliases, ...values(args, '-x', '--exec')];
  if (sub === 'bisect' && args[0] === 'run') return [...aliases, args.slice(1).join(' ')];
  if (sub === 'submodule' && each >= 0) return [...aliases, args.slice(each + 1).join(' ')];
  return aliases;
}
