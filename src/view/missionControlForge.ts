/**
 * ブラウザー版Mission ControlのIssue・PR/MRの一覧と本文（Issue #2519）。拡張ホストが
 * `gh` / `glab` の既存のログインで取り寄せる。資格情報もCLIのエラー出力も画面へは渡さない。
 */

import {
  detectForgeHost,
  fetchIssueBodyResult,
  forgeCliCommand,
  type CliCommandResult,
  type CliCommandRunner,
  type ForgeHost,
} from '../orchestrator/forge';
import { stripControlCharsPreservingNewlines } from '../orchestrator/sanitize';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import type { GitCommandRunner } from '../orchestrator/worktree';
import type { McForgeItem, McForgeListing, McForgeState } from '../webview/missionControl/protocol';

/** 1リポジトリあたり、Issue・PR/MRそれぞれの件数の上限（ページ送りはしない） */
export const FORGE_LIST_LIMIT = 20;
/** 題の長さの上限。1行に収めて画面の行を崩さない */
const TITLE_MAX_LENGTH = 200;
/** 本文の長さの上限。超えた分は切り、切ったことを末尾に書く */
export const ISSUE_BODY_MAX_LENGTH = 100_000;
/**
 * 同じ要求の結果を使い回す時間。ブラウザーからの連打で`gh` / `glab`を起動し続け、APIの
 * 回数制限やホストのプロセスを使い切らないようにする（実行中の同じ要求にも合流する）
 */
export const FORGE_CACHE_TTL_MS = 10_000;
/** 同時に走らせる取り寄せの上限。番号やフォルダーを変えながらの連打でもプロセスを増やさない */
export const FORGE_MAX_IN_FLIGHT = 4;
/** 1分あたりに新しく始める取り寄せの上限（使い回した結果は数えない） */
export const FORGE_MAX_STARTS_PER_MINUTE = 30;
const FORGE_RATE_WINDOW_MS = 60_000;
/** 上限に当たったときの文 */
export const FORGE_BUSY = 'Issue・PR/MRの取り寄せが続いています。少し待ってから開き直してください';
const NO_REMOTE = 'このフォルダーのoriginが無いか、GitHub・GitLabのリポジトリと判定できません';

export interface ForgeDeps {
  git: GitCommandRunner;
  cli: CliCommandRunner;
}

/**
 * CLIの失敗を、利用者が次に何をすればよいか分かる短い文にする。CLIの出力にはURLやトークンの
 * 断片が混ざりうるので、そのまま画面へは出さない。認証の判定を通信より先に置くのは、
 * 認証の失敗の文に「connection」などの語が混ざっても、ログインし直す案内を優先するため。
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

async function detectHost(git: GitCommandRunner, folder: string): Promise<ForgeHost | undefined> {
  const remote = await git.run(['remote', 'get-url', 'origin'], folder);
  return remote.code === 0 ? detectForgeHost(remote.stdout.trim()) : undefined;
}

function normalizeState(raw: unknown): McForgeState | undefined {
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

/**
 * CLIのJSON出力を一覧の項目にする。形の違う項目は飛ばす。JSONとして読めないとき、配列でないとき、
 * 項目があるのに1件も読めなかったとき（CLIの出力の形が変わったとき）は`undefined`。
 */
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
    const itemNumber = record[host === 'github' ? 'number' : 'iid'];
    const title = record['title'];
    const state = normalizeState(record['state']);
    const updated = record[host === 'github' ? 'updatedAt' : 'updated_at'];
    if (
      typeof itemNumber !== 'number' ||
      !Number.isSafeInteger(itemNumber) ||
      itemNumber <= 0 ||
      typeof title !== 'string' ||
      state === undefined
    ) {
      continue;
    }
    const time = typeof updated === 'string' ? Date.parse(updated) : Number.NaN;
    const draft = record[host === 'github' ? 'isDraft' : 'draft'] === true;
    items.push({
      number: itemNumber,
      title: sanitizeInlineText(title, TITLE_MAX_LENGTH),
      state,
      ...(Number.isFinite(time) ? { updatedAt: time } : {}),
      ...(draft ? { draft: true } : {}),
    });
  }
  if (parsed.length > 0 && items.length === 0) {
    return undefined;
  }
  return items.slice(0, FORGE_LIST_LIMIT);
}

/** 一覧を取り寄せるCLIの引数。どちらも更新の新しい順に並べる */
export function forgeListArgs(host: ForgeHost, kind: 'issue' | 'pull'): string[] {
  const limit = String(FORGE_LIST_LIMIT);
  if (host === 'github') {
    return [
      kind === 'issue' ? 'issue' : 'pr',
      'list',
      '--state',
      'all',
      '--search',
      'sort:updated-desc',
      '--limit',
      limit,
      '--json',
      kind === 'issue' ? 'number,title,state,updatedAt' : 'number,title,state,updatedAt,isDraft',
    ];
  }
  return [
    kind === 'issue' ? 'issue' : 'mr',
    'list',
    '--all',
    '--order',
    'updated_at',
    '--sort',
    'desc',
    '--per-page',
    limit,
    '--output',
    'json',
  ];
}

