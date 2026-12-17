import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, realpathSync } from 'node:fs';
import { lstat, readlink } from 'node:fs/promises';
import * as path from 'node:path';
import { SerialQueue } from '../orchestrator/serialQueue';
import type { GitCommandRunner } from '../orchestrator/worktree';
import type { GitScreen, GitSelection } from '../webview/missionControl/gitProtocol';
import { withSafeGitConfig } from './missionControlGit';
import { readWorkingChanges } from './missionControlReview';

export interface GitSession {
  cwd: string;
  /** 会話に追加したリポジトリのルート（Issue #2420）。Git操作の対象に選べる。 */
  roots?: readonly { path: string; access: 'read' | 'write' }[];
  /** 同じ会話IDで開き直しても元の確認を引き継がない。 */
  session: object;
  verify?(): Promise<boolean>;
}

interface Snapshot {
  screen: GitScreen;
  listingHash: string;
  deltaHash: string;
  command?: string[];
}

const stale = '会話、作業場所または差分が変わりました。更新して選び直してください';
const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--full-index', '--no-color'];

/** 親プロセスのindexやpathspec設定を引き継がない。読み取りでindexのstat情報も更新しない。 */
export const LOCAL_GIT_ENV: Readonly<Record<string, string | undefined>> = {
  GIT_DIR: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_GLOB_PATHSPECS: undefined,
  GIT_NOGLOB_PATHSPECS: undefined,
  GIT_ICASE_PATHSPECS: undefined,
  GIT_LITERAL_PATHSPECS: '1',
  GIT_OPTIONAL_LOCKS: '0',
};

function localGit(runner: GitCommandRunner): GitCommandRunner {
  const git = withSafeGitConfig(runner);
  return {
    run: (args, cwd) =>
      git.run(['-c', 'submodule.recurse=false', ...args], cwd, { env: LOCAL_GIT_ENV }),
  };
}

function parseSelection(raw: unknown): GitSelection {
  if (raw && typeof raw === 'object' && 'op' in raw) {
    const { op } = raw;
    if (
      (op === 'stage' || op === 'unstage') &&
      'index' in raw &&
      typeof raw.index === 'number' &&
      Number.isSafeInteger(raw.index)
    ) {
      return { op, index: raw.index };
    }
    if (
      (op === 'create' || op === 'switch') &&
      'branch' in raw &&
      typeof raw.branch === 'string' &&
      raw.branch.length <= 255 &&
      !/^(-|HEAD$|@$)|\0/u.test(raw.branch)
    ) {
      return { op, branch: raw.branch };
    }
  }
  throw new Error('ファイルまたはブランチ名を確認してください');
}

