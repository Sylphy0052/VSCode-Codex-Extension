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

/** 一覧の1ページの件数（GitHub・GitLabのAPIの上限）。 */
const ISSUE_PAGE_SIZE = 100;
/** 読むページ数の上限。超えたら起票済みかを確かめられないものとして扱う。 */
const MAX_ISSUE_PAGES = 50;
/** 手元の時計がforgeより進んでいても見落とさないよう、一覧の起点を早める幅。 */
const CLOCK_MARGIN_MS = 60 * 60 * 1000;
/** 題の一致で引き継ぐときに見込む時計のずれ。無関係なIssueを拾わないよう、上より狭くする。 */
const ADOPT_MARGIN_MS = 5 * 60 * 1000;
/** 秘密鍵の開始行。`redactCredentials`は終了行まで揃ったものだけを見るので、断片もここで止める。 */
const PRIVATE_KEY_HEADER = /-----BEGIN [A-Z ]*PRIVATE KEY/u;

export interface FiledIssue {
  number: number;
  title: string;
  body: string;
  /** ISO8601。 */
  createdAt: string;
  /** 起票者のユーザー名。応答から読めなければ`undefined`。 */
  author?: string | undefined;
}

export interface IssueFilingPorts {
  /** originのリポジトリ。GitHub / GitLabと判別できなければ`undefined`。 */
  resolveRepository(repoRoot: string): Promise<MergeRepository | undefined>;
  /** `since`以降に作られたIssue（閉じたものを含む）。読めなければ`undefined`（0件とは区別する）。 */
  listIssuesSince(
    repoRoot: string,
    repository: MergeRepository,
    since: Date,
  ): Promise<readonly FiledIssue[] | undefined>;
  /** CLIでログインしている利用者の名前。読めなければ`undefined`。 */
  currentUser(repoRoot: string, repository: MergeRepository): Promise<string | undefined>;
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
  /**
   * runを始めた時刻。これより前のIssueは起票済みの候補にしない。工程の時刻は、古い状態を持つ別の
   * ウィンドウでは残っていないことがあるので使わない。
   */
  runStartedAt: Date;
  /** やり直しのときだけ渡す。 */
  retry?: {
    /** 前の実行回の起票がまだ終わっていない可能性がある残り時間。 */
    settleMs: number;
    /**
     * 目印を付けない以前の版のセッションが始めた時刻。これ以降に自分が作ったIssueは、題の一致で
     * 起票済みと扱う。以前の版の実行回が無ければ`undefined`。
     */
    adoptByTitleSince: Date | undefined;
  };
}

export type FileIssueResult =
  | { kind: 'filed'; issueNumber: number; title: string }
  /** `humanOnly`は、人だけにやり直しを選ばせる失敗。 */
  | { kind: 'failed'; message: string; humanOnly?: true }
  /** 起票する前に、工程が止められた・やり直された。 */
  | { kind: 'cancelled' };

function normalizeBody(body: string): string {
  return body.replace(/\r\n?/gu, '\n').trim();
}

function sameRepository(a: MergeRepository, b: MergeRepository): boolean {
  return (
    a.forge === b.forge &&
    a.host.toLowerCase() === b.host.toLowerCase() &&
    a.path.toLowerCase() === b.path.toLowerCase()
  );
}

/**
 * GitLabの`@all`はプロジェクトの全員への通知になる版がある。下書きはモデルの出力なので、`@`を全角に
 * して通知にしない（不可視文字を挟む方法は、起票前の整形で消えるため使えない）。`@all-hands`や
 * `@all/x`のような別の名前は触らない。
 */
export function disableAllMention(text: string): string {
  return text.replace(/(?<!\w)@(?=all(?!\w|[-./]\w))/giu, '＠');
}

/** 起票する形に整える。検査もこの形に対して行う（不可視文字で分断した値を見落とさない）。 */
function cleanDraft(draft: { title: string; body: string }): { title: string; body: string } {
  return {
    title: stripControlChars(draft.title).trim(),
    body: normalizeBody(stripControlCharsPreservingNewlines(draft.body)),
  };
}

/**
 * 下書きに含まれる認証情報らしい文字列の種類（値は返さない）。無ければ`undefined`。公開repoへ出ると
 * 取り消せず、伏せて出すと承認した本文と変わるので、見つけたら起票しない。普通の文を誤って拾うことが
 * あるため、書き直せる`issuePlan`の報告でも確かめる。
 */
