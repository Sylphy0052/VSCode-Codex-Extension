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
  REVIEW_SHA_PATTERN,
  type ReviewDraftSnapshot,
  type ReviewHead,
  type ReviewHunk,
  type ReviewLineComment,
} from './reviewDraft';

/** 先端の版。GitHubは指摘の取得に使うPRのノードID（`nodeId`）も持つ。 */
export type ReviewHeadResult =
  ({ ok: true; nodeId?: string | undefined } & ReviewHead) | { ok: false; message: string };
export type ReviewSnapshotResult =
  { ok: true; snapshot: ReviewDraftSnapshot } | { ok: false; message: string };

/** 1回の要求で取る件数（GitHub GraphQLの`first`、GitLab RESTの`per_page`の上限）。 */
const PAGE_SIZE = 100;
/**
 * たどるページ数の上限。指摘のスレッド・差分のファイル・discussionが
 * `PAGE_SIZE * MAX_PAGES`件を超えるPRは、黙って欠けた下書きを作らず失敗にする。
 */
const MAX_PAGES = 20;
/**
 * reviewThreadsをカーソルでたどる。1スレッドのコメントが`PAGE_SIZE`を超えたら失敗にする。
 * 行の境目で項目名がくっつかないよう、空白でつなぐ（Issue #2748）。
 */
const GITHUB_THREADS_QUERY = [
  'query($id:ID!,$after:String){node(id:$id){... on PullRequest{',
  `reviewThreads(first:${String(PAGE_SIZE)},after:$after){pageInfo{hasNextPage endCursor}`,
  'nodes{isResolved path line originalLine',
  `comments(first:${String(PAGE_SIZE)}){pageInfo{hasNextPage}nodes{databaseId url body author{login}}}`,
  '}}}}}',
].join(' ');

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
): Promise<ReviewHeadResult> {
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
  if (sha === undefined || !REVIEW_SHA_PATTERN.test(sha) || split === undefined) {
    return { ok: false, message: `PR #${String(prNumber)}の先端の応答を読めませんでした。` };
  }
  if (split.number !== prNumber) {
    return { ok: false, message: `PR #${String(prNumber)}とは別のPRが返りました。` };
  }
  const nodeId = host === 'github' ? str(data?.['id']) : undefined;
  return { ok: true, repoId: split.repoId, prNumber, headSha: sha, nodeId };
}

/** GitHubのreviewThreadsの応答1ページ分。 */
export interface GithubThreadPage {
  comments: ReviewLineComment[];
  /** 続きのページのカーソル。最後のページなら`undefined`。 */
  nextCursor: string | undefined;
  /** 1スレッドのコメントが1ページに収まらなかった。 */
  hasTruncatedThread: boolean;
}

