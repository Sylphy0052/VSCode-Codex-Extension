import {
  detectForgeHost,
  fetchIssueBody,
  type CliCommandResult,
  type CliCommandRunner,
  type ForgeHost,
} from '../orchestrator/forge';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import type { GitCommandRunner } from '../orchestrator/worktree';
import type { McForgeItem, McForgeListing, McForgeState } from '../webview/missionControl/protocol';

/**
 * ブラウザー版Mission ControlのIssue・PR/MRの一覧と本文（Issue #2519）。拡張ホストが
 * `gh` / `glab` の既存のログインで取り寄せる。資格情報もCLIのエラー出力も画面へは渡さない。
 */

/** 1リポジトリあたり、Issue・PR/MRそれぞれの件数の上限（ページ送りはしない） */
export const FORGE_LIST_LIMIT = 20;
const TITLE_MAX_LENGTH = 200;
/** 本文の長さの上限。超えた分は切り、切ったことを末尾に書く */
export const ISSUE_BODY_MAX_LENGTH = 100_000;
const NO_REMOTE = 'このフォルダーのoriginが無いか、GitHub・GitLabのリポジトリと判定できません';

export interface ForgeDeps {
  git: GitCommandRunner;
  cli: CliCommandRunner;
}

/**
 * CLIの失敗を、利用者が次に何をすればよいか分かる短い文にする。CLIの出力にはURLやトークンの
 * 断片が混ざりうるので、そのまま画面へは出さない。
 */
export function describeCliFailure(command: 'gh' | 'glab', result: CliCommandResult): string {
  const text = result.stderr + '\n' + result.stdout;
  if (/\bENOENT\b|command not found|not found in PATH/iu.test(text)) {
    return `${command}が見つかりません。インストールしてから開き直してください`;
  }
  if (/auth|log ?in|unauthori[sz]ed|forbidden|\b401\b|\b403\b|token|credential/iu.test(text)) {
    return `${command}の認証が必要です。拡張を動かしているマシンで「${command} auth login」を実行してください`;
  }
  if (
    /network|timed? ?out|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ENOTFOUND|could not resolve|dial tcp|connection/iu.test(
      text,
    )
  ) {
    return `${command}の通信に失敗しました。ネットワークを確かめてから開き直してください`;
  }
  return `${command}での取得に失敗しました`;
}

async function hostOf(git: GitCommandRunner, folder: string): Promise<ForgeHost | undefined> {
  const remote = await git.run(['remote', 'get-url', 'origin'], folder);
  return remote.code === 0 ? detectForgeHost(remote.stdout.trim()) : undefined;
}

function stateOf(raw: unknown): McForgeState | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  // GitHubは`OPEN`/`CLOSED`/`MERGED`、GitLabは`opened`/`closed`/`merged`/`locked`
  const value = raw.toLowerCase();
  if (value === 'open' || value === 'opened') {
    return 'open';
  }
  if (value === 'merged') {
    return 'merged';
  }
  return value === 'closed' || value === 'locked' ? 'closed' : undefined;
}

/** CLIのJSON出力を一覧の項目にする。形の違う項目は飛ばし、JSONとして読めなければ`undefined`。 */
export function parseForgeItems(stdout: string, host: ForgeHost): McForgeItem[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  const items: McForgeItem[] = [];
  for (const entry of parsed as unknown[]) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const number = record[host === 'github' ? 'number' : 'iid'];
    const title = record['title'];
    const state = stateOf(record['state']);
    const updated = record[host === 'github' ? 'updatedAt' : 'updated_at'];
    if (
      typeof number !== 'number' ||
      !Number.isSafeInteger(number) ||
      number <= 0 ||
      typeof title !== 'string' ||
      state === undefined
    ) {
      continue;
    }
    const time = typeof updated === 'string' ? Date.parse(updated) : Number.NaN;
    const draft = record[host === 'github' ? 'isDraft' : 'draft'] === true;
    items.push({
      number,
      title: sanitizeInlineText(title, TITLE_MAX_LENGTH),
      state,
      ...(Number.isFinite(time) ? { updatedAt: time } : {}),
      ...(draft ? { draft: true } : {}),
    });
  }
  return items.slice(0, FORGE_LIST_LIMIT);
}

async function listOf(
  cli: CliCommandRunner,
  host: ForgeHost,
  folder: string,
  kind: 'issue' | 'pull',
): Promise<McForgeItem[] | string> {
  const limit = String(FORGE_LIST_LIMIT);
  const command = host === 'github' ? 'gh' : 'glab';
  const args =
    host === 'github'
      ? [
          kind === 'issue' ? 'issue' : 'pr',
          'list',
          '--state',
          'all',
          '--limit',
          limit,
          '--json',
          kind === 'issue'
            ? 'number,title,state,updatedAt'
            : 'number,title,state,updatedAt,isDraft',
        ]
      : [
          kind === 'issue' ? 'issue' : 'mr',
          'list',
          '--all',
          '--per-page',
          limit,
          '--output',
          'json',
        ];
  const result = await cli.run(command, args, folder);
  if (result.code !== 0) {
    return describeCliFailure(command, result);
  }
  return parseForgeItems(result.stdout, host) ?? `${command}の出力を読めませんでした`;
}

/** 開いているフォルダーのIssueとPR/MR（状態・更新日時付き）。接続先が決まらなければ理由の文。 */
export async function listForge(deps: ForgeDeps, folder: string): Promise<McForgeListing | string> {
  const host = await hostOf(deps.git, folder);
  if (host === undefined) {
    return NO_REMOTE;
  }
  const [issues, pulls] = await Promise.all([
    listOf(deps.cli, host, folder, 'issue'),
    listOf(deps.cli, host, folder, 'pull'),
  ]);
  // 片方だけ失敗したときは取れた方を出す。両方同じ理由なら1つの理由として返す
  if (typeof issues === 'string' && typeof pulls === 'string') {
    return issues === pulls ? issues : `${issues}（PR/MR: ${pulls}）`;
  }
  return {
    folder,
    host,
    issues: typeof issues === 'string' ? [] : issues,
    pulls: typeof pulls === 'string' ? [] : pulls,
    ...(typeof issues === 'string' ? { issuesError: issues } : {}),
    ...(typeof pulls === 'string' ? { pullsError: pulls } : {}),
  };
}

/** Issue本文（テキスト）。長すぎれば切る。取れなければ理由の文。 */
export async function readIssueBody(
  deps: ForgeDeps,
  folder: string,
  issue: number,
): Promise<{ body: string } | string> {
  if (!Number.isSafeInteger(issue) || issue <= 0) {
    return 'Issueの番号が正しくありません';
  }
  const host = await hostOf(deps.git, folder);
  if (host === undefined) {
    return NO_REMOTE;
  }
  const body = await fetchIssueBody(deps.cli, host, folder, issue);
  if (body === undefined) {
    return `#${String(issue)}の本文を取得できませんでした（${host === 'github' ? 'gh' : 'glab'}の認証や通信を確かめてください）`;
  }
  return {
    body:
      body.length > ISSUE_BODY_MAX_LENGTH
        ? body.slice(0, ISSUE_BODY_MAX_LENGTH) + '\n\n（長いため、ここで切りました）'
        : body,
  };
}