export function findDraftCredentials(draft: { title: string; body: string }): string | undefined {
  const { title, body } = cleanDraft(draft);
  const text = `${title}\n${body}`;
  const kinds = Object.keys(redactCredentials(text).counts);
  if (kinds.length > 0) {
    return kinds.join('、');
  }
  return PRIVATE_KEY_HEADER.test(text) ? '秘密鍵' : undefined;
}

export async function fileApprovedIssue(
  ports: IssueFilingPorts,
  request: FileIssueRequest,
  stillWanted: () => boolean,
): Promise<FileIssueResult> {
  const { repoRoot, draft, retry } = request;
  const failed = (message: string): FileIssueResult => ({ kind: 'failed', message });
  const needsHuman = (message: string): FileIssueResult => ({
    kind: 'failed',
    message,
    humanOnly: true,
  });
  const guard = draft.repository.forge === 'gitlab' ? disableAllMention : (text: string) => text;
  const cleaned = cleanDraft(draft);
  const title = guard(cleaned.title);
  const draftBody = guard(cleaned.body);
  if (title === '' || draftBody === '') {
    return failed('Issueの下書きのタイトルか本文が空');
  }
  const credentials = findDraftCredentials(draft);
  if (credentials !== undefined) {
    return needsHuman(`Issueの下書きに認証情報らしい文字列があるため起票しない（${credentials}）`);
  }
  const repository = await ports.resolveRepository(repoRoot);
  if (repository === undefined) {
    return failed('originから起票先のリポジトリを判別できない');
  }
  if (!sameRepository(draft.repository, repository)) {
    return needsHuman(
      `originが下書きを作ったときのリポジトリ（${draft.repository.host}/${draft.repository.path}）と違うため起票しない`,
    );
  }
  const marker = `<!-- task-run-issue: ${request.runId}/${request.taskId} -->`;
  const adoptSince = retry?.adoptByTitleSince;
  // 題の一致だけでは他人の同じ題のIssueを拾いうるので、起票者が自分のものに限る
  const me =
    adoptSince === undefined
      ? undefined
      : (await ports.currentUser(repoRoot, repository))?.toLowerCase();
  if (adoptSince !== undefined && me === undefined) {
    return failed('以前の版が起票したIssueの起票者を確かめられないため起票しない');
  }
  const isFiled = (issue: FiledIssue): boolean =>
    // 以前の版は`@all`をそのまま起票していたので、同じ形にそろえて比べる
    guard(issue.title.trim()) === title &&
    (issue.body.includes(marker) ||
      (adoptSince !== undefined &&
        issue.author?.toLowerCase() === me &&
        Date.parse(issue.createdAt) >= adoptSince.getTime() - ADOPT_MARGIN_MS));
  const since = new Date(request.runStartedAt.getTime() - CLOCK_MARGIN_MS);
  const findFiled = async (): Promise<{ issue: FiledIssue | undefined } | undefined> => {
    const issues = await ports.listIssuesSince(repoRoot, repository, since);
    if (issues === undefined) {
      return undefined;
    }
    const [issue] = issues.filter(isFiled).sort((a, b) => a.number - b.number);
    return { issue };
  };
  const filed = (issueNumber: number, filedTitle: string): FileIssueResult => ({
    kind: 'filed',
    issueNumber,
    title: filedTitle,
  });

  // 前の実行回（別のウィンドウのことがある）の起票が終わるのを待ってから調べる
  if (retry !== undefined && retry.settleMs > 0) {
    await ports.wait(retry.settleMs);
  }
  const before = await findFiled();
  if (before === undefined) {
    return failed('起票済みのIssueが無いか確かめられないため起票しない');
  }
  if (before.issue !== undefined) {
    // 以前の版が起票した題は今の形と違うことがあるので、実際の題を返す
    return filed(before.issue.number, before.issue.title);
  }
  if (!stillWanted()) {
    return { kind: 'cancelled' };
  }
  const created = await ports.createIssue(repoRoot, repository, {
    title,
    body: `${draftBody}\n\n${marker}\n`,
  });
  if (created.ok) {
    return filed(created.issueNumber, title);
  }
  // 起票できたのに応答を失った場合を拾う
  const after = await findFiled();
  return after?.issue === undefined
    ? failed(`Issueを起票できなかった: ${created.message}`)
    : filed(after.issue.number, after.issue.title);
}