/** GitHubのreviewThreadsの応答1ページから、行に結び付いた指摘と続きの有無を取り出す。 */
export function parseGithubThreadPage(stdout: string): GithubThreadPage | undefined {
  const root = record(parseJson(stdout));
  const node = record(record(root?.['data'])?.['node']);
  const reviewThreads = record(node?.['reviewThreads']);
  const threads = reviewThreads?.['nodes'];
  if (!Array.isArray(threads)) return undefined;
  const pageInfo = record(reviewThreads?.['pageInfo']);
  const nextCursor = pageInfo?.['hasNextPage'] === true ? str(pageInfo['endCursor']) : undefined;
  if (pageInfo?.['hasNextPage'] === true && nextCursor === undefined) return undefined;
  const comments: ReviewLineComment[] = [];
  let hasTruncatedThread = false;
  for (const rawThread of threads) {
    const thread = record(rawThread);
    if (thread === undefined) continue;
    const path = str(thread['path']);
    const line = positiveInt(thread['line']) ?? positiveInt(thread['originalLine']);
    const resolved = thread['isResolved'] === true;
    const threadComments = record(thread['comments']);
    if (record(threadComments?.['pageInfo'])?.['hasNextPage'] === true) hasTruncatedThread = true;
    const nodes = threadComments?.['nodes'];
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
  return { comments, nextCursor, hasTruncatedThread };
}

/** GitHubのreviewThreadsの応答1ページから、行に結び付いた指摘を取り出す。 */
export function parseGithubThreadComments(stdout: string): ReviewLineComment[] | undefined {
  return parseGithubThreadPage(stdout)?.comments;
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
  const comments: ReviewLineComment[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const args = ['api', 'graphql', '-f', `query=${GITHUB_THREADS_QUERY}`, '-f', `id=${nodeId}`];
    if (cursor !== undefined) args.push('-f', `after=${cursor}`);
    const threads = await cli.run('gh', args, cwd);
    if (threads.code !== 0) {
      return failure(threads.stderr, `PR #${String(prNumber)}のレビュー指摘を取得できませんでした`);
    }
    const parsed = parseGithubThreadPage(threads.stdout);
    if (parsed === undefined) {
      return {
        ok: false,
        message: `PR #${String(prNumber)}のレビュー指摘の応答を読めませんでした。`,
      };
    }
    if (parsed.hasTruncatedThread) return tooManyComments('PR', prNumber);
    comments.push(...parsed.comments);
    cursor = parsed.nextCursor;
    if (cursor === undefined) {
      return { ok: true, hunks: parseUnifiedDiff(diff.stdout), comments };
    }
  }
  return tooManyComments('PR', prNumber);
}

function tooManyComments(kind: 'PR' | 'MR', prNumber: number): { ok: false; message: string } {
  const ref = kind === 'PR' ? `PR #${String(prNumber)}` : `MR !${String(prNumber)}`;
  return {
    ok: false,
    message: `${ref}は差分か指摘が多すぎて、全部を取得できませんでした。一部が欠けた下書きは作りません。`,
  };
}

/** GitLabの配列を返すAPIを、`per_page`と`page`でたどって全件の応答を返す。 */
async function fetchGitlabPages(
  cli: CliCommandRunner,
  cwd: string,
  path: string,
): Promise<
  { ok: true; pages: string[] } | { ok: false; stderr: string } | { ok: false; tooMany: true }
> {
  const pages: string[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const result = await cli.run(
      'glab',
      ['api', `${path}?per_page=${String(PAGE_SIZE)}&page=${String(page)}`],
      cwd,
    );
    if (result.code !== 0) return { ok: false, stderr: result.stderr };
    pages.push(result.stdout);
    const data = parseJson(result.stdout);
    // 配列でなければ解釈側で失敗にする。サーバーが`per_page`を小さく丸めても欠けない
    // よう、件数ではなく空のページで終わりを判断する
    if (!Array.isArray(data) || data.length === 0) return { ok: true, pages };
  }
  return { ok: false, tooMany: true };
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
  const hunks: ReviewHunk[] = [];
  const diffPages = await fetchGitlabPages(cli, cwd, `${base}/diffs`);
  if ('tooMany' in diffPages) return tooManyComments('MR', prNumber);
  if (diffPages.ok) {
    for (const page of diffPages.pages) {
      const parsed = parseGitlabDiffs(page);
      if (parsed === undefined) {
        return { ok: false, message: `MR !${String(prNumber)}の差分の応答を読めませんでした。` };
      }
      hunks.push(...parsed);
    }
  } else {
    // `/diffs`はGitLab 15.7から。無い版では`/changes`へ戻る。両方失敗したら最初の理由を出す
    const changes = await cli.run('glab', ['api', `${base}/changes`], cwd);
    if (changes.code !== 0) {
      return failure(diffPages.stderr, `MR !${String(prNumber)}の差分を取得できませんでした`);
    }
    // 大きなMRでは`/changes`が差分を切り詰め、`overflow`を立てる
    if (record(parseJson(changes.stdout))?.['overflow'] === true) {
      return tooManyComments('MR', prNumber);
    }
    const parsed = parseGitlabDiffs(changes.stdout);
    if (parsed === undefined) {
      return { ok: false, message: `MR !${String(prNumber)}の差分の応答を読めませんでした。` };
    }
    hunks.push(...parsed);
  }
  const discussionPages = await fetchGitlabPages(cli, cwd, `${base}/discussions`);
  if ('tooMany' in discussionPages) return tooManyComments('MR', prNumber);
  if (!discussionPages.ok) {
    return failure(
      discussionPages.stderr,
      `MR !${String(prNumber)}のレビュー指摘を取得できませんでした`,
    );
  }
  const comments: ReviewLineComment[] = [];
  for (const page of discussionPages.pages) {
    const parsed = parseGitlabDiscussionComments(page, mergeRequestUrl);
    if (parsed === undefined) {
      return {
        ok: false,
        message: `MR !${String(prNumber)}のレビュー指摘の応答を読めませんでした。`,
      };
    }
    comments.push(...parsed);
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
  // 先端の版とリポジトリだけを比べる。取得中のbaseの更新や、force-pushで同じ版へ戻った
  // 場合（A→B→A）は見分けられない。どちらも取得中の短い間に限られるので許容する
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
