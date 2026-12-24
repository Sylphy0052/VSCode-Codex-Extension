import * as fsPromises from 'node:fs/promises';
import * as vscode from 'vscode';
import type { Logger } from '../log';
import {
  launchAntigravitySession,
  readAntigravityModels,
  type AntigravityLauncher,
} from './antigravityLaunch';
import {
  nodeGitCommandRunner,
  nodeWorktreeFileSystem,
  WorktreeCreationQueue,
} from '../orchestrator/worktree';
import { withSafeGitConfig } from '../util/safeGit';
import type {
  McAntigravityLaunchRequest,
  McLaunchDefaults,
  McLaunchRequest,
  McLocalEndpoint,
  McProvider,
  McSettingOrigin,
} from '../webview/missionControl/protocol';
import {
  buildLaunchRepos,
  createSessionWorktree,
  removeUnusedSessionWorktree,
  launchMissionControlSession,
  type McWorktreeDeps,
  pushRecentRepo,
  readRecentRepos,
} from './missionControlLaunch';
import {
  buildLaunchChoices,
  readLaunchDefaults,
  rememberLaunchDefaults,
  resolveLaunchSettings,
  type EffectiveLaunchSettings,
  type LaunchCatalog,
} from './missionControlLaunchOptions';
import type { McRepoResolver } from './missionControlModel';
import { openTargetFor, type SettingKey } from './settingOrigin';
import type { McLaunchPort } from './missionControlView';

/** Mission Controlから最近起動したrepo（globalState）。 */
const RECENT_REPOS_KEY = 'agent.missionControl.recentRepos';
/** repoごとの前回の起動オプション（globalState。Issue #2149の2）。 */
const LAUNCH_DEFAULTS_KEY = 'agent.missionControl.launchDefaults';

const DEFAULT_STALL_MINUTES = 5;
const DEFAULT_REPLY_WAIT_MINUTES = 30;
const MAX_MINUTES = 1440;

/** `agent`節の分数の設定をmsで返す。範囲外（1〜1440）・数値でない値は既定へ丸める。 */
function readMinutesMs(key: string, fallback: number): number {
  const raw = vscode.workspace.getConfiguration('agent').get<unknown>(key, fallback);
  const minutes =
    typeof raw === 'number' && Number.isFinite(raw) && raw >= 1 && raw <= MAX_MINUTES
      ? raw
      : fallback;
  return minutes * 60_000;
}

/** 設定`agent.missionControl.stallMinutes`をmsで返す。範囲外・数値でない値は既定へ丸める。 */
export function readMissionControlStallMs(): number {
  return readMinutesMs('missionControl.stallMinutes', DEFAULT_STALL_MINUTES);
}

/** 設定`agent.missionControl.replyWaitMinutes`をmsで返す（Issue #2171）。丸め方は停滞と同じ。 */
export function readMissionControlReplyWaitMs(): number {
  return readMinutesMs('missionControl.replyWaitMinutes', DEFAULT_REPLY_WAIT_MINUTES);
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await fsPromises.stat(target)).isDirectory();
  } catch {
    return false;
  }
}

export interface MissionControlLauncherDeps {
  resolveRepo: McRepoResolver;
  globalState: vscode.Memento;
  /** VS Codeでいま開いているフォルダー（ワークスペースの並び順）。 */
  openFolders(): string[];
  /** 開いているセッションのcwd（全ウィンドウ）。 */
  sessionCwds(): Array<string | undefined>;
  /** 履歴に出るセッションのcwd（新しい順）。 */
  historyCwds(): Promise<Array<string | undefined>>;
  /**
   * 既存の`openNew` / `openNewWithPrompt`で会話を開く。`settings`があればその設定で開く。
   * `draft`があれば送らずに入力欄へ入れる（Issue #2180）。
   * `background`なら、見ているタブを隠さずに開く（Issue #2439）。
   */
  open(
    provider: McProvider,
    cwd: string,
    prompt: string,
    settings?: EffectiveLaunchSettings,
    draft?: string,
    background?: boolean,
  ): Promise<string | undefined>;
  /** model・プリセット・拡張機能の設定（起動オプションの候補と検証に使う）。 */
  loadModels(): Promise<void>;
  catalog(): Promise<LaunchCatalog>;
  /** ローカル推論の接続先と、導入済みのモデルの状態（Issue #2422・#2436）。画面を開くたびに聞く。 */
  localEndpoints?(): Promise<McLocalEndpoint[]>;
  /** 推論サーバーを起動・停止する（Issue #2435）。 */
  localServer?: McLaunchPort['localServer'];
  /** モデルの取得・削除の画面を出す（Issue #2434）。 */
  manageModels?: McLaunchPort['manageModels'];
  /** CLIの設定ファイルのパス（採用元を開くとき用。Issue #2405）。画面からは受け取らない。 */
  settingFiles?(): { claude: string; codex: string };
  /** Antigravityの会話を開く側（Issue #2653）。無ければ起動画面から始められない。 */
  antigravity?: AntigravityLauncher;
  log: Logger;
}