async function snapshot(
  git: GitCommandRunner,
  root: string,
  selection?: GitSelection,
): Promise<Snapshot> {
  const read = async (...args: string[]): Promise<string> => {
    const result = await git.run(args, root);
    if (result.code !== 0)
      throw new Error('Gitの状態を読めません。作業場所とファイルを確認してください');
    return result.stdout;
  };
  // 登録されたcwdの親にある別のリポジトリへは広げない。
  const top = (await read('rev-parse', '--show-toplevel')).replace(/\n$/u, '');
  if (realpathSync(top) !== root) throw new Error('会話の作業場所がGitのルートと一致しません');
  const common = (await read('rev-parse', '--path-format=absolute', '--git-common-dir')).replace(
    /\n$/u,
    '',
  );
  const repository = path.basename(common) === '.git' ? path.dirname(common) : common;
  const headResult = await git.run(['rev-parse', '--verify', '--quiet', 'HEAD'], root);
  const head = headResult.stdout.trim();
  const ref = await git.run(['symbolic-ref', '--quiet', 'HEAD'], root);
  const branch = ref.stdout.trim().replace(/^refs\/heads\//u, '');
  if (
    (headResult.code !== 0 && (headResult.code !== 1 || !branch)) ||
    (ref.code !== 0 && ref.code !== 1)
  )
    throw new Error('HEADを確認できません');
  const refs = await read(
    'for-each-ref',
    '--format=%(refname:strip=2) %(objectname) %(if)%(worktreepath)%(then)busy%(end)',
    'refs/heads/',
  );
  const branches = refs
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' ')[0]!);
  const changes = await readWorkingChanges(git, root, 'index');
  const screen: GitScreen = {
    ...changes,
    root,
    repository,
    head,
    branch,
    branches,
    token: randomUUID(),
  };
  const hash = createHash('sha256').update(
    JSON.stringify([root, common, head, branch, refs, changes]),
  );
  const listingHash = hash.copy().digest('hex');
  if (!selection) return { screen, listingHash, deltaHash: listingHash };

  let command: string[];
  let diff: string;
  if ('index' in selection) {
    const stage = selection.op === 'stage';
    const file = (stage ? changes.unstaged : changes.staged)[selection.index];
    if (!file) throw new Error(stale);
    const paths = file.from && file.status === 'R' ? [file.from, file.path] : [file.path];
    for (const name of paths) {
      // 同じ場所でファイルとディレクトリが入れ替わった場合、Gitは子の変更も一緒に扱う。
      if (
        [...changes.staged, ...changes.unstaged].some((other) =>
          [other.path, other.from].some(
            (candidate) =>
              candidate && (candidate.startsWith(name + '/') || name.startsWith(candidate + '/')),
          ),
        )
      )
        throw new Error('ディレクトリとファイルの置き換えは個別に操作できません');
      // ディレクトリに変わったパスをまとめてadd/resetしない。
      const stat = lstatSync(path.join(root, name), { throwIfNoEntry: false });
      if (stat && !stat.isFile() && !stat.isSymbolicLink())
        throw new Error('通常のファイルを選んでください');
    }
    if (file.status === '?') {
      const result = await git.run([...diffArgs, '--no-index', '--', '/dev/null', file.path], root);
      // --no-indexは差分ありで1を返し、runnerは空のstderrを補う。
      if (
        result.code !== 1 ||
        !result.stdout.startsWith('diff --git ') ||
        Buffer.byteLength(result.stdout) >= 10 * 1024 * 1024
      )
        throw new Error('未追跡ファイルの差分を確認できません');
      diff = result.stdout;
    } else {
      diff = await read(...diffArgs, ...(stage ? [] : ['--cached']), '--', ...paths);
    }
    // 部分ステージ時は表示側と反対の内容も照合する。
    if (file.partial)
      hash.update(await read(...diffArgs, ...(stage ? ['--cached'] : []), '--', file.path));
    command = stage ? ['add', '--', ...paths] : ['reset', '-q', '--', ...paths];
  } else {
    const name = selection.branch;
    const create = selection.op === 'create';
    if (
      (await git.run(['check-ref-format', 'refs/heads/' + name], root)).code !== 0 ||
      create === branches.includes(name) ||
      name === branch
    ) {
      throw new Error('ブランチ名と作成・切り替えの選択を確認してください');
    }
    if (refs.split('\n').some((line) => line.startsWith(name + ' ') && line.endsWith(' busy'))) {
      throw new Error('別の作業場所で使用中のブランチです');
    }
    diff = create
      ? '現在のHEADから作成します'
      : await read(...diffArgs, '--stat', 'HEAD', 'refs/heads/' + name, '--');
    hash.update(await read(...diffArgs, '--cached', '--')).update(await read(...diffArgs, '--'));
    // git diffに出ない未追跡ファイルも照合する。リンク先の内容は読み込まない。
    for (const file of changes.unstaged) {
      if (file.status !== '?') continue;
      const name = path.join(root, file.path);
      const stat = await lstat(name);
      hash.update(JSON.stringify([file.path, stat.mode, stat.size]));
      if (stat.isSymbolicLink()) hash.update(await readlink(name, 'buffer'));
      else if (stat.isFile()) {
        for await (const chunk of createReadStream(name)) hash.update(chunk as Buffer);
      }
    }
    command = ['switch', '--no-guess', '--no-overwrite-ignore', ...(create ? ['-c'] : []), name];
  }
  hash.update(diff);
  screen.preview = { selection, diff };
  return { screen, listingHash, deltaHash: hash.digest('hex'), command };
}

/** watchのオブジェクトは選択のたびに変わる。確認はその選択と起動中のセッションだけで1回使える。 */
export class GitChangeController {
  private readonly queues = new Map<string, SerialQueue>();
  private readonly git: GitCommandRunner;
  private pending: { watch: object; session: object; snapshot: Snapshot } | undefined;
  private revision = 0;

  constructor(
    runner: GitCommandRunner,
    private readonly dirty: (root: string) => boolean,
  ) {
    this.git = localGit(runner);
  }

  cancel(): void {
    this.revision++;
    this.pending = undefined;
  }

