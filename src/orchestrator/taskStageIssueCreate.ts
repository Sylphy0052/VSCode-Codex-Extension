/**
 * `issueCreate`の工程をモデルを使わずに行う（Issue #2339）。`issuePlan`が作った下書きを、
 * 下書きを作ったときのリポジトリへ1件だけ起票する。起票の応答を失っても二重に作らないよう、
 * 本文に目印を付け、起票の前と失敗の後にIssueの一覧を引き直す。
 */
import { redactCredentials } from '../secondOpinion/redact';
import { createIssue, parsePullRequestNumberFromUrl, type ForgeFileSystemPort } from './forge';
import type { RoadmapRunForgePorts } from './roadmapRunForge';
import { stripControlChars, stripControlCharsPreservingNewlines } from './sanitize';
import { repositoryFromRemote, type MergeRepository } from './taskMergeEvidence';

/** 起票の直後に起票済みかを調べる、新しい順のIssueの件数。 */
const RECENT_ISSUE_LIMIT = 100;
/** やり直しで調べる件数。前の起票から時間が空き、間に他のIssueが増えていることがある。 */
const RETRY_ISSUE_LIMIT = 1000;
/** GitLabのAPIが1ページで返す最大件数。 */
const GITLAB_PAGE_SIZE = 100;

export interface FiledIssue {
  number: number;
  title: string;
  body: string;
}

export interface IssueFilingPorts {
  /** originのリポジトリ。GitHub / GitLabと判別できなければ`undefined`。 */
  resolveRepository(repoRoot: string): Promise<MergeRepository | undefined>;
  /** 閉じたものを含む直近`limit`件のIssue。読めなければ`undefined`（0件とは区別する）。 */
  listRecentIssues(
    repoRoot: string,
    repository: MergeRepository,
    limit: number,
  ): Promise<readonly FiledIssue[] | undefined>;
  createIssue(
    repoRoot: string,
    repository: MergeRepository,
    issue: { title: string; body: string },
  ): Promise<{ ok: true; issueNumber: number } | { ok: false; message: string }>;
  wait(ms: number): Promise<void>;
}

export interface FileIssueRequest {
  repoRoot: string;
  runId: string;
  taskId: string;
  draft: { title: string; body: string; repository: MergeRepository };
  /** やり直しのときだけ渡す。 */
  retry?: {
    /** 前の実行回の起票がまだ終わっていない可能性がある残り時間。 */
    settleMs: number;
    /** 前の実行回が目印を付けない以前の版のセッションなら`true`。題の一致で起票済みと扱う。 */
    adoptByTitle: boolean;
  };
}

export type FileIssueResult =
  | { kind: 'filed'; issueNumber: number; title: string }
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
  const { repoRoot, draft, retry } = request;
  const failed = (message: string): FileIssueResult => ({ kind: 'failed', message });
  const title = stripControlChars(draft.title.trim());
  const draftBody = normalizeBody(stripControlCharsPreservingNewlines(draft.body));
  if (title === '' || draftBody === '') {
    return failed('Issueの下書きのタイトルか本文が空');
  }
  // 公開repoへ出ると取り消せない。伏せて出すと承認した本文と変わるので、起票せず人へ回す
  const credentials = redactCredentials(`${title}\n${draftBody}`);
  if (credentials.total > 0) {
    return failed(
      `Issueの下書きに認証情報らしい文字列があるため起票しない（${Object.keys(credentials.counts).join('、')}）`,
    );
  }
  const repository = await ports.resolveRepository(repoRoot);
  if (repository === undefined) {
    return failed('originから起票先のリポジトリを判別できない');
  }
  if (!sameRepository(draft.repository, repository)) {
    return failed(
      `originが下書きを作ったときのリポジトリ（${draft.repository.host}/${draft.repository.path}）と違うため起票しない`,
    );
  }
  const marker = `<!-- task-run-issue: ${request.runId}/${request.taskId} -->`;
  const isFiled = (issue: FiledIssue): boolean =>
    issue.title.trim() === title && (issue.body.includes(marker) || retry?.adoptByTitle === true);
  const findFiled = async (
    limit: number,
  ): Promise<{ issueNumber: number | undefined } | undefined> => {
    const issues = await ports.listRecentIssues(repoRoot, repository, limit);
    if (issues === undefined) {
      return undefined;
    }
    const numbers = issues.filter(isFiled).map((issue) => issue.number);
    return { issueNumber: numbers.length === 0 ? undefined : Math.min(...numbers) };
  };
  const filed = (issueNumber: number): FileIssueResult => ({
    kind: 'filed',
    issueNumber,
    title,
  });

  // 前の実行回（別のウィンドウのことがある）の起票が終わるのを待ってから調べる
  if (retry !== undefined && retry.settleMs > 0) {
    await ports.wait(retry.settleMs);
  }
  const before = await findFiled(retry === undefined ? RECENT_ISSUE_LIMIT : RETRY_ISSUE_LIMIT);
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
  const after = await findFiled(RECENT_ISSUE_LIMIT);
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

