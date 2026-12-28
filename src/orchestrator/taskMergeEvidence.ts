import { detectForgeHost, type ForgeHost } from './forge';
import type { RoadmapRunForgePorts } from './roadmapRunForge';
import type { OrchestratedTask } from './taskRunState';

export interface MergeRepository {
  forge: ForgeHost;
  host: string;
  path: string;
}

export type MergeEvidence =
  { ok: true; repository: MergeRepository } | { ok: false; reason: string };

export function repositoryFromRemote(remote: string): MergeRepository | undefined {
  const forge = detectForgeHost(remote);
  const scp = /^[^@\s]+@([^:/\s]+):([^\s]+)$/u.exec(remote);
  if (forge === undefined) {
    return undefined;
  }
  try {
    const url = new URL(scp === null ? remote : `ssh://${scp[1]}/${scp[2]}`);
    const path = url.pathname
      .replace(/^\//u, '')
      .replace(/\/?$/u, '')
      .replace(/\.git$/u, '');
    return /^[\w.-]+(?:\/[\w.-]+)+$/u.test(path) ? { forge, host: url.hostname, path } : undefined;
  } catch {
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout) as unknown;
  } catch {
    return undefined;
  }
}

function oid(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value);
}

type MergeDetails = {
  merged: boolean;
  branch: unknown;
  base: unknown;
  head: unknown;
  commit: unknown;
  linked: boolean;
};

async function readMergeDetails(
  ports: RoadmapRunForgePorts,
  root: string,
  repository: MergeRepository,
  task: OrchestratedTask,
): Promise<MergeDetails | undefined> {
  const { pullRequest: pr, issueNumber } = task;
  if (
    pr === undefined ||
    !Number.isSafeInteger(pr.number) ||
    pr.number < 1 ||
    issueNumber === undefined ||
    !Number.isSafeInteger(issueNumber) ||
    issueNumber < 1
  ) {
    return undefined;
  }
  const { forge, host, path } = repository;
  const repoUrl = `https://${host}/${path}`;
  const prPath = forge === 'github' ? 'pull' : '-/merge_requests';
  const expectedUrl = `${repoUrl}/${prPath}/${String(pr.number)}`;
  const sameUrl = (value: unknown, expected: string): boolean =>
    typeof value === 'string' &&
    (forge === 'github' ? value.toLowerCase() === expected.toLowerCase() : value === expected);
  if (!sameUrl(pr.url, expectedUrl)) {
    return undefined;
  }

  if (forge === 'github') {
    const result = await ports.cli.run(
      'gh',
      [
        'pr',
        'view',
        String(pr.number),
        '--repo',
        `${host}/${path}`,
        '--json',
        'number,url,state,isCrossRepository,baseRefName,headRefName,headRefOid,mergeCommit,closingIssuesReferences',
      ],
      root,
    );
    const prData = record(readJson(result.stdout));
    if (
      result.code !== 0 ||
      prData?.number !== pr.number ||
      !sameUrl(prData.url, expectedUrl) ||
      prData.isCrossRepository !== false
    ) {
      return undefined;
    }
    const references = prData.closingIssuesReferences;
    return {
      merged: prData.state === 'MERGED',
      branch: prData.headRefName,
      base: prData.baseRefName,
      head: prData.headRefOid,
      commit: record(prData.mergeCommit)?.oid,
      linked:
        Array.isArray(references) &&
        references.some((entry: unknown) => {
          const issue = record(entry);
          return (
            issue?.number === issueNumber &&
            sameUrl(issue.url, `${repoUrl}/issues/${String(issueNumber)}`)
          );
        }),
    };
  }

  const endpoint = `projects/${encodeURIComponent(path)}/merge_requests/${String(pr.number)}`;
  const result = await ports.cli.run('glab', ['api', '--hostname', host, endpoint], root);
  const mr = record(readJson(result.stdout));
  if (
    result.code !== 0 ||
    mr?.iid !== pr.number ||
    !sameUrl(mr.web_url, expectedUrl) ||
    typeof mr.target_project_id !== 'number' ||
    mr.source_project_id !== mr.target_project_id
  ) {
    return undefined;
  }
  const references = await ports.cli.run(
    'glab',
    ['api', '--hostname', host, `${endpoint}/closes_issues`],
    root,
  );
  const issues = readJson(references.stdout);
  return {
    merged: mr.state === 'merged',
    branch: mr.source_branch,
    base: mr.target_branch,
    head: mr.sha,
    commit: mr.merge_commit_sha,
    linked:
      references.code === 0 &&
      Array.isArray(issues) &&
      issues.some((entry: unknown) => {
        const issue = record(entry);
        return (
          issue?.iid === issueNumber &&
          issue.project_id === mr.target_project_id &&
          sameUrl(issue.web_url, `${repoUrl}/-/issues/${String(issueNumber)}`)
        );
      }),
  };
}

/** 同じリポジトリのPR・Issueの紐付けと、リモートのベースに含まれる通常マージを照合する。 */
export async function fetchMergeEvidence(
  ports: RoadmapRunForgePorts,
  root: string,
  task: OrchestratedTask,
): Promise<MergeEvidence> {
  const fail = (reason: string): MergeEvidence => ({ ok: false, reason });
  const origin = await ports.git.run(['remote', 'get-url', 'origin'], root);
  const repository = origin.code === 0 ? repositoryFromRemote(origin.stdout.trim()) : undefined;
  const details =
    repository === undefined ? undefined : await readMergeDetails(ports, root, repository, task);
  if (
    repository === undefined ||
    details === undefined ||
    task.branch === undefined ||
    details.branch !== task.branch
  ) {
    return fail('originと記録済みのPR・ブランチの対応を確認できない');
  }
  if (!details.merged) {
    return fail('記録済みのPRがマージ済みであることを確認できない');
  }
  if (!details.linked) {
    return fail('PRと同じリポジトリの関連Issueを確認できない');
  }
  const { base, commit, head } = details;
  if (typeof base !== 'string' || !oid(commit) || !oid(head)) {
    return fail('PRのベースブランチ・マージコミット・マージ時のHEADを確認できない');
  }
  const ref = `refs/heads/${base}`;
  const validRef = await ports.git.run(['check-ref-format', ref], root);
  if (validRef.code !== 0) {
    return fail('PRのベースブランチを確認できない');
  }
  const remote = await ports.git.run(['ls-remote', '--exit-code', '--refs', 'origin', ref], root);
  const [baseTip, remoteRef] = remote.stdout.trim().split('\t');
  if (remote.code !== 0 || !oid(baseTip) || remoteRef !== ref) {
    return fail('originのベースブランチの先頭を確認できない');
  }
  // 観測した先頭SHAを使う。FETCH_HEADやローカルのorigin追跡refを判定に使わない。
  const fetched = await ports.git.run(
    ['fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', 'origin', ref],
    root,
  );
  if (fetched.code !== 0) {
    return fail('originのベースブランチを取得できない');
  }
  const parents = await ports.git.run(['rev-list', '--parents', '-n', '1', commit], root);
  const [observedCommit, baseParent, headParent, extraParent] = parents.stdout.trim().split(/\s+/u);
  if (
    parents.code !== 0 ||
    observedCommit !== commit ||
    !oid(baseParent) ||
    headParent !== head ||
    extraParent !== undefined
  ) {
    return fail('PRのHEADを第2親とする2親のマージコミットを確認できない');
  }
  const ancestry = await ports.git.run(['merge-base', '--is-ancestor', commit, baseTip], root);
  return ancestry.code === 0
    ? { ok: true, repository }
    : fail('マージコミットがoriginのベースブランチに含まれることを確認できない');
}