async function fetchList(
  cli: CliCommandRunner,
  host: ForgeHost,
  folder: string,
  kind: 'issue' | 'pull',
): Promise<McForgeItem[] | string> {
  const command = forgeCliCommand(host);
  const result = await cli.run(command, forgeListArgs(host, kind), folder);
  if (result.code !== 0) {
    return describeCliFailure(command, result);
  }
  return parseForgeItems(result.stdout, host) ?? `${command}の出力を読めませんでした`;
}

/** 想定外の例外も理由の文にして返す。応答が返らず画面が「取り寄せ中」のまま残らないように */
async function orReason<T>(task: () => Promise<T>): Promise<T | string> {
  try {
    return await task();
  } catch {
    return 'Issue・PR/MRの取り寄せ中にエラーが起きました';
  }
}

/** 開いているフォルダーのIssueとPR/MR（状態・更新日時付き）。接続先が決まらなければ理由の文。 */
export function listForge(deps: ForgeDeps, folder: string): Promise<McForgeListing | string> {
  return orReason(async (): Promise<McForgeListing | string> => {
    const host = await detectHost(deps.git, folder);
    if (host === undefined) {
      return NO_REMOTE;
    }
    const [issues, pulls] = await Promise.all([
      fetchList(deps.cli, host, folder, 'issue'),
      fetchList(deps.cli, host, folder, 'pull'),
    ]);
    // 片方だけ失敗したときは取れた方を出す。両方失敗したら、Issue側の理由を先に1つの文で返す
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
  });
}

/**
 * Issue本文（テキスト）。制御文字と双方向制御文字を落とし（改行とタブは残す）、長すぎれば切る。
 * 取れなければ理由の文。
 */
export function readIssueBody(
  deps: ForgeDeps,
  folder: string,
  issue: number,
): Promise<{ body: string } | string> {
  if (!Number.isSafeInteger(issue) || issue <= 0) {
    return Promise.resolve('Issueの番号が正しくありません');
  }
  return orReason(async (): Promise<{ body: string } | string> => {
    const host = await detectHost(deps.git, folder);
    if (host === undefined) {
      return NO_REMOTE;
    }
    const command = forgeCliCommand(host);
    const fetched = await fetchIssueBodyResult(deps.cli, host, folder, issue);
    if ('failure' in fetched) {
      return `#${String(issue)}の本文: ${describeCliFailure(command, fetched.failure)}`;
    }
    if ('unreadable' in fetched) {
      return `#${String(issue)}の本文: ${command}の出力を読めませんでした`;
    }
    const body = stripControlCharsPreservingNewlines(fetched.body);
    return {
      body:
        body.length > ISSUE_BODY_MAX_LENGTH
          ? body.slice(0, ISSUE_BODY_MAX_LENGTH) + '\n\n（長いため、ここで切りました）'
          : body,
    };
  });
}

/**
 * `listForge`・`readIssueBody`の結果を、同じフォルダー・同じ番号の要求の間で`FORGE_CACHE_TTL_MS`だけ
 * 使い回す（実行中なら合流する）。ブラウザーは別の端末からも開けるので、連打を拡張ホストで抑える。
 * 番号やフォルダーを変えながらの連打は、同時実行数と1分あたりの開始数の上限で止め、理由の文を返す。
 */
export function createForgeReader(
  deps: ForgeDeps,
  now: () => number = Date.now,
): {
  listForge(folder: string): Promise<McForgeListing | string>;
  readIssueBody(folder: string, issue: number): Promise<{ body: string } | string>;
} {
  // 実行中の要求は`expires`が`Infinity`。終わった時刻から数える。残る件数は、1分あたりの開始数の
  // 上限と期限切れの掃除で`FORGE_MAX_STARTS_PER_MINUTE`件までに収まるので、件数の上限は持たない
  const cache = new Map<string, { expires: number; value: Promise<unknown> }>();
  let inFlight = 0;
  let starts: number[] = [];
  const remember = <T>(key: string, load: () => Promise<T>): Promise<T | string> => {
    const time = now();
    for (const [k, entry] of cache) {
      if (entry.expires <= time) {
        cache.delete(k);
      }
    }
    const hit = cache.get(key);
    if (hit !== undefined) {
      return hit.value as Promise<T>;
    }
    starts = starts.filter((at) => at > time - FORGE_RATE_WINDOW_MS);
    if (inFlight >= FORGE_MAX_IN_FLIGHT || starts.length >= FORGE_MAX_STARTS_PER_MINUTE) {
      return Promise.resolve(FORGE_BUSY);
    }
    starts.push(time);
    inFlight += 1;
    const value = load();
    const entry = { expires: Number.POSITIVE_INFINITY, value: value as Promise<unknown> };
    cache.set(key, entry);
    // 失敗の理由の文は使い回さない（`gh auth login`の直後の再読み込みで同じ失敗を返さない）
    void value.then((result) => {
      inFlight -= 1;
      entry.expires = typeof result === 'string' ? now() : now() + FORGE_CACHE_TTL_MS;
    });
    return value;
  };
  return {
    listForge: (folder) => remember(`list\0${folder}`, () => listForge(deps, folder)),
    readIssueBody: (folder, issue) =>
      remember(`body\0${folder}\0${String(issue)}`, () => readIssueBody(deps, folder, issue)),
  };
}