/**
 * GitLabは本文の行頭の`/assign`などを操作として実行する（quick action）。下書きはモデルの出力なので、
 * 文字として表示されるよう`/`をエスケープする。コードブロックの中は実行されないので触らない。
 */
export function escapeQuickActions(body: string): string {
  let fence: string | undefined;
  return body
    .split('\n')
    .map((line) => {
      const mark = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
      if (fence !== undefined) {
        if (mark?.startsWith(fence) === true && line.trim() === mark) {
          fence = undefined;
        }
        return line;
      }
      if (mark !== undefined) {
        fence = mark;
        return line;
      }
      return line.replace(/^(\s*)\/(?=[a-z])/iu, '$1\\/');
    })
    .join('\n');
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
    async listRecentIssues(repoRoot, { forge, host, path }, limit) {
      if (forge === 'github') {
        const result = await ports.cli.run(
          'gh',
          [
            'issue',
            'list',
            `--repo=${host}/${path}`,
            '--state=all',
            `--limit=${String(limit)}`,
            '--json=number,title,body',
          ],
          repoRoot,
        );
        return result.code === 0 ? parseIssueList(result.stdout, forge) : undefined;
      }
      const issues: FiledIssue[] = [];
      for (let page = 1; issues.length < limit; page += 1) {
        const result = await ports.cli.run(
          'glab',
          [
            'api',
            '--hostname',
            host,
            `projects/${encodeURIComponent(path)}/issues?scope=all&state=all&order_by=created_at&sort=desc&per_page=${String(GITLAB_PAGE_SIZE)}&page=${String(page)}`,
          ],
          repoRoot,
        );
        const rows = result.code === 0 ? parseIssueList(result.stdout, forge) : undefined;
        if (rows === undefined) {
          return undefined;
        }
        issues.push(...rows);
        if (rows.length < GITLAB_PAGE_SIZE) {
          break;
        }
      }
      return issues;
    },
    async createIssue(repoRoot, repository, issue) {
      const outcome = await createIssue(
        { cli: ports.cli, fs },
        {
          host: repository.forge,
          cwd: repoRoot,
          repository,
          title: issue.title,
          body: repository.forge === 'gitlab' ? escapeQuickActions(issue.body) : issue.body,
        },
      );
      if (!outcome.ok) {
        return { ok: false, message: outcome.message };
      }
      // 名前はPR向けだが、URLの末尾の番号を取るだけなのでIssueにも使える
      const issueNumber =
        outcome.url === undefined ? undefined : parsePullRequestNumberFromUrl(outcome.url);
      return issueNumber === undefined
        ? { ok: false, message: '起票したIssueの番号を取れない' }
        : { ok: true, issueNumber };
    },
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}