/**
 * 起動値の採用元を開く（Issue #2405）。開く先は`openTargetFor`の許可表で決め、画面から届いた
 * 文字列をパスや設定キーとして使わない。開けなければ理由の文を返す。
 */
export async function openSettingSource(
  deps: MissionControlLauncherDeps,
  provider: McProvider,
  key: SettingKey,
  origin: McSettingOrigin,
): Promise<string | undefined> {
  const target = openTargetFor(provider, key, origin);
  if (target === undefined) return 'この採用元は開けません';
  if (origin === 'cliConfig') {
    const file = deps.settingFiles?.()[provider];
    if (file === undefined || file === '') return '設定ファイルの場所が分かりません';
    try {
      await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true });
    } catch (e: unknown) {
      deps.log.warn(`Mission Control: CLIの設定ファイルを開けませんでした: ${String(e)}`);
      return '設定ファイルを開けませんでした（まだ無い可能性があります）';
    }
    return undefined;
  }
  // ワークスペースの層はワークスペースの設定画面、それ以外はユーザーの設定画面をキーで絞って開く
  if (origin === 'workspace' && (vscode.workspace.workspaceFolders?.length ?? 0) === 0) {
    return 'ワークスペースが開かれていません';
  }
  const command =
    origin === 'workspace'
      ? 'workbench.action.openWorkspaceSettings'
      : 'workbench.action.openSettings';
  try {
    await vscode.commands.executeCommand(command, target);
  } catch (e: unknown) {
    deps.log.warn(`Mission Control: 設定画面を開けませんでした: ${String(e)}`);
    return '設定画面を開けませんでした';
  }
  return undefined;
}