/** 応答の利用者の名前（GitHubは`login`、GitLabは`username`）。 */
function readUserName(user: unknown, forge: MergeRepository['forge']): string | undefined {
  if (typeof user !== 'object' || user === null) {
    return undefined;
  }
  const name = (user as Record<string, unknown>)[forge === 'github' ? 'login' : 'username'];
  return typeof name === 'string' && name !== '' ? name : undefined;
}

/**
 * 一覧の1ページを読む。`rows`はPRを含む行数、`oldest`は最後の行の作成日時（無ければ`NaN`）で、
 * 次のページを読むかの判断に使う。
 */
function parseIssuePage(
  stdout: string,
  forge: MergeRepository['forge'],
): { rows: number; oldest: number; issues: FiledIssue[] } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  const issues = parsed.flatMap((item: unknown) => {
    if (typeof item !== 'object' || item === null || 'pull_request' in item) {
      return [];
    }
    const row = item as Record<string, unknown>;
    const number = forge === 'github' ? row['number'] : row['iid'];
    const body = forge === 'github' ? row['body'] : row['description'];
    const author = readUserName(forge === 'github' ? row['user'] : row['author'], forge);
    const { title, created_at: createdAt } = row;
    return typeof number === 'number' && typeof title === 'string' && typeof createdAt === 'string'
      ? [{ number, title, body: typeof body === 'string' ? body : '', createdAt, author }]
      : [];
  });
  const last: unknown = parsed.at(-1);
  const oldest =
    typeof last === 'object' && last !== null && 'created_at' in last
      ? Date.parse(String(last.created_at))
      : Number.NaN;
  return { rows: parsed.length, oldest, issues };
}

function issuePageArgs(
  { forge, host, path }: MergeRepository,
  since: Date,
  page: number,
): { command: 'gh' | 'glab'; args: string[] } {
  const order =
    forge === 'github' ? 'sort=created&direction=desc' : 'order_by=created_at&sort=desc';
  const paging = `${order}&per_page=${String(ISSUE_PAGE_SIZE)}&page=${String(page)}`;
  const from = encodeURIComponent(since.toISOString());
  // GitHubの`since`は更新日時で絞る。更新は作成より前にならないので、作成日時の条件を漏らさない
  return forge === 'github'
    ? {
        command: 'gh',
        args: ['api', '--hostname', host, `repos/${path}/issues?state=all&since=${from}&${paging}`],
      }
    : {
        command: 'glab',
        args: [
          'api',
          '--hostname',
          host,
          `projects/${encodeURIComponent(path)}/issues?scope=all&state=all&created_after=${from}&${paging}`,
        ],
      };
}

/**
 * GitLabは本文の行頭の`/assign`などを操作として実行する（quick action）。下書きはモデルの出力なので、
 * 文字として表示されるよう`/`をエスケープする。コードブロックかどうかはGitLabの解釈と食い違いうるため
 * 見分けず、ブロックの中の行も対象にする（`/usr/bin/x`のようなパスは操作の形でないので触らない）。
 */
export function escapeQuickActions(body: string): string {
  return body.replace(/^(\s*)\/(?=[a-z_]+(?:\s|$))/gimu, '$1\\/');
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
    async listIssuesSince(repoRoot, repository, since) {
      const issues: FiledIssue[] = [];
      for (let page = 1; page <= MAX_ISSUE_PAGES; page += 1) {
        const { command, args } = issuePageArgs(repository, since, page);
        const result = await ports.cli.run(command, args, repoRoot);
        const read =
          result.code === 0 ? parseIssuePage(result.stdout, repository.forge) : undefined;
        if (read === undefined) {
          return undefined;
        }
        issues.push(...read.issues.filter((i) => Date.parse(i.createdAt) >= since.getTime()));
        // 作成の新しい順なので、起点より古い行まで来たら続きは要らない
        if (read.rows < ISSUE_PAGE_SIZE || read.oldest < since.getTime()) {
          return issues;
        }
      }
      return undefined;
    },
    async currentUser(repoRoot, { forge, host }) {
      const command = forge === 'github' ? 'gh' : 'glab';
      const result = await ports.cli.run(command, ['api', '--hostname', host, 'user'], repoRoot);
      if (result.code !== 0) {
        return undefined;
      }
      try {
        return readUserName(JSON.parse(result.stdout), forge);
      } catch {
        return undefined;
      }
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
