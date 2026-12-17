/**
 * Forge Hubのカードに記録したPR番号で、差分・行に結び付いた指摘・先端の版を取得する
 * （Issue #2408）。ブランチ名からは引き直さない。同名ブランチの別PRを拾わないため。
 *
 * 取得の前後で先端を読み、変わっていれば取り直しを求める。差分と先端の版を同じ時点に
 * そろえるため。
 */
import type { CliCommandRunner, ForgeHost } from '../orchestrator/forge';
import { sanitizeForLog } from '../orchestrator/sanitize';
import {
  parseFileHunks,
  parseUnifiedDiff,
  type ReviewDraftSnapshot,
  type ReviewHead,
  type ReviewHunk,
  type ReviewLineComment,
} from './reviewDraft';

export type ReviewHeadResult = ({ ok: true } & ReviewHead) | { ok: false; message: string };
export type ReviewSnapshotResult =
  { ok: true; snapshot: ReviewDraftSnapshot } | { ok: false; message: string };

const SHA_PATTERN = /^[0-9a-f]{7,64}$/iu;
const GITHUB_THREADS_QUERY =
  'query($id:ID!){node(id:$id){... on PullRequest{reviewThreads(first:100){nodes{isResolved path line originalLine comments(first:50){nodes{databaseId url body author{login}}}}}}}}';

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function failure(stderr: string, fallback: string): { ok: false; message: string } {
  const detail = sanitizeForLog(stderr.trim());
  return {
    ok: false,
    message: detail === '' ? fallback : `${fallback}（${detail}）`,
  };
}

/** PRのWeb URLから、リポジトリのWeb URLとPR番号を取り出す。 */
export function splitPullRequestUrl(
  host: ForgeHost,
  url: string,
): { repoId: string; number: number } | undefined {
  const pattern =
    host === 'github'
      ? /^(https:\/\/[^/\s]+\/[^\s]+?)\/pull\/(\d+)\/?$/u
      : /^(https:\/\/[^/\s]+\/[^\s]+?)\/-\/merge_requests\/(\d+)\/?$/u;
  const match = pattern.exec(url);
  if (match === null) return undefined;
  return { repoId: match[1] as string, number: Number(match[2]) };
}

/** PRの先端の版を読む。`prNumber`と違う番号が返れば失敗にする。 */
export async function fetchReviewHead(
  cli: CliCommandRunner,
  host: ForgeHost,
  cwd: string,
  prNumber: number,
): Promise<ReviewHeadResult & { nodeId?: string | undefined }> {
  const result =
    host === 'github'
      ? await cli.run(
          'gh',
          ['pr', 'view', String(prNumber), '--json=number,headRefOid,url,id'],
          cwd,
        )
      : await cli.run('glab', ['api', `projects/:id/merge_requests/${String(prNumber)}`], cwd);
  if (result.code !== 0) {
    return failure(
      result.stderr,
      `PR #${String(prNumber)}の先端を取得できませんでした。アクセス権とPRの状態を確かめて、もう一度開いてください`,
    );
  }
  const data = record(parseJson(result.stdout));
  const sha = str(host === 'github' ? data?.['headRefOid'] : data?.['sha']);
  const url = str(host === 'github' ? data?.['url'] : data?.['web_url']);
  const split = url === undefined ? undefined : splitPullRequestUrl(host, url);
  if (sha === undefined || !SHA_PATTERN.test(sha) || split === undefined) {
    return { ok: false, message: `PR #${String(prNumber)}の先端の応答を読めませんでした。` };
  }
  if (split.number !== prNumber) {
    return { ok: false, message: `PR #${String(prNumber)}とは別のPRが返りました。` };
  }
  const nodeId = host === 'github' ? str(data?.['id']) : undefined;
  return { ok: true, repoId: split.repoId, prNumber, headSha: sha, nodeId };
}

/** GitHubのreviewThreadsの応答から、行に結び付いた指摘を取り出す。 */
export function parseGithubThreadComments(stdout: string): ReviewLineComment[] | undefined {
  const root = record(parseJson(stdout));
  const node = record(record(root?.['data'])?.['node']);
  const threads = record(node?.['reviewThreads'])?.['nodes'];
  if (!Array.isArray(threads)) return undefined;
  const comments: ReviewLineComment[] = [];
  for (const rawThread of threads) {
    const thread = record(rawThread);
    if (thread === undefined) continue;
    const path = str(thread['path']);
    const line = positiveInt(thread['line']) ?? positiveInt(thread['originalLine']);
    const resolved = thread['isResolved'] === true;
    const nodes = record(thread['comments'])?.['nodes'];
    if (!Array.isArray(nodes)) continue;
    for (const rawComment of nodes) {
      const comment = record(rawComment);
      const id = positiveInt(comment?.['databaseId']);
      const body = str(comment?.['body']);
      if (comment === undefined || id === undefined || body === undefined) continue;
      comments.push({
        id: `comment:${String(id)}`,
        author: str(record(comment['author'])?.['login']) ?? '',
        body,
        path,
        line,
        url: str(comment['url']),
        resolved,
      });
    }
  }
  return comments;
}