/** Mission Controlの新規起動（Issue #2137の1・2）のうち、vscodeに依る部分を組む。 */
export function createMissionControlLauncher(deps: MissionControlLauncherDeps): McLaunchPort {
  const worktrees = new WorktreeCreationQueue();
  const recent = (): string[] => readRecentRepos(deps.globalState.get<unknown>(RECENT_REPOS_KEY));
  const defined = (values: Array<string | undefined>): string[] =>
    values.filter((v): v is string => v !== undefined);
  const defaults = (): Record<string, McLaunchDefaults> =>
    readLaunchDefaults(deps.globalState.get<unknown>(LAUNCH_DEFAULTS_KEY));
  const resolve = async (request: McLaunchRequest) =>
    resolveLaunchSettings(request.provider, request, await deps.catalog(), request);
  const checkRevision = (
    request: McLaunchRequest,
    resolved: Awaited<ReturnType<typeof resolve>>,
  ) => {
    if (resolved && 'error' in resolved) return resolved.error;
    if (
      request.preset &&
      (!resolved?.preview || request.previewRevision !== resolved.preview.revision)
    ) {
      return 'プレビュー後に権限または設定が変わりました。最新の起動値と理由を確認し、再度起動してください。';
    }
    return undefined;
  };
  const worktreeDeps: McWorktreeDeps = {
    git: withSafeGitConfig(nodeGitCommandRunner),
    worktreeFs: nodeWorktreeFileSystem,
    worktrees,
    appendExclude: async (file, line) => {
      const current = await fsPromises.readFile(file, 'utf8').catch(() => '');
      if (current.split(/\r?\n/u).includes(line)) {
        return;
      }
      const prefix = current === '' || current.endsWith('\n') ? '' : '\n';
      await fsPromises.appendFile(file, `${prefix}${line}\n`, 'utf8');
    },
  };
  const { antigravity } = deps;
  const warn = (message: string) => deps.log.warn(message);
  return {
    ...(antigravity === undefined
      ? {}
      : {
          antigravityModels: (cwd: string) => readAntigravityModels(cwd, { antigravity, warn }),
          async launchAntigravity(
            request: McAntigravityLaunchRequest,
            {
              canChoose = true,
              allowAnyMode,
              background,
              recordGivenWorktree,
              remember = true,
            } = {},
          ) {
            const result = await launchAntigravitySession(
              request,
              canChoose,
              {
                antigravity,
                createWorktree: (cwd) => createSessionWorktree(cwd, worktreeDeps),
                removeWorktree: (cwd) => removeUnusedSessionWorktree(cwd, worktreeDeps),
                warn,
              },
              {
                ...(background === undefined ? {} : { background }),
                ...(allowAnyMode === undefined ? {} : { allowAnyMode }),
                ...(recordGivenWorktree === undefined ? {} : { recordGivenWorktree }),
              },
            );
            if (!result.ok || !remember) return result;
            try {
              await deps.globalState.update(
                RECENT_REPOS_KEY,
                pushRecentRepo(recent(), request.cwd),
              );
            } catch (e: unknown) {
              // 会話は始まっているので、失敗として返すと二重に始めさせてしまう
              warn(`Mission Control: 最近使ったrepoを保存できませんでした: ${String(e)}`);
            }
            return result;
          },
        }),
    openSettingSource: (provider, key, origin) => openSettingSource(deps, provider, key, origin),
    async previewPreset(request) {
      const resolved = await resolve(request);
      if (resolved && 'error' in resolved) return resolved;
      return resolved?.preview ?? { error: 'プリセットを選んでください' };
    },
    async choices() {
      const [localEndpoints] = await Promise.all([deps.localEndpoints?.(), deps.loadModels()]);
      return buildLaunchChoices(await deps.catalog(), defaults(), localEndpoints);
    },
    localEndpoints: () => deps.localEndpoints?.() ?? Promise.resolve([]),
    ...(deps.localServer === undefined ? {} : { localServer: deps.localServer }),
    ...(deps.manageModels === undefined ? {} : { manageModels: deps.manageModels }),
    async options() {
      let history: string[] = [];
      try {
        history = defined(await deps.historyCwds());
      } catch (e: unknown) {
        // 履歴が読めなくても、開いているセッションと最近使ったrepoは出す
        deps.log.warn(`Mission Control: 履歴から起動先の候補を読めませんでした: ${String(e)}`);
      }
      return buildLaunchRepos(
        {
          openFolders: deps.openFolders(),
          recent: recent(),
          sessionCwds: defined(deps.sessionCwds()),
          historyCwds: history,
        },
        deps.resolveRepo,
        isDirectory,
      );
    },
    async pickFolder() {
      const picked = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: 'このフォルダで起動',
        title: 'Mission Control: 新規セッションの作業フォルダ',
      });
      const folder = picked?.[0];
      if (folder === undefined || folder.scheme !== 'file') {
        return undefined;
      }
      const info = deps.resolveRepo(folder.fsPath);
      return { path: folder.fsPath, key: info.key, label: info.label, source: 'picked' };
    },
    createWorktree: (cwd, baseCommit) => createSessionWorktree(cwd, worktreeDeps, baseCommit),
    async launch(request, options) {
      const resolved = await resolve(request);
      if (resolved !== undefined && 'error' in resolved) {
        return { ok: false, error: resolved.error };
      }
      const changed = checkRevision(request, resolved);
      if (changed) return { ok: false, error: changed };
      for (const warning of resolved?.warnings ?? []) {
        deps.log.warn(`Mission Control: ${warning}`);
      }
      const recheck = async () =>
        request.preset ? checkRevision(request, await resolve(request)) : undefined;
      let sendError: string | undefined;
      if (resolved?.preview && request.prompt.trim()) {
        resolved.confirmSend = async () => {
          sendError = await recheck();
          return !sendError;
        };
      }
      const result = await launchMissionControlSession(
        request,
        {
          ...worktreeDeps,
          isDirectory,
          beforeOpen: recheck,
          open: options?.background
            ? (provider, cwd, prompt, settings, draft) =>
                deps.open(provider, cwd, prompt, settings, draft, true)
            : deps.open,
        },
        resolved,
      );
      if (sendError)
        return {
          ok: false,
          error: '会話の接続中に設定が変わったため、最初の指示は送信していません。' + sendError,
        };
      if (result.ok && options?.remember !== false) {
        await deps.globalState.update(RECENT_REPOS_KEY, pushRecentRepo(recent(), request.cwd));
        // ローカルの起動は覚えない。前回の外部の選択も、空の値で上書きしない（Issue #2422）
        if (resolved?.local === undefined) {
          await deps.globalState.update(
            LAUNCH_DEFAULTS_KEY,
            rememberLaunchDefaults(defaults(), deps.resolveRepo(request.cwd).key, {
              provider: request.provider,
              model: request.model,
              effort: request.effort,
              approval: request.approval,
              preset: request.preset,
            }),
          );
        }
      }
      return result;
    },
  };
}