  async gitChange(
    watch: object,
    resolve: () => GitSession | undefined,
    raw: unknown,
  ): Promise<GitScreen> {
    const active = resolve();
    if (!active || !path.isAbsolute(active.cwd))
      throw new Error('この会話の作業場所を確認できません');
    const baseRoot = realpathSync(active.cwd);
    const previous = this.pending;
    const chosen = chosenRoot(active, baseRoot, raw);
    const root = chosen ?? baseRoot;
    if (!raw || typeof raw !== 'object' || !('action' in raw)) throw new Error(stale);
    const { action } = raw;
    // 読み取り専用のリポジトリは、状態の表示だけ許す。stage・ブランチ操作は断る
    if (action !== 'read' && isReadOnlyRoot(active, root)) {
      throw new Error('読み取り専用のリポジトリではGit操作を実行できません');
    }
    if (
      action !== 'read' &&
      ((action !== 'preview' && action !== 'apply') ||
        !previous ||
        previous.watch !== watch ||
        previous.session !== active.session ||
        previous.snapshot.screen.root !== root ||
        !('token' in raw) ||
        previous.snapshot.screen.token !== raw.token)
    )
      throw new Error(stale);
    const selection =
      action === 'preview' && 'selection' in raw
        ? parseSelection(raw.selection)
        : action === 'apply'
          ? previous?.snapshot.screen.preview?.selection
          : undefined;
    if (action !== 'read' && !selection) throw new Error(stale);
    this.cancel();
    const revision = this.revision;
    const check = (): void => {
      const latest = resolve();
      if (
        revision !== this.revision ||
        latest?.session !== active.session ||
        latest.cwd !== active.cwd ||
        realpathSync(latest.cwd) !== baseRoot ||
        (chosen !== undefined && resolveChoice(latest, baseRoot, chosen) === undefined)
      )
        throw new Error(stale);
    };
    const queue = this.queues.get(root) ?? new SerialQueue();
    this.queues.set(root, queue);
    return queue.enqueue(async () => {
      check();
      if (active.verify) {
        if (!(await active.verify().catch(() => false))) throw new Error(stale);
        check();
      }
      let state = await snapshot(this.git, root, selection);
      check();
      if (action === 'preview' && state.listingHash !== previous?.snapshot.listingHash) {
        throw new Error(stale);
      }
      if (action === 'apply') {
        if (!state.command || state.deltaHash !== previous?.snapshot.deltaHash)
          throw new Error(stale);
        if (selection && 'branch' in selection && this.dirty(root))
          throw new Error('未保存の編集があります。保存してから更新してください');
        const result = await this.git.run(state.command, root);
        if (result.code !== 0)
          throw new Error('Git操作を完了できません。競合や変更の状態を確認し、更新してください');
        state = await snapshot(this.git, root);
        check();
      }
      this.pending = { watch, session: active.session, snapshot: state };
      return { ...state.screen, choices: rootChoices(active, baseRoot) };
    });
  }
}

/** 選んだルートが、会話で読み取り専用に指定したリポジトリか。実パスが取れなければ読取専用とみなす。 */
function isReadOnlyRoot(active: GitSession, root: string): boolean {
  return (active.roots ?? []).some(({ path: p, access }) => {
    if (access !== 'read') return false;
    try {
      return realpathSync(p) === root;
    } catch {
      return true;
    }
  });
}

/** 会話で選べるルートの実パス。作業フォルダが先頭。存在しないものは外す。 */
function rootChoices(active: GitSession, baseRoot: string): string[] {
  const choices = [baseRoot];
  for (const { path: extra } of active.roots ?? []) {
    try {
      const real = realpathSync(extra);
      if (!choices.includes(real)) choices.push(real);
    } catch {
      // 消えたルートは選択肢に出さない
    }
  }
  return choices;
}

/** 要求の`root`が会話のルートに入っていればその実パスを返す。入っていなければ`undefined`。 */
function resolveChoice(
  active: GitSession,
  baseRoot: string,
  requested: string,
): string | undefined {
  if (!path.isAbsolute(requested)) return undefined;
  let real: string;
  try {
    real = realpathSync(requested);
  } catch {
    return undefined;
  }
  return rootChoices(active, baseRoot).includes(real) ? real : undefined;
}

/** 要求が作業フォルダ以外のルートを指すとき、その実パス。会話のルートでなければ例外。 */
function chosenRoot(active: GitSession, baseRoot: string, raw: unknown): string | undefined {
  const requested =
    typeof raw === 'object' && raw !== null && 'root' in raw
      ? (raw as { root: unknown }).root
      : undefined;
  if (requested === undefined || requested === '') return undefined;
  if (typeof requested !== 'string') throw new Error(stale);
  const real = resolveChoice(active, baseRoot, requested);
  if (real === undefined) throw new Error('選んだリポジトリはこの会話にありません');
  return real === baseRoot ? undefined : real;
}
