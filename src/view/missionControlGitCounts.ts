import { realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { nodeGitCommandRunner } from '../orchestrator/worktree';
import type { McGitCounts, McSession } from '../webview/missionControl/protocol';
import { withSafeGitConfig } from './missionControlGit';

const git = withSafeGitConfig(nodeGitCommandRunner);
const limit = 200;
const options = {
  env: {
    GIT_OPTIONAL_LOCKS: '0',
    // cwdは確認済みの作業ツリー。壊れた.gitでも親のリポジトリを探索させない。
    GIT_DIR: '.git',
    GIT_WORK_TREE: '.',
    GIT_COMMON_DIR: undefined,
    GIT_INDEX_FILE: undefined,
    GIT_NO_LAZY_FETCH: '1',
  },
};

// repoKeyは別worktreeもまとめる。許可範囲の中で最初に見つかる.gitまでに限定する。
async function worktreeRoot(cwd: string, folders: readonly string[]): Promise<string | undefined> {
  if (!folders.length || !path.isAbsolute(cwd)) return undefined;
  const dir = await realpath(cwd);
  for (const root of folders) {
    const relative = path.relative(root, dir);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep))
      continue;
    for (let current = dir; ; current = path.dirname(current)) {
      try {
        const entry = await stat(path.join(current, '.git'));
        if (entry.isDirectory() || entry.isFile()) return current;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (current === root || current === path.dirname(current)) break;
    }
  }
  return undefined;
}

// porcelain v2 -z。改名は移動先の後ろに旧名がもう1レコード続く。
function parseStatus(stdout: string) {
  const paths = new Set<string>();
  const headers = new Map<string, string>();
  const records = stdout.split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    if (record.startsWith('# ')) {
      const end = record.indexOf(' ', 2);
      headers.set(record.slice(2, end), record.slice(end + 1));
      continue;
    }
    const kind = record[0];
    const fields = kind === '1' ? 8 : kind === '2' ? 9 : kind === 'u' ? 10 : kind === '?' ? 1 : 0;
    if (fields === 0) throw new Error('不明なGit statusレコード');
    const file = record.split(' ').slice(fields).join(' ');
    if (!file) throw new Error('Git statusのパスがありません');
    paths.add(file);
    if (kind === '2') i++;
  }
  return { paths, headers };
}

async function gitCounts(root: string, previous?: McGitCounts): Promise<McGitCounts> {
  const failed: McGitCounts = { checkedAt: Date.now(), upstreamState: 'failed' };
  try {
    const args = [
      'status',
      '--porcelain=v2',
      '--renames',
      '-z',
      '-uall',
      '--ignore-submodules=none',
    ];
    let status = await git.run([...args, '--branch', '--ahead-behind'], root, options);
    // 履歴の照会だけが失敗した場合も、今回の変更ファイルは取得する。
    if (status.code !== 0) status = await git.run(args, root, options);
    if (status.code !== 0) throw new Error('Git statusを取得できません');
    const { paths, headers } = parseStatus(status.stdout);
    failed.changedCount = paths.size;
    failed.changedPaths = [...paths].slice(0, limit);
    const head = headers.get('branch.oid');
    if (head === '(initial)') return { ...failed, upstreamState: 'unborn' };
    if (!head || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head) || !headers.has('branch.head'))
      return failed;
    if (headers.get('branch.head') === '(detached)')
      return { ...failed, upstreamState: 'detached' };
    if (!headers.has('branch.upstream')) return { ...failed, upstreamState: 'unconfigured' };
    const match = /^\+(\d+) -\d+$/u.exec(headers.get('branch.ab') ?? '');
    if (!match) return failed;
    const ahead = Number(match[1]);
    const commits: string[] = [];
    if (ahead > 0) {
      const log = await git.run(
        [
          'log',
          '--no-show-signature',
          '--no-notes',
          '--no-color',
          '--format=%h %s',
          '-n',
          String(limit),
          `@{upstream}..${head}`,
          '--',
        ],
        root,
        options,
      );
      if (log.code !== 0) return failed;
      commits.push(...log.stdout.trimEnd().split('\n'));
      if (commits.length !== Math.min(ahead, limit)) return failed;
    }
    return { ...failed, upstreamState: 'available', ahead, commits };
  } catch {
    if (failed.changedPaths === undefined && previous?.changedPaths !== undefined) {
      return {
        ...failed,
        checkedAt: previous.checkedAt,
        changedPaths: previous.changedPaths,
        changedCount: previous.changedCount ?? previous.changedPaths.length,
        changesStale: true,
      };
    }
    return failed;
  }
}

// 表示中の会話だけを対象にし、同じ作業ツリーを共有する行には同一の結果を渡す。
export class GitCountsTracker {
  private roots = new Map<string, McGitCounts>();
  private byCwd = new Map<string, McGitCounts>();
  private signature = '';
  private due = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private generation = 0;

  constructor(private readonly refresh: () => void) {}

  stop(): void {
    clearTimeout(this.timer);
    this.generation++;
    this.signature = '';
    this.byCwd.clear();
    this.roots.clear();
  }

  observe(sessions: Pick<McSession, 'cwdFull' | 'gitCounts'>[], folders: readonly string[]): void {
    const cwds = [...new Set(sessions.map((s) => s.cwdFull))].sort();
    const signature = JSON.stringify([folders, cwds]);
    if (signature !== this.signature || this.due) {
      if (signature !== this.signature) this.byCwd.clear();
      this.due = false;
      clearTimeout(this.timer);
      this.signature = signature;
      const generation = ++this.generation;
      if (cwds.length === 0) this.roots.clear();
      if (cwds.length > 0) void this.update(cwds, folders, generation);
    }
    for (const session of sessions) session.gitCounts = this.byCwd.get(session.cwdFull);
  }

  private async update(
    cwds: string[],
    folders: readonly string[],
    generation: number,
  ): Promise<void> {
    const roots = new Map<string, McGitCounts>();
    const results = new Map<string, McGitCounts>();
    const resolved = await Promise.allSettled(folders.map((folder) => realpath(folder)));
    const allowed = resolved.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : [],
    );
    for (const cwd of cwds) {
      try {
        const root = await worktreeRoot(cwd, allowed);
        if (generation !== this.generation) return;
        if (root === undefined) {
          results.set(cwd, { checkedAt: Date.now(), upstreamState: 'outside' });
          continue;
        }
        const counts = roots.get(root) ?? (await gitCounts(root, this.roots.get(root)));
        if (generation !== this.generation) return;
        roots.set(root, counts);
        results.set(cwd, counts);
      } catch {
        results.set(cwd, { checkedAt: Date.now(), upstreamState: 'failed' });
      }
    }
    if (generation !== this.generation) return;
    this.roots = roots;
    this.byCwd = results;
    this.timer = setTimeout(() => {
      this.due = true;
      this.refresh();
    }, 15_000);
    this.refresh();
  }
}
