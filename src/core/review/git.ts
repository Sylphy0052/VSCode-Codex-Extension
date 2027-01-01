/** gitのコマンドのうち、利用者に聞く物。 */
import {
  hasLong,
  hasShort,
  irreversible,
  operands,
  publish,
  security,
  unclear,
  values,
  type Finding,
} from './finding';

type Exists = (path: string) => boolean;

export interface GitCall {
  sub: string;
  args: string[];
  /** `-c 名前=値`。 */
  config: string[];
  /** `-C`で指定した、動く場所。 */
  at?: string;
}

const TAKING = new Set(
  '-C -c --git-dir --work-tree --namespace --config-env --super-prefix --exec-path'.split(' '),
);

/** `-C a -C b`は、`a`の中の`b`で動く。 */
const under = (at: string | undefined, next: string): string =>
  at === undefined || /^(?:[/~$]|[A-Za-z]:)/.test(next) ? next : `${at}/${next}`;

export function readGit(args: readonly string[]): GitCall {
  const config: string[] = [];
  let at: string | undefined;
  let i = 0;
  for (; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (!arg.startsWith('-')) break;
    if (arg.startsWith('--config-env=')) config.push(arg.slice('--config-env='.length));
    if (arg.startsWith('--work-tree=')) at = under(at, arg.slice('--work-tree='.length));
    // gitの部品の場所を差し替える。知らない設定と同じに扱う
    if (arg.startsWith('--exec-path=')) config.push(arg.slice(2));
    if (!TAKING.has(arg)) continue;
    i += 1;
    if (arg === '-c' || arg === '--config-env') config.push(args[i] ?? '');
    if (arg === '-C' || arg === '--work-tree') at = under(at, args[i] ?? '');
  }
  const call = { sub: (args[i] ?? '').toLowerCase(), args: args.slice(i + 1), config };
  return at === undefined ? call : { ...call, at };
}

const isOff = (value: string): boolean => /^(?:false|no|off|0|)$/i.test(value);

function cleans({ args, config }: GitCall): boolean {
  const isUnlocked = config.some((entry) => {
    const [, name = '', value = ''] = /^([^=]*)=(.*)$/s.exec(entry) ?? [];
    return name.toLowerCase() === 'clean.requireforce' && isOff(value);
  });
  return isUnlocked || hasLong(args, '--force', '--f') || hasShort(args, 'f', 'e');
}

/** `git checkout 場所`は、`--`が無くても、その場所の変更を捨てる。 */
function namesPath({ args }: GitCall, exists: Exists): boolean {
  const isBranching =
    hasShort(args, 'bBt') || hasLong(args, '--orphan', '--or') || hasLong(args, '--track', '--tr');
  const [first, ...more] = operands(args);
  return !isBranching && first !== undefined && (more.length > 0 || exists(first));
}

