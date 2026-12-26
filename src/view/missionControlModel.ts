import { readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { CLI_INSERTED_KINDS } from '../appserver/chatState';
import { formatSessionTarget } from '../orchestrator/sessionBridge';
import { pendingIdentity } from '../provider/pendingByKind';
import { normalizeWorkspacePath } from '../util/paths';
import type {
  McActivity,
  McAntigravitySession,
  McPendingItem,
  McRepo,
  McResumeItem,
  McReview,
  McSession,
  McSnapshot,
} from '../webview/missionControl/protocol';
import type { RunningTurnEntry } from './missionControlResume';
import { UNKNOWN_REPO_KEY } from './missionControlTemplates';
import { MAX_SUMMARY_CHARS, oneLine, type PendingItem } from './pendingItem';
import type { SharedSession } from './sessionHub';

/**
 * Mission Control（Issue #2136）の画面へ送るスナップショットを、全ウィンドウのセッションと
 * 待ち項目から組み立てる。vscodeに依らない部分だけを置き、単体テストから直接呼ぶ。
 */

export interface McSessionInput extends SharedSession {
  windowId: string;
}

export interface McRepoInfo {
  key: string;
  label: string;
  full: string;
}

export type McRepoResolver = (cwd: string | undefined) => McRepoInfo;

/** 返事待ちを強調するまでの既定（`agent.missionControl.replyWaitMinutes`の既定30分。Issue #2171）。 */
const DEFAULT_REPLY_WAIT_MS = 30 * 60_000;

const UNKNOWN_REPO: McRepoInfo = { key: UNKNOWN_REPO_KEY, label: '(不明)', full: '(不明)' };

/** `createRepoResolver`が覚えるcwdの件数の上限。 */
export const REPO_CACHE_MAX_ENTRIES = 256;

interface RepoFs {
  /** `.git`がディレクトリなら`'dir'`、ファイルなら`'file'`、無ければ`undefined`。 */
  gitEntry(dir: string): 'dir' | 'file' | undefined;
  readText(file: string): string | undefined;
}

const nodeRepoFs: RepoFs = {
  gitEntry(dir) {
    try {
      const stat = statSync(path.join(dir, '.git'));
      return stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : undefined;
    } catch {
      return undefined;
    }
  },
  readText(file) {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
  },
};

/**
 * `cwd`からgitのtoplevelを探し、repoの単位を返す。
 *
 * worktree（`.git`がファイルで`gitdir: <main>/.git/worktrees/<name>`を指す）は、元のrepoへ
 * まとめる。オーケストレータのtask runはrepo内のworktreeで動くため、toplevelのままだと
 * 同じrepoのセッションがworktreeの数だけ別のrepoに分かれる。
 *
 * gitを起動せず`.git`を辿るだけにする（スナップショットは状態が変わるたびに作り直すため）。
 * 結果は`cwd`ごとに覚える。覚える件数には上限（`maxEntries`）を設け、超えたら最も長く
 * 使っていないものから捨てる（撤去済みのworktreeのcwdが溜まり続けないようにする）。
 */
export function createRepoResolver(
  fs: RepoFs = nodeRepoFs,
  maxEntries: number = REPO_CACHE_MAX_ENTRIES,
): McRepoResolver {
  const cache = new Map<string, McRepoInfo>();
  return (cwd) => {
    if (cwd === undefined || cwd === '') {
      return UNKNOWN_REPO;
    }
    const cached = cache.get(cwd);
    if (cached !== undefined) {
      // Mapは挿入順を保つ。入れ直して「最近使った」側へ寄せる
      cache.delete(cwd);
      cache.set(cwd, cached);
      return cached;
    }
    const root = findRepoRoot(fs, cwd) ?? cwd;
    const full = normalizeWorkspacePath(root);
    const info: McRepoInfo = { key: full, label: path.basename(full) || full, full };
    cache.set(cwd, info);
    while (cache.size > Math.max(1, maxEntries)) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      cache.delete(oldest);
    }
    return info;
  };
}

