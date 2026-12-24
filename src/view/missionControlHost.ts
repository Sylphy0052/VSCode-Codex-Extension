import { existsSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { readNotificationsConfig } from '../config';
import type { Logger } from '../log';
import type { GitCommandRunner } from '../orchestrator/worktree';
import { formatSessionTarget } from '../orchestrator/sessionBridge';
import type { McProvider } from '../webview/missionControl/protocol';
import { LOCAL_GIT_ENV } from './missionControlGitChange';
import { McNotifier, notificationMessage } from './missionControlNotifier';
import type { ReviewTracker } from './missionControlReview';
import type { RunningTurnEntry } from './missionControlResume';
import type { McHostPort } from './missionControlView';
import { playNotificationSound } from './notificationSound';

/**
 * Mission Controlのレビュー待ち・再開待ち・Reload・通知（Issue #2138）のうち、vscodeに依る部分。
 */

/**
 * ページ内に出す差分（Issue #2519）の`git diff`の引数。外部のdiffツールと変換は使わない。
 * `GIT_EXTERNAL_DIFF`の類は`--no-ext-diff`で止まる。
 */
const REVIEW_DIFF_ARGS = ['diff', '--no-ext-diff', '--no-textconv', '--no-color'];

/**
 * ページ内に出す差分の上限（文字数）。超えたらVS Codeで開くよう案内する。
 * 読む量自体は`git`の実行の`maxBuffer`（10MB）で頭打ちになる。
 */
export const REVIEW_DIFF_MAX_CHARS = 512 * 1024;

const BINARY_DIFF_ERROR = 'バイナリのファイルは表示できません。VS Codeで開いてください';

/** diffエディタの左側（比較元のファイル）を読む仮想ドキュメントのscheme。 */
export const MC_BASE_SCHEME = 'agent-mc-base';

export interface McHostDeps {
  review: ReviewTracker;
  gitScreen?: McHostPort['gitScreen'];
  devServers?: McHostPort['devServers'];
  conversationCwd?: McHostPort['conversationCwd'];
  takeover?: McHostPort['takeover'];
  restorer?: McHostPort['restorer'];
  git: GitCommandRunner;
  windowId: string;
  /** Reloadで切れた会話（`provider:threadId` → 中身）。再開・外すとここから消す。 */
  resumable: Map<string, RunningTurnEntry>;
  /** 再開した・外した再開待ちを、次の起動へ持ち越さないようにする（`RunningTurnJournal.forget`）。 */
  forgetResumable(entry: RunningTurnEntry): void;
  openThread(
    provider: McProvider,
    threadId: string,
    title: string,
    cwd: string | undefined,
  ): Promise<void>;
  /** このウィンドウで実行中のターンを持つ会話の数。 */
  runningTurnCount(): number;
  /** MCを開く（通知の「開く」）。 */
  showMissionControl(): void;
  log: Logger;
}

export function resumeKey(target: { provider: McProvider; threadId: string }): string {
  return `${target.provider}:${target.threadId}`;
}

interface BaseQuery {
  key?: string | undefined;
  file?: string | undefined;
}

function baseUri(query: BaseQuery, file: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: MC_BASE_SCHEME,
    path: `/${file}`,
    query: JSON.stringify(query),
  });
}

function parseBaseQuery(uri: vscode.Uri): BaseQuery {
  try {
    const value = JSON.parse(uri.query) as unknown;
    if (typeof value !== 'object' || value === null) {
      return {};
    }
    const v = value as Record<string, unknown>;
    return {
      key: typeof v.key === 'string' ? v.key : undefined,
      file: typeof v.file === 'string' ? v.file : undefined,
    };
  } catch {
    return {};
  }
}