function overwritesByCheckout(call: GitCall, exists: Exists): boolean {
  const { args } = call;
  const after = args.indexOf('--');
  return (
    namesPath(call, exists) ||
    hasShort(args, 'fp', 'bB') ||
    hasLong(args, '--force', '--f') ||
    hasLong(args, '--patch', '--patc') ||
    hasLong(args, '--ours', '--ou') ||
    hasLong(args, '--theirs', '--th') ||
    hasLong(args, '--pathspec-from-file', '--pathspec-fr') ||
    // ブランチの名前に使えない字か、動かすまで決まらない物
    operands(args).some((arg) => /^[.:]|[*?[$`]|\{\}|\{[^{},]*,/.test(arg)) ||
    (after >= 0 && after < args.length - 1)
  );
}

function losesFiles(call: GitCall, exists: Exists): string | undefined {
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
      return overwritesByCheckout(call, exists)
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

/**
 * 変えても、gitが別のコマンドを動かしたり、別の相手へ送ったりしない設定。
 * 動かす側の設定は多く、版ごとに増えるので、安全な物だけを挙げて、ほかは聞く。
 */
export const SAFE_CONFIG = new RegExp(
  `^(?:${[
    'user\\.(?:name|email)',
    'init\\.defaultbranch',
    'pull\\.(?:rebase|ff)',
    'push\\.(?:default|autosetupremote|followtags)',
    'fetch\\.(?:prune|parallel)',
    'core\\.(?:quotepath|autocrlf|eol|safecrlf|filemode|ignorecase|longpaths|symlinks|abbrev|commentchar)',
    '(?:color|advice|column|status|log|commit|tag|rebase|rerere|maintenance|feature|index)\\.[\\w.-]+',
    // `gc.*`には、コマンドを動かす物と、履歴の控えを早く消す物がある
    'gc\\.(?:auto|autodetach|autopacklimit|bigpackthreshold|writecommitgraph|packrefs|aggressivedepth|aggressivewindow|cruftpacks)',
    'branch\\..+\\.(?:remote|merge|rebase|description)',
    'merge\\.(?:conflictstyle|ff|renames|renamelimit)',
    'diff\\.(?:algorithm|renames|renamelimit|context|noprefix|mnemonicprefix|colormoved)',
    'clean\\.requireforce',
    'safe\\.directory',
    'worktree\\.guessremote',
    'submodule\\.recurse',
  ].join('|')})$`,
  'i',
);
/** 画面へ出す道具と編集の道具を、何もしない物に替えるだけの指定。 */
const QUIET =
  /^(?:core\.(?:pager|editor)|sequence\.editor|pager\.\w+)=(?:cat|less|true|false|:|)$/i;
const nameOf = (entry: string): string => entry.split('=')[0] ?? '';
const isSafeEntry = (entry: string): boolean =>
  SAFE_CONFIG.test(nameOf(entry)) || QUIET.test(entry);

/** 相手とのやり取りの間に、別のコマンドを動かす指定。 */
function launchesOther({ sub, args }: GitCall): boolean {
  if (args.some((arg) => /(?:^|=)ext::/i.test(arg))) return true;
  switch (sub) {
    case 'clone':
    case 'init':
      return (
        hasLong(args, '--upload-pack', '--upl') ||
        hasLong(args, '--template', '--te') ||
        (sub === 'clone' && hasShort(args, 'u', 'bcjo'))
      );
    case 'fetch':
    case 'pull':
    case 'ls-remote':
    case 'fetch-pack':
      return hasLong(args, '--upload-pack', '--upl') || hasLong(args, '--exec', '--ex');
    case 'push':
    case 'send-pack':
    case 'archive':
      return hasLong(args, '--receive-pack', '--rece') || hasLong(args, '--exec', '--ex');
    case 'grep':
      return hasShort(args, 'O', 'efABCm') || hasLong(args, '--open-files-in-pager', '--op');
    case 'difftool':
      return hasShort(args, 'x', 't') || hasLong(args, '--extcmd', '--ext');
    default:
      return false;
  }
}

/** `git config`の指定のうち、次の語を値に取る物。 */
const CONFIG_TAKING = '-f --file -t --type --default --blob --comment --value --url'.split(' ');

function changesConfig(args: readonly string[]): string | undefined {
  const rest = operands(args, CONFIG_TAKING);
  const [first = '', ...more] = rest;
  // 名前より後ろに書いた指定は、値として読まれる。`git config 名前 値 --list`は書き込む
  const isValue = (i: number): boolean => CONFIG_TAKING.includes(args[i - 1] ?? '');
  const end = args.findIndex((arg, i) => !arg.startsWith('-') && !isValue(i));
  const flags = args.slice(0, end < 0 ? undefined : end).filter((_, i) => !isValue(i));
  const isReading =
    /^(?:get|list)$/.test(first) ||
    hasShort(flags, 'l', 'ft') ||
    flags.some((arg) => /^--(?:get|list)/.test(arg));
  if (isReading) return undefined;
  if (
    /^(?:edit|rename-section|remove-section)$/.test(first) ||
    args.some((arg) => /^--(?:edit|rename-s|remove-s)/.test(arg)) ||
    hasShort(args, 'e', 'f')
  ) {
    return 'gitの設定を書き換える';
  }
  const isCommand = first === 'set' || first === 'unset';
  const name = isCommand ? (more[0] ?? '') : first;
  const isWriting = isCommand || more.length > 0 || hasLong(args, '--unset-all', '--un');
  return isWriting && !SAFE_CONFIG.test(name) ? `gitの設定を変える（${name}）` : undefined;
}
const HAS_CHECKS = new Set('commit merge push rebase am cherry-pick revert'.split(' '));

function changesGuard(call: GitCall): string | undefined {
  const { sub, args, config } = call;
  const given = sub === 'clone' ? [...config, ...values(args, '-c', '--config')] : config;
  const odd = given.find((entry) => !isSafeEntry(entry));
  if (odd !== undefined) return `gitの設定を変えて動かす（${nameOf(odd)}）`;
  if (launchesOther(call)) return 'gitに別のコマンドを動かさせる';
  if (sub.startsWith('credential')) return 'gitの認証情報を扱う';
  const changed = sub === 'config' ? changesConfig(args) : undefined;
  if (changed !== undefined) return changed;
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
    publish('リポジトリへ送る（git push）', 'push'),
    ...(isDeleting ? [irreversible('リモートのブランチかタグを消す')] : []),
    ...(isForced ? [irreversible('リモートの履歴を上書きする（強制push）')] : []),
  ];
}

/** 後ろへ足された語しだいで、変更を捨てるか消す操作になる物。 */
const OPEN_ENDED = new Set(['', 'checkout', 'reset', 'clean', 'stash', 'worktree', 'config']);

/**
 * existsは、その名前のファイルかフォルダーが、動く場所にあるか。
 * isFedは、xargsなどが後ろへ語を足すか。
 */
export function reviewGit(call: GitCall, exists: Exists = () => false, isFed = false): Finding[] {
  const lost = [losesFiles(call, exists), losesHistory(call)].filter(
    (reason) => reason !== undefined,
  );
  const guard = changesGuard(call);
  return [
    ...(call.sub === 'push' || call.sub === 'send-pack' ? reviewPush(call) : []),
    ...lost.map(irreversible),
    ...(guard === undefined ? [] : [security(guard)]),
    ...(isFed && OPEN_ENDED.has(call.sub) ? [unclear('gitへ渡される語が読めない')] : []),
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