function findRepoRoot(fs: RepoFs, cwd: string): string | undefined {
  let dir = path.resolve(cwd);
  for (;;) {
    const entry = fs.gitEntry(dir);
    if (entry === 'dir') {
      return dir;
    }
    if (entry === 'file') {
      return mainRepoOfWorktree(fs, dir) ?? dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

function mainRepoOfWorktree(fs: RepoFs, dir: string): string | undefined {
  const text = fs.readText(path.join(dir, '.git'));
  const match = /^gitdir:\s*(.+)$/mu.exec(text ?? '');
  if (match?.[1] === undefined) {
    return undefined;
  }
  const gitdir = path.resolve(dir, match[1].trim());
  // `<main>/.git/worktrees/<name>`の形だけを元のrepoへ寄せる。submodule等はそのまま
  const worktrees = path.dirname(gitdir);
  if (path.basename(worktrees) !== 'worktrees') {
    return undefined;
  }
  const mainGitDir = path.dirname(worktrees);
  return path.basename(mainGitDir) === '.git' ? path.dirname(mainGitDir) : undefined;
}

/**
 * セッションが今の状態になった時刻を覚える（経過時間の表示用）。共有ファイルには状態の
 * 変化時刻が無いため、拡張ホストが最初にその状態を見た時刻で代える。
 */
export class ActivitySince {
  private readonly seen = new Map<string, { activity: McActivity; since: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  stamp(key: string, activity: McActivity): number {
    const entry = this.seen.get(key);
    if (entry !== undefined && entry.activity === activity) {
      return entry.since;
    }
    const since = this.now();
    this.seen.set(key, { activity, since });
    return since;
  }

  retain(keys: ReadonlySet<string>): void {
    for (const key of [...this.seen.keys()]) {
      if (!keys.has(key)) {
        this.seen.delete(key);
      }
    }
  }
}

/** 最終出力を読むのに使う会話の項目（`ChatItem`のうち使う分だけ）。 */
export interface OutputItem {
  kind: string;
  text: string;
  status?: string | undefined;
}

/** `lastOutputLine`が返す1行の上限（`MAX_SHARED_LAST_OUTPUT_CHARS`と同じ値）。 */
const LAST_OUTPUT_CHARS = 200;

/**
 * 会話の最後の出力から1行を取る（Issue #2137の3）。利用者の発言と、CLIが足した行は
 * 出力に数えない。
 * 末尾の空でない行を、制御文字を除いて上限まで切り詰めて返す。
 */
export function lastOutputLine(items: readonly OutputItem[]): string | undefined {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item === undefined || item.kind === 'userMessage' || CLI_INSERTED_KINDS.has(item.kind)) {
      continue;
    }
    const text = item.text.trimEnd();
    if (text.trim() === '') {
      continue;
    }
    const lastBreak = text.lastIndexOf('\n');
    const line = text
      .slice(lastBreak + 1)
      // eslint-disable-next-line no-control-regex -- 端末の制御文字を一覧へ出さない
      .replace(/[\u0000-\u001f\u007f]/gu, ' ')
      .trim();
    if (line === '') {
      continue;
    }
    return line.length > LAST_OUTPUT_CHARS ? `${line.slice(0, LAST_OUTPUT_CHARS - 1)}…` : line;
  }
  return undefined;
}

/**
 * 出力が動いたかを比べるための指紋。項目の数と、末尾の項目の種類・状態・本文の長さで作る。
 * 本文そのものは持たない（長い本文を覚え続けないため）。
 *
 * 拡張機能が足す注記（`settingsChanged`）は数えない。「応答が来ていない」の注記（Issue #2630）を
 * 出力と数えると、停滞の起点がその時刻へずれる。
 */
export function outputFingerprint(items: readonly OutputItem[]): string {
  const outputs = items.filter((item) => item.kind !== 'settingsChanged');
  const last = outputs[outputs.length - 1];
  if (last === undefined) {
    return '0';
  }
  return `${String(outputs.length)}|${last.kind}|${last.status ?? ''}|${String(last.text.length)}`;
}

/**
 * 会話ごとに、出力が最後に変わった時刻を覚える（停滞の判定。Issue #2137の5）。
 * 状態が変わるたびに呼ばれる前提で、指紋が前回と違えばその時刻を記録する。
 */
export class LastOutputTracker {
  private readonly seen = new Map<string, { fingerprint: string; at: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  observe(key: string, fingerprint: string): number {
    const entry = this.seen.get(key);
    if (entry !== undefined && entry.fingerprint === fingerprint) {
      return entry.at;
    }
    const at = this.now();
    this.seen.set(key, { fingerprint, at });
    return at;
  }

  retain(keys: ReadonlySet<string>): void {
    for (const key of [...this.seen.keys()]) {
      if (!keys.has(key)) {
        this.seen.delete(key);
      }
    }
  }
}

/** Antigravityのタブで、利用者の回答か承認を待っている1件（Issue #2877）。 */
export interface McAntigravityWaiting {
  id: string;
  kind: 'codexPrompt' | 'toolApproval';
  /** 質問文かツールの名前。外部由来のテキスト。 */
  summary: string;
  createdAt: number;
}

/** このウィンドウのAntigravityの会話1件（`AntigravityChats`が作る）。 */
export interface McAntigravitySource extends Pick<McAntigravitySession, 'model' | 'mode' | 'tab'> {
  threadId: string;
  cwd: string;
  title: string;
  running: boolean;
  /** 「会話の接続」の会話の待ちは`conversationPending`で受け取るので、ここには入らない。 */
  waiting?: readonly McAntigravityWaiting[] | undefined;
}

export interface McSnapshotInput {
  sessions: readonly McSessionInput[];
  antigravitySessions?: readonly McAntigravitySource[];
  /** 会話に属さない待ち項目（task runの質問）。全ウィンドウ分。 */
  windowPending: readonly PendingItem[];
  /** 共有ファイルを経由しない、現在の購読に限った質問と承認。 */
  conversationPending?: readonly (PendingItem & { conversationKey: string })[];
  currentWindowId: string;
  resolveRepo: McRepoResolver;
  activitySince: ActivitySince;
  now: number;
  /** 停滞とみなすまでの時間（ms）。設定`agent.missionControl.stallMinutes`から作る。 */
  stallMs: number;
  /**
   * 返事待ちを強調するまでの時間（ms。Issue #2171）。設定`agent.missionControl.replyWaitMinutes`
   * から作る。無ければ既定（30分）。
   */
  replyWaitMs?: number | undefined;
  /** レビュー待ち（セッションのkey → 変更）。Issue #2138の1。 */
  reviews?: ReadonlyMap<string, McReview> | undefined;
  /** Reloadで切れたこのウィンドウの会話（Issue #2138の3）。 */
  resumable?: readonly RunningTurnEntry[] | undefined;
  /** 履歴でピン留めしているか（Issue #2160）。印は全ウィンドウ共通。 */
  isPinned?: ((provider: 'codex' | 'claude', threadId: string) => boolean) | undefined;
}

export function buildMissionControlSnapshot(input: McSnapshotInput): McSnapshot {
  const repos = new Map<string, McRepo>();
  const touchRepo = (cwd: string | undefined): McRepo => {
    const info = input.resolveRepo(cwd);
    const existing = repos.get(info.key);
    if (existing !== undefined) {
      return existing;
    }
    const repo: McRepo = { ...info, sessionCount: 0, pendingCount: 0 };
    repos.set(info.key, repo);
    return repo;
  };
  const sessions: McSession[] = [];
  const pending: McPendingItem[] = [];
  const seenPending = new Set<string>();
  const addPending = (item: PendingItem): void => {
    const key = pendingIdentity(item);
    if (seenPending.has(key)) return;
    seenPending.add(key);
    const repo = touchRepo(item.cwd);
    repo.pendingCount += 1;
    pending.push(toMcPending(item, repo.key, input.currentWindowId));
  };
  for (const session of input.sessions) {
    const repo = touchRepo(session.cwd);
    repo.sessionCount += 1;
    const key = formatSessionTarget({
      windowId: session.windowId,
      provider: session.provider,
      threadId: session.threadId,
    });
    const before = pending.length;
    for (const item of session.pending ?? []) addPending(item);
    sessions.push({
      key,
      windowId: session.windowId,
      threadId: session.threadId,
      provider: session.provider,
      isCurrentWindow: session.windowId === input.currentWindowId,
      repoKey: repo.key,
      title: session.title,
      activity: session.activity,
      activitySince: input.activitySince.stamp(key, session.activity),
      cwdLabel: session.cwd === undefined ? '(不明)' : path.basename(session.cwd),
      cwdFull: session.cwd === undefined ? '(不明)' : normalizeWorkspacePath(session.cwd),
      loop: session.loop,
      pendingCount: pending.length - before,
      lastOutput: session.lastOutput,
      lastOutputAt: session.lastOutputAt,
      model: session.model,
      tokens: session.tokens,
      costUsd: session.costUsd,
      review: input.reviews?.get(key),
      pinned: input.isPinned?.(session.provider, session.threadId) === true ? true : undefined,
      // 返事待ちの判定と未読（Issue #2171）。立っていなければ載せない
      taskManaged: session.taskManaged === true ? true : undefined,
      handoffKept: session.handoffKept === true ? true : undefined,
      unread: session.unread === true ? true : undefined,
      // セッションの目的の1文要約（Issue #2172）
      purpose: session.purpose,
      branch: session.branch,
      // 起動したskill（Issue #2173）
      skills: session.skills,
      autoModelAt: session.autoModelAt,
    });
  }
  for (const item of input.windowPending) {
    addPending(item);
  }
  for (const approval of input.conversationPending ?? []) {
    const repo = touchRepo(approval.cwd);
    repo.pendingCount += 1;
    pending.push({
      ...toMcPending(approval, repo.key, input.currentWindowId),
      conversationKey: approval.conversationKey,
    });
  }
  const antigravitySessions = new Map<string, McAntigravitySession>();
  for (const source of input.antigravitySessions ?? []) {
    const { threadId, cwd, title, running, waiting = [], model, mode, tab } = source;
    const windowId = input.currentWindowId;
    const provider = 'antigravity';
    const key = JSON.stringify([windowId, provider, threadId, cwd]);
    if (antigravitySessions.has(key)) continue;
    const repo = touchRepo(cwd);
    repo.sessionCount++;
    const approval = input.conversationPending?.find(
      (item) =>
        item.session.provider === provider &&
        item.session.windowId === windowId &&
        item.session.threadId === threadId &&
        item.cwd === cwd,
    );
    for (const { id, kind, summary, createdAt } of waiting) {
      addPending({
        id,
        kind,
        session: { provider, windowId, threadId },
        cwd,
        title,
        createdAt,
        payload: { summary: oneLine(summary, MAX_SUMMARY_CHARS), requestId: id },
        answer: kind === 'codexPrompt' ? 'text' : 'decision',
      });
    }
    antigravitySessions.set(key, {
      key,
      windowId,
      provider,
      threadId,
      title,
      isCurrentWindow: true,
      repoKey: repo.key,
      cwdFull: cwd,
      cwdLabel: path.basename(cwd),
      activity: approval || waiting.length > 0 ? 'approvalPending' : running ? 'running' : 'idle',
      ...(approval && { conversationKey: approval.conversationKey }),
      model,
      ...(mode !== undefined && { mode }),
      ...(tab && { tab }),
    });
  }
  const resumable: McResumeItem[] = (input.resumable ?? []).map((entry) => {
    const repo = touchRepo(entry.cwd);
    return {
      id: `resume:${entry.provider}:${entry.threadId}`,
      windowId: input.currentWindowId,
      provider: entry.provider,
      threadId: entry.threadId,
      title: entry.title,
      repoKey: repo.key,
      cwdLabel: entry.cwd === undefined ? '(不明)' : path.basename(entry.cwd),
      since: entry.since,
    };
  });
  input.activitySince.retain(new Set(sessions.map((s) => s.key)));
  pending.sort((a, b) => a.createdAt - b.createdAt);
  const repoList = [...repos.values()].sort(
    (a, b) => b.pendingCount - a.pendingCount || a.label.localeCompare(b.label),
  );
  return {
    now: input.now,
    windowId: input.currentWindowId,
    repos: repoList,
    sessions,
    antigravitySessions: [...antigravitySessions.values()],
    pending,
    stallMs: input.stallMs,
    replyWaitMs: input.replyWaitMs ?? DEFAULT_REPLY_WAIT_MS,
    resumable,
  };
}

function toMcPending(item: PendingItem, repoKey: string, currentWindowId: string): McPendingItem {
  return {
    id: item.id,
    kind: item.kind,
    windowId: item.session.windowId,
    threadId: item.session.threadId,
    provider: item.session.provider,
    isCurrentWindow: item.session.windowId === currentWindowId,
    repoKey,
    title: item.title,
    summary: item.payload.summary,
    createdAt: item.createdAt,
    answer: item.answer,
    requestId: item.payload.requestId,
    options: item.payload.options,
  };
}

/** タブ名（Issue #2136の6）。要対応の件数を「MC (N)」の形で付ける。 */
export function missionControlTitle(pendingCount: number): string {
  return `MC (${String(pendingCount)})`;
}
