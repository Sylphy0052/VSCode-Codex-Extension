import { randomBytes, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import {
  resolveGitCommonDir,
  resolveHeadCommit,
  sessionBranchName,
  type GitCommandRunner,
  type WorktreeCreationQueue,
  type WorktreeFileSystemPort,
} from '../orchestrator/worktree';
import type {
  McAnyLaunchRequest,
  McLaunchRepo,
  McLaunchRequest,
  McProvider,
} from '../webview/missionControl/protocol';
import { parseAntigravitySettings } from './antigravityLaunch';
import { parseLaunchSettings, type EffectiveLaunchSettings } from './missionControlLaunchOptions';
import type { McRepoResolver } from './missionControlModel';

/**
 * Mission Controlからの新規セッションの起動（Issue #2137の1・2）。vscodeに依らない部分。
 *
 * webviewは信頼境界の外側として扱い、届いた値は形・長さ・実在を確かめてから使う。
 * 会話の起動そのものは既存の`openNew`（`chatView.ts` / `claudeChatView.ts`）に任せる。
 */

/** 最初の指示の上限（文字数）。チャットの入力欄から送れる量と同程度に抑える。 */
export const MAX_LAUNCH_PROMPT_CHARS = 100_000;
/** 起動先の候補の上限。 */
export const MAX_LAUNCH_REPOS = 50;
/** 最近使ったrepoとして覚える件数。 */
export const MAX_RECENT_LAUNCH_REPOS = 10;

/**
 * webviewから届いた起動の要求を確かめる。`cwd`は絶対パスで、NULや改行を含まないものに限る
 * （実在の確認は`launchMissionControlSession`が非同期に行う）。不正なら理由の文を返す。
 */
export function parseLaunchRequest(message: Record<string, unknown>): McAnyLaunchRequest | string {
  const { cwd, provider, prompt, worktree, draft } = message;
  if (typeof cwd !== 'string' || cwd === '' || /[\0\r\n]/u.test(cwd)) {
    return '作業ディレクトリが不正です';
  }
  if (!path.isAbsolute(cwd)) {
    return '作業ディレクトリは絶対パスで指定してください';
  }
  if (provider !== 'codex' && provider !== 'claude' && provider !== 'antigravity') {
    return 'Codex・Claude・Antigravityのどれかを選んでください';
  }
  if (typeof prompt !== 'string') {
    return '最初の指示が不正です';
  }
  if (prompt.length > MAX_LAUNCH_PROMPT_CHARS) {
    return '最初の指示が長すぎます';
  }
  if (typeof worktree !== 'boolean') {
    return 'worktreeの指定が不正です';
  }
  if (draft !== undefined && typeof draft !== 'string') {
    return '入力欄へ入れる文が不正です';
  }
  if (draft !== undefined && draft.length > MAX_LAUNCH_PROMPT_CHARS) {
    return '入力欄へ入れる文が長すぎます';
  }
  if (draft !== undefined && draft.trim() !== '' && prompt.trim() !== '') {
    return '最初の指示と入力欄へ入れる文は同時に指定できません';
  }
  if (provider === 'antigravity') {
    const chosen = parseAntigravitySettings(message);
    if (typeof chosen === 'string') return chosen;
    return {
      ...chosen,
      cwd: path.resolve(cwd),
      provider,
      prompt,
      worktree,
      ...(draft === undefined || draft.trim() === '' ? {} : { draft }),
    };
  }
  const settings = parseLaunchSettings(message);
  if (typeof settings === 'string') {
    return settings;
  }
  const request: McLaunchRequest = {
    ...settings,
    cwd: path.resolve(cwd),
    provider,
    prompt,
    worktree,
  };
  if (
    typeof message.previewRevision === 'string' &&
    /^[a-f0-9]{64}$/u.test(message.previewRevision)
  ) {
    request.previewRevision = message.previewRevision;
  }
  if (draft !== undefined && draft.trim() !== '') {
    request.draft = draft;
  }
  return request;
}

/** worktreeを作るのに要るもの。 */
export interface McWorktreeDeps {
  git: GitCommandRunner;
  worktreeFs: WorktreeFileSystemPort;
  worktrees: WorktreeCreationQueue;
  /** `<git-common-dir>/info/exclude`へ1行足す（`.claude/worktrees/`がignoreされていないとき）。 */
  appendExclude(excludeFile: string, line: string): Promise<void>;
}

export interface McLaunchDeps extends McWorktreeDeps {
  /** フォルダー準備中に設定が変わった場合、会話を開く前に止める。 */
  beforeOpen?(): Promise<string | undefined>;
  /** ディレクトリとして実在するか。 */
  isDirectory(target: string): Promise<boolean>;
  /**
   * 会話を開き、`prompt`が空でなければ最初の指示として送る。開いた会話のidを返す。
   * `settings`があればmodel・effort・承認方針をその値で起動する（Issue #2149の2）。
   * `draft`があれば送らずに入力欄へ入れる（Issue #2180）。
   */
  open(
    provider: McProvider,
    cwd: string,
    prompt: string,
    settings?: EffectiveLaunchSettings,
    draft?: string,
  ): Promise<string | undefined>;
}

/** `openSessionWithDraft`が使う会話の操作（`extension.ts`がCodex / Claude Codeの画面を渡す）。 */
export interface McOpenWithDraftDeps {
  /** 会話を開き、`prompt`が空でなければ最初の指示として送る。開いた会話のidを返す。 */
  open(
    provider: McProvider,
    cwd: string,
    prompt: string,
    settings: EffectiveLaunchSettings | undefined,
  ): Promise<string | undefined>;
  /** 開いた会話の入力欄へ文を入れる（送信しない）。入れられなければ`false`。 */
  insertDraft(provider: McProvider, id: string, text: string): boolean;
  warn(message: string): void;
}

/**
 * 会話を開く。`draft`があれば（Todoからの起動。Issue #2180）最初の指示は送らずに開き、
 * 開いた会話の入力欄へ`draft`を入れる。
 */
export async function openSessionWithDraft(
  deps: McOpenWithDraftDeps,
  provider: McProvider,
  cwd: string,
  prompt: string,
  settings: EffectiveLaunchSettings | undefined,
  draft: string | undefined,
): Promise<string | undefined> {
  if (draft === undefined || draft.trim() === '') {
    return deps.open(provider, cwd, prompt, settings);
  }
  const opened = await deps.open(provider, cwd, '', settings);
  if (opened !== undefined && !deps.insertDraft(provider, opened, draft)) {
    deps.warn('Mission Control: 開いた会話の入力欄へTodoの内容を入れられませんでした');
  }
  return opened;
}

export type McLaunchResult =
  { ok: true; cwd: string; threadId: string } | { ok: false; error: string };

export async function launchMissionControlSession(
  request: McLaunchRequest,
  deps: McLaunchDeps,
  settings?: EffectiveLaunchSettings,
): Promise<McLaunchResult> {
  if (!(await deps.isDirectory(request.cwd))) {
    return { ok: false, error: '作業ディレクトリが見つかりません' };
  }
  let cwd = request.cwd;
  if (request.worktree) {
    const created = await createSessionWorktree(request.cwd, deps);
    if (!created.ok) {
      return created;
    }
    cwd = created.cwd;
  }
  const changed = await deps.beforeOpen?.();
  if (changed)
    return {
      ok: false,
      error: request.worktree
        ? changed + ' 作成済みのworktreeを選び直してください。' + cwd
        : changed,
    };
  const threadId =
    request.draft === undefined
      ? await deps.open(request.provider, cwd, request.prompt, settings)
      : await deps.open(request.provider, cwd, request.prompt, settings, request.draft);
  if (threadId === undefined) {
    return { ok: false, error: '会話を開けませんでした' };
  }
  return { ok: true, cwd, threadId };
}

/**
 * `cwd`のrepoの本体（worktreeの中で選ばれても本体）の`.claude/worktrees/`配下にworktreeを
 * 作る。作成は`WorktreeCreationQueue`（オーケストレータと同じ入口）を通す。
 * `baseCommit`を渡すと、本体のHEADの代わりにそのcommitから作る（複数案の比較。Issue #2439）。
 */
export async function createSessionWorktree(
  cwd: string,
  deps: McWorktreeDeps,
  baseCommit?: string,
): Promise<{ ok: true; cwd: string } | { ok: false; error: string }> {
  const repoRoot = await mainRepoRoot(cwd, deps);
  if (repoRoot === undefined) {
    return { ok: false, error: 'gitのrepoでないため、worktreeを作れません' };
  }
  const headCommit = baseCommit ?? (await resolveHeadCommit(repoRoot, deps.git));
  if (headCommit === undefined) {
    return { ok: false, error: 'HEADのコミットを解決できないため、worktreeを作れません' };
  }
  const created = await deps.worktrees.create(
    {
      repoRoot,
      runId: randomUUID(),
      taskId: `mc-${randomBytes(4).toString('hex')}`,
      headCommit,
      retry: undefined,
      location: 'claude',
    },
    deps.git,
    deps.worktreeFs,
  );
  if (!created.ok) {
    return { ok: false, error: `worktreeを作れませんでした: ${created.message}` };
  }
  await ensureWorktreesIgnored(repoRoot, created.cwd, deps);
  return { ok: true, cwd: created.cwd };
}

/**
 * `createSessionWorktree`で作り、会話を始められずに使わなかったworktreeを、ブランチごと撤去する
 * （Issue #2653）。変更やcommitがあればgitが断るので、そのまま残し、残ったものを文で返す。
 */
export async function removeUnusedSessionWorktree(
  cwd: string,
  deps: McWorktreeDeps,
): Promise<string | undefined> {
  const left = `作成済みのworktreeは残っています: ${cwd}`;
  const repoRoot = await mainRepoRoot(cwd, deps);
  if (repoRoot === undefined) return left;
  return deps.worktrees.enqueue(async () => {
    const removed = await deps.git.run(['worktree', 'remove', cwd], repoRoot);
    if (removed.code !== 0) return left;
    // `-d`は、本体のHEADに含まれないcommitを持つブランチを消さない
    const branch = sessionBranchName(path.basename(cwd));
    const deleted = await deps.git.run(['branch', '-d', branch], repoRoot);
    return deleted.code === 0 ? undefined : `作成済みのブランチは残っています: ${branch}`;
  });
}

/** 本体のrepoのtoplevel。worktreeの中で呼ばれても、`--git-common-dir`の親（本体）を返す。 */
async function mainRepoRoot(cwd: string, deps: McWorktreeDeps): Promise<string | undefined> {
  const common = await resolveGitCommonDir(cwd, deps.git, deps.worktreeFs);
  if (common.ok && path.basename(common.value) === '.git') {
    return path.dirname(common.value);
  }
  const top = await deps.git.run(['rev-parse', '--show-toplevel'], cwd);
  const root = top.stdout.trim();
  return top.code === 0 && root !== '' ? root : undefined;
}

/**
 * 作ったworktreeが本体の`git status`に未追跡として出ないよう、ignoreされていなければ
 * `info/exclude`へ足す（`.gitignore`は利用者のrepoの追跡対象なので触らない）。失敗しても
 * worktreeは使えるため、起動は止めない。
 */
async function ensureWorktreesIgnored(
  repoRoot: string,
  worktreeCwd: string,
  deps: McWorktreeDeps,
): Promise<void> {
  const check = await deps.git.run(['check-ignore', '-q', worktreeCwd], repoRoot);
  if (check.code === 0) {
    return;
  }
  const common = await resolveGitCommonDir(repoRoot, deps.git, deps.worktreeFs);
  if (!common.ok) {
    return;
  }
  try {
    await deps.appendExclude(path.join(common.value, 'info', 'exclude'), '/.claude/worktrees/');
  } catch {
    // 除外できなくてもworktreeは動く。本体側に未追跡として見えるだけ
  }
}

export interface LaunchRepoSources {
  /** VS Codeでいま開いているフォルダー（ワークスペースの並び順）。 */
  openFolders: readonly string[];
  /** 開いているセッションのcwd（全ウィンドウ）。 */
  sessionCwds: readonly string[];
  /** Mission Controlから最近起動した・選んだパス（新しい順）。 */
  recent: readonly string[];
  /** 履歴に出るセッションのcwd（新しい順）。 */
  historyCwds: readonly string[];
}

/**
 * 起動先の候補を作る。同じrepoはまとめ、開いているフォルダー → 最近使ったもの → 開いている
 * セッション → 履歴の順に並べる。画面は先頭を初めから選ぶので、開いているフォルダーと別の
 * repoで起動する間違いを防ぐために前へ置く（Issue #2750）。repoの単位は一覧と同じ
 * `resolveRepo`（worktreeは本体へ寄せる）で揃える。
 */
export async function buildLaunchRepos(
  sources: LaunchRepoSources,
  resolveRepo: McRepoResolver,
  isDirectory: (target: string) => Promise<boolean>,
): Promise<McLaunchRepo[]> {
  const repos: McLaunchRepo[] = [];
  const seen = new Set<string>();
  const ordered: Array<[string, McLaunchRepo['source']]> = [
    ...sources.openFolders.map((cwd): [string, McLaunchRepo['source']] => [cwd, 'workspace']),
    ...sources.recent.map((cwd): [string, McLaunchRepo['source']] => [cwd, 'recent']),
    ...sources.sessionCwds.map((cwd): [string, McLaunchRepo['source']] => [cwd, 'session']),
    ...sources.historyCwds.map((cwd): [string, McLaunchRepo['source']] => [cwd, 'history']),
  ];
  for (const [cwd, source] of ordered) {
    if (repos.length >= MAX_LAUNCH_REPOS) {
      break;
    }
    if (cwd === '' || !path.isAbsolute(cwd)) {
      continue;
    }
    const info = resolveRepo(cwd);
    if (seen.has(info.key)) {
      continue;
    }
    seen.add(info.key);
    // 撤去済みのworktree・消したrepoは候補に出さない
    if (!(await isDirectory(info.full))) {
      continue;
    }
    repos.push({ path: info.full, key: info.key, label: info.label, source });
  }
  return repos;
}

/** 最近使ったrepoの一覧へ`cwd`を先頭に足す（重複は除き、上限で切る）。 */
export function pushRecentRepo(recent: readonly string[], cwd: string): string[] {
  return [cwd, ...recent.filter((entry) => entry !== cwd)].slice(0, MAX_RECENT_LAUNCH_REPOS);
}

/** globalStateから読んだ最近使ったrepoの一覧を、形を確かめて取り出す。 */
export function readRecentRepos(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .filter((v): v is string => typeof v === 'string' && path.isAbsolute(v))
    .slice(0, MAX_RECENT_LAUNCH_REPOS);
}