export function createMissionControlHost(deps: McHostDeps): {
  port: McHostPort & Required<Pick<McHostPort, 'observe'>>;
  disposables: vscode.Disposable[];
} {
  const notifier = new McNotifier({
    enabled: () => readNotificationsConfig().approvalPending,
    show: (notification) => {
      playNotificationSound('approvalPending', false);
      void vscode.window
        .showInformationMessage(notificationMessage(notification), 'Mission Controlを開く')
        .then((choice) => {
          if (choice !== undefined) {
            deps.showMissionControl();
          }
        });
    },
    setTimer: (callback, ms) => setTimeout(callback, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  });

  // 比較元の中身は、レビュー待ちの一覧に載っているファイルだけを読む（`diffSource`が確かめる）
  const provider: vscode.TextDocumentContentProvider = {
    provideTextDocumentContent: async (uri) => {
      const query = parseBaseQuery(uri);
      if (query.key === undefined || query.file === undefined) {
        return '';
      }
      const source = deps.review.diffSource(query.key, query.file);
      if (source === undefined || source.file.untracked) {
        return '';
      }
      const shown = await deps.git.run(
        ['show', `${source.base}:${source.file.path}`],
        source.toplevel,
      );
      return shown.code === 0 ? shown.stdout : '';
    },
  };

  const port: McHostPort & Required<Pick<McHostPort, 'observe'>> = {
    gitScreen: deps.gitScreen,
    devServers: deps.devServers,
    conversationCwd: deps.conversationCwd,
    takeover: deps.takeover,
    restorer: deps.restorer,
    async openDiff(target, file) {
      const key = formatSessionTarget(target);
      const source = deps.review.diffSource(key, file);
      if (source === undefined) {
        return 'このファイルはレビュー待ちの一覧にありません';
      }
      const absolute = path.join(source.toplevel, source.file.path);
      const left = baseUri({ key, file }, source.file.path);
      // 消したファイルは右側を空の文書にする（実ファイルが無いと開けない）
      const right = existsSync(absolute)
        ? vscode.Uri.file(absolute)
        : baseUri({}, source.file.path);
      await vscode.commands.executeCommand(
        'vscode.diff',
        left,
        right,
        `${source.file.path}（${path.basename(source.toplevel)}）`,
      );
      return undefined;
    },
    async reviewDiff(target, file) {
      const source = deps.review.diffSource(formatSessionTarget(target), file);
      if (source === undefined) {
        return { error: 'このファイルはレビュー待ちの一覧にありません' };
      }
      // 追跡済みのファイルは`git diff --numstat`の追加行数が`-`（未定義）ならバイナリ
      if (!source.file.untracked && source.file.added === undefined) {
        return { error: BINARY_DIFF_ERROR };
      }
      const args = source.file.untracked
        ? [...REVIEW_DIFF_ARGS, '--no-index', '--', '/dev/null', source.file.path]
        : [...REVIEW_DIFF_ARGS, source.base, '--', source.file.path];
      const result = await deps.git.run(args, source.toplevel, { env: LOCAL_GIT_ENV });
      // `--no-index`は差分があると1で終わる。時間切れや出力の上限で止まった場合も1になるが、
      // そのときはstderrに理由が入るので、途中までの差分を成功として返さない
      const untrackedDiffered = source.file.untracked && result.code === 1 && result.stderr === '';
      if (result.code !== 0 && !untrackedDiffered) {
        return { error: '差分を読めませんでした。ファイルの状態を確認してください' };
      }
      if (result.stdout.length > REVIEW_DIFF_MAX_CHARS) {
        return { error: '差分が大きすぎて表示できません。VS Codeで開いてください' };
      }
      if (/^Binary files .* differ$/mu.test(result.stdout)) {
        return { error: BINARY_DIFF_ERROR };
      }
      return { diff: result.stdout };
    },
    reviewAck(target) {
      return deps.review.acknowledge(formatSessionTarget(target))
        ? undefined
        : 'このセッションはレビュー待ちではありません';
    },
    async resume(target) {
      const key = resumeKey(target);
      const entry = deps.resumable.get(key);
      if (target.windowId !== deps.windowId) {
        // 再開は会話を持つウィンドウでしかできない（Issue #2518。ブラウザーからは配信担当の分だけ）
        return '別のVS Codeウィンドウの会話です。そのウィンドウのMission Controlで開き直してください';
      }
      if (entry === undefined) {
        return 'この会話は再開待ちではありません';
      }
      // 開き終わるまでの間に重ねて押されても二重に開かないよう、先に一覧から外す
      deps.resumable.delete(key);
      try {
        await deps.openThread(entry.provider, entry.threadId, entry.title, entry.cwd);
      } catch (error) {
        deps.resumable.set(key, entry);
        throw error;
      }
      deps.forgetResumable(entry);
      deps.log.info(`Mission Control: Reloadで切れた会話を開き直した（${entry.provider}）`);
      return undefined;
    },
    resumeDismiss(target) {
      const entry = deps.resumable.get(resumeKey(target));
      if (entry === undefined || target.windowId !== deps.windowId) {
        return 'この会話は再開待ちではありません';
      }
      deps.resumable.delete(resumeKey(target));
      deps.forgetResumable(entry);
      return undefined;
    },
    async reloadWindow() {
      const running = deps.runningTurnCount();
      if (running > 0) {
        const proceed = 'Reloadする';
        const choice = await vscode.window.showWarningMessage(
          `実行中のターンが${String(running)}件あります。Reloadすると中断され、Mission Controlに「再開待ち」として出ます。Reloadしますか？`,
          { modal: true },
          proceed,
        );
        if (choice !== proceed) {
          return 'Reloadを取りやめました';
        }
      }
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
      return undefined;
    },
    observe(snapshot, foreground) {
      notifier.observe(snapshot, foreground);
    },
  };

  return {
    port,
    disposables: [
      vscode.workspace.registerTextDocumentContentProvider(MC_BASE_SCHEME, provider),
      { dispose: () => notifier.dispose() },
    ],
  };
}

/** 会話の`activity`から、Reloadで切れる「実行中のターン」かを判定する。 */
export function isRunningTurn(activity: string): boolean {
  return activity !== 'idle';
}