/** GitLabのdiscussionsの応答から、行に結び付いた指摘（positionを持つnote）を取り出す。 */
export function parseGitlabDiscussionComments(
  stdout: string,
  mergeRequestUrl: string,
): ReviewLineComment[] | undefined {
  const discussions = parseJson(stdout);
  if (!Array.isArray(discussions)) return undefined;
  const comments: ReviewLineComment[] = [];
  for (const rawDiscussion of discussions) {
    const notes = record(rawDiscussion)?.['notes'];
    if (!Array.isArray(notes)) continue;
    for (const rawNote of notes) {
      const note = record(rawNote);
      const position = record(note?.['position']);
      const id = positiveInt(note?.['id']);
      const body = str(note?.['body']);
      if (note === undefined || note['system'] === true || position === undefined) continue;
      if (id === undefined || body === undefined) continue;
      comments.push({
        id: `comment:${String(id)}`,
        author: str(record(note['author'])?.['username']) ?? '',
        body,
        path: str(position['new_path']) ?? str(position['old_path']),
        line: positiveInt(position['new_line']) ?? positiveInt(position['old_line']),
        url: `${mergeRequestUrl}#note_${String(id)}`,
        resolved: note['resolved'] === true,
      });
    }
  }
  return comments;
}

/** GitLabの`/diffs`（配列）または`/changes`（`changes`配列）の応答を差分の塊にする。 */
export function parseGitlabDiffs(stdout: string): ReviewHunk[] | undefined {
  const data = parseJson(stdout);
  const entries = Array.isArray(data) ? data : record(data)?.['changes'];
  if (!Array.isArray(entries)) return undefined;
  const hunks: ReviewHunk[] = [];
  for (const rawEntry of entries) {
    const entry = record(rawEntry);
    const diff = str(entry?.['diff']);
    const path =
      entry?.['deleted_file'] === true
        ? str(entry['old_path'])
        : (str(entry?.['new_path']) ?? str(entry?.['old_path']));
    if (diff === undefined || path === undefined) continue;
    hunks.push(...parseFileHunks(path, diff));
  }
  return hunks;
}

async function fetchGithubParts(
  cli: CliCommandRunner,
  cwd: string,
  prNumber: number,
  nodeId: string | undefined,
): Promise<
  { ok: true; hunks: ReviewHunk[]; comments: ReviewLineComment[] } | { ok: false; message: string }
> {
  const diff = await cli.run('gh', ['pr', 'diff', String(prNumber), '--color=never'], cwd);
  if (diff.code !== 0)
    return failure(diff.stderr, `PR #${String(prNumber)}の差分を取得できませんでした`);
  if (nodeId === undefined) {
    return { ok: false, message: `PR #${String(prNumber)}のIDを読めませんでした。` };
  }
  const threads = await cli.run(
    'gh',
    ['api', 'graphql', '-f', `query=${GITHUB_THREADS_QUERY}`, '-f', `id=${nodeId}`],
    cwd,
  );
  if (threads.code !== 0) {
    return failure(threads.stderr, `PR #${String(prNumber)}のレビュー指摘を取得できませんでした`);
  }
  const comments = parseGithubThreadComments(threads.stdout);
  if (comments === undefined) {
    return {
      ok: false,
      message: `PR #${String(prNumber)}のレビュー指摘の応答を読めませんでした。`,
    };
  }
  return { ok: true, hunks: parseUnifiedDiff(diff.stdout), comments };
}

async function fetchGitlabParts(
  cli: CliCommandRunner,
  cwd: string,
  prNumber: number,
  mergeRequestUrl: string,
): Promise<
  { ok: true; hunks: ReviewHunk[]; comments: ReviewLineComment[] } | { ok: false; message: string }
> {
  const base = `projects/:id/merge_requests/${String(prNumber)}`;
  // `/diffs`はGitLab 15.7から。無い版では`/changes`へ戻る
  let diffs = await cli.run('glab', ['api', `${base}/diffs?per_page=100`], cwd);
  if (diffs.code !== 0) diffs = await cli.run('glab', ['api', `${base}/changes`], cwd);
  if (diffs.code !== 0)
    return failure(diffs.stderr, `MR !${String(prNumber)}の差分を取得できませんでした`);
  const hunks = parseGitlabDiffs(diffs.stdout);
  if (hunks === undefined) {
    return { ok: false, message: `MR !${String(prNumber)}の差分の応答を読めませんでした。` };
  }
  const discussions = await cli.run('glab', ['api', `${base}/discussions?per_page=100`], cwd);
  if (discussions.code !== 0) {
    return failure(
      discussions.stderr,
      `MR !${String(prNumber)}のレビュー指摘を取得できませんでした`,
    );
  }
  const comments = parseGitlabDiscussionComments(discussions.stdout, mergeRequestUrl);
  if (comments === undefined) {
    return {
      ok: false,
      message: `MR !${String(prNumber)}のレビュー指摘の応答を読めませんでした。`,
    };
  }
  return { ok: true, hunks, comments };
}

/** 差分・指摘・先端の版を、同じ時点のものとして取得する。 */
export async function fetchReviewDraftSnapshot(
  cli: CliCommandRunner,
  host: ForgeHost,
  cwd: string,
  prNumber: number,
): Promise<ReviewSnapshotResult> {
  const before = await fetchReviewHead(cli, host, cwd, prNumber);
  if (!before.ok) return before;
  const parts =
    host === 'github'
      ? await fetchGithubParts(cli, cwd, prNumber, before.nodeId)
      : await fetchGitlabParts(
          cli,
          cwd,
          prNumber,
          `${before.repoId}/-/merge_requests/${String(prNumber)}`,
        );
  if (!parts.ok) return parts;
  const after = await fetchReviewHead(cli, host, cwd, prNumber);
  if (!after.ok) return after;
  if (after.headSha !== before.headSha || after.repoId !== before.repoId) {
    return {
      ok: false,
      message: `取得中にPR #${String(prNumber)}が更新されました。もう一度開いてください。`,
    };
  }
  return {
    ok: true,
    snapshot: {
      host,
      repoId: before.repoId,
      prNumber,
      headSha: before.headSha,
      hunks: parts.hunks,
      comments: parts.comments,
    },
  };
}
