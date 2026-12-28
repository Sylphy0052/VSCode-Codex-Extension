/**
 * `issueCreate`の工程をモデルを使わずに行う（Issue #2339）。`issuePlan`が作った下書きを、
 * 下書きを作ったときのリポジトリへ1件だけ起票する。起票の応答を失っても二重に作らないよう、
 * 本文に目印を付け、起票の前と失敗の後にIssueの一覧を引き直す。
 */
import { createIssue, parsePullRequestNumberFromUrl, type ForgeFileSystemPort } from './forge';
import type { RoadmapRunForgePorts } from './roadmapRunForge';
import { stripControlChars, stripControlCharsPreservingNewlines } from './sanitize';
import { repositoryFromRemote, type MergeRepository } from './taskMergeEvidence';

/** 起票済みかを調べる、新しい順のIssueの件数。 */
const RECENT_ISSUE_LIMIT = 100;

export interface FiledIssue {
  number: number;
  title: string;
  body: string;
}

export interface IssueFilingPorts {
  /** originのリポジトリ。GitHub / GitLabと判別できなければ`undefined`。 */
  resolveRepository(repoRoot: string): Promise<MergeRepository | undefined>;
  /** 閉じたものを含む直近のIssue。読めなければ`undefined`（0件とは区別する）。 */
  listRecentIssues(
    repoRoot: string,
    repository: MergeRepository,
  ): Promise<readonly FiledIssue[] | undefined>;
  createIssue(
    repoRoot: string,
    repository: MergeRepository,
    issue: { title: string; body: string },
  ): Promise<{ ok: true; issueNumber: number } | { ok: false; message: string }>;
}

export interface FileIssueRequest {
  repoRoot: string;
  runId: string;
  taskId: string;
  draft: { title: string; body: string; repository?: MergeRepository };
}

export type FileIssueResult =
  | { kind: 'filed'; issueNumber: number; repository: MergeRepository }
  | { kind: 'failed'; message: string }
  /** 起票する前に、工程が止められた・やり直された。 */
  | { kind: 'cancelled' };

function normalizeBody(body: string): string {
  return body.replace(/\r\n/gu, '\n').trim();
}

function sameRepository(a: MergeRepository, b: MergeRepository): boolean {
  return (
    a.forge === b.forge &&
    a.host.toLowerCase() === b.host.toLowerCase() &&
    a.path.toLowerCase() === b.path.toLowerCase()
  );
}

export async function fileApprovedIssue(
  ports: IssueFilingPorts,
  request: FileIssueRequest,
  stillWanted: () => boolean,
): Promise<FileIssueResult> {
  const { repoRoot, draft } = request;
  const failed = (message: string): FileIssueResult => ({ kind: 'failed', message });
  const title = stripControlChars(draft.title.trim());
  const draftBody = normalizeBody(stripControlCharsPreservingNewlines(draft.body));
  if (title === '' || draftBody === '') {
    return failed('Issueの下書きのタイトルか本文が空');
  }
  const repository = await ports.resolveRepository(repoRoot);
  if (repository === undefined) {
    return failed('originから起票先のリポジトリを判別できない');
  }
  if (draft.repository !== undefined && !sameRepository(draft.repository, repository)) {
    return failed(
      `originが下書きを作ったときのリポジトリ（${draft.repository.host}/${draft.repository.path}）と違うため起票しない`,
    );
  }
  const marker = `<!-- task-run-issue: ${request.runId}/${request.taskId} -->`;
  // タイトルに加えて、目印か本文全体が一致するものだけを起票済みと扱う
  const findFiled = async (): Promise<{ issueNumber: number | undefined } | undefined> => {
    const issues = await ports.listRecentIssues(repoRoot, repository);
    if (issues === undefined) {
      return undefined;
    }
    const numbers = issues
      .filter(
        (issue) =>
          issue.title.trim() === title &&
          (issue.body.includes(marker) || normalizeBody(issue.body) === draftBody),
      )
      .map((issue) => issue.number);
    return { issueNumber: numbers.length === 0 ? undefined : Math.min(...numbers) };
  };
  const filed = (issueNumber: number): FileIssueResult => ({
    kind: 'filed',
    issueNumber,
    repository,
  });

  const before = await findFiled();
  if (before === undefined) {
    return failed('起票済みのIssueが無いか確かめられないため起票しない');
  }
  if (before.issueNumber !== undefined) {
    return filed(before.issueNumber);
  }
  if (!stillWanted()) {
    return { kind: 'cancelled' };
  }
  const created = await ports.createIssue(repoRoot, repository, {
    title,
    body: `${draftBody}\n\n${marker}\n`,
  });
  if (created.ok) {
    return filed(created.issueNumber);
  }
  // 起票できたのに応答を失った場合を拾う
  const after = await findFiled();
  return after?.issueNumber === undefined
    ? failed(`Issueを起票できなかった: ${created.message}`)
    : filed(after.issueNumber);
}

function parseIssueList(stdout: string, forge: MergeRepository['forge']): FiledIssue[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  return parsed.flatMap((item: unknown) => {
    if (typeof item !== 'object' || item === null) {
      return [];
    }
    const row = item as Record<string, unknown>;
    const number = forge === 'github' ? row['number'] : row['iid'];
    const body = forge === 'github' ? row['body'] : row['description'];
    return typeof number === 'number' && typeof row['title'] === 'string'
      ? [{ number, title: row['title'], body: typeof body === 'string' ? body : '' }]
      : [];
  });
}

/** `git`と`gh`／`glab`で起票の口を作る。 */
export function createIssueFilingPorts(
  ports: RoadmapRunForgePorts,
  fs: ForgeFileSystemPort,
): IssueFilingPorts {
  return {
    async resolveRepository(repoRoot) {
      const remote = await ports.git.run(['remote', 'get-url', 'origin'], repoRoot);
      return remote.code === 0 ? repositoryFromRemote(remote.stdout.trim()) : undefined;
    },
    async listRecentIssues(repoRoot, { forge, host, path }) {
      const result =
        forge === 'github'
          ? await ports.cli.run(
              'gh',
              [
                'issue',
                'list',
                `--repo=${host}/${path}`,
                '--state=all',
                `--limit=${String(RECENT_ISSUE_LIMIT)}`,
                '--json=number,title,body',
              ],
              repoRoot,
            )
          : await ports.cli.run(
              'glab',
              [
                'api',
                '--hostname',
                host,
                `projects/${encodeURIComponent(path)}/issues?scope=all&state=all&order_by=created_at&sort=desc&per_page=${String(RECENT_ISSUE_LIMIT)}`,
              ],
              repoRoot,
            );
      return result.code === 0 ? parseIssueList(result.stdout, forge) : undefined;
    },
    async createIssue(repoRoot, repository, issue) {
      const outcome = await createIssue(
        { cli: ports.cli, fs },
        { host: repository.forge, cwd: repoRoot, repository, ...issue },
      );
      if (!outcome.ok) {
        return { ok: false, message: outcome.message };
      }
      const issueNumber =
        outcome.url === undefined ? undefined : parsePullRequestNumberFromUrl(outcome.url);
      return issueNumber === undefined
        ? { ok: false, message: '起票したIssueの番号を取れない' }
        : { ok: true, issueNumber };
    },
  };
}
