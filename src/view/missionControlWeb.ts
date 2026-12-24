import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Logger } from '../log';
import {
  parseAction,
  type SessionControl,
  type SessionControlTarget,
} from './sessionControlMessage';
import { MISSION_CONTROL_STYLES } from '../webview/missionControl/styles';
import { isWebControlActionAllowed } from './missionControlWebPolicy';
import { CITATION_ELSEWHERE_ERROR, hasCitationMarker } from '../provider/sharedReferences';

/** ブラウザーの1タブ分のMission Control（Issue #2517）。webappの受信ストリームが閉じたら`close`。 */
export interface WebMissionControlView {
  receive(message: unknown): void;
  close(): void;
}

/** ブラウザー版Mission Controlの画面を開く。`send`はストリームへ1件書き、書けなければfalse。 */
export type WebMissionControlOpen = (send: (message: unknown) => boolean) => WebMissionControlView;

/** WebUIへ渡すNoteDockの接続設定。項目名は単独起動の環境変数とそろえる（Issue #2519）。 */
export interface NoteDockEnv {
  NOTEDOCK_API_URL?: string | undefined;
  NOTEDOCK_WEB_URL?: string | undefined;
  NOTEDOCK_TOKEN?: string | undefined;
  NOTEDOCK_PROJECTS?: string | undefined;
}

/** NoteDockのトークンを置くSecretStorageのキー。設定ファイルに書くと平文で残り、設定の同期で他の端末へも渡る */
export const NOTEDOCK_TOKEN_SECRET = 'agent.missionControl.noteDockToken';

/**
 * 拡張の設定とSecretStorageからNoteDockの接続設定を組み立てる（Issue #2519）。
 * 設定のAPIの接続先が空なら、これまでどおり環境変数をそのまま使う（トークンも環境変数の分）。
 */
export async function noteDockEnv(
  config: Pick<vscode.WorkspaceConfiguration, 'get'>,
  secrets: Pick<vscode.SecretStorage, 'get'>,
  env: NodeJS.ProcessEnv,
): Promise<NoteDockEnv> {
  const api = config.get<string>('noteDockApiUrl', '').trim();
  if (!api) {
    return {
      NOTEDOCK_API_URL: env.NOTEDOCK_API_URL,
      NOTEDOCK_WEB_URL: env.NOTEDOCK_WEB_URL,
      NOTEDOCK_TOKEN: env.NOTEDOCK_TOKEN,
      NOTEDOCK_PROJECTS: env.NOTEDOCK_PROJECTS,
    };
  }
  return {
    NOTEDOCK_API_URL: api,
    NOTEDOCK_WEB_URL: config.get<string>('noteDockWebUrl', '').trim() || undefined,
    NOTEDOCK_TOKEN: (await secrets.get(NOTEDOCK_TOKEN_SECRET)) || undefined,
    NOTEDOCK_PROJECTS: JSON.stringify(config.get<unknown>('noteDockProjects', {}) ?? {}),
  };
}

/** トークンを入力欄で受け取り、SecretStorageへ保存する。空で確定すると消す。取り消したら何もしない */
export async function promptNoteDockToken(
  secrets: Pick<vscode.SecretStorage, 'store' | 'delete'>,
): Promise<void> {
  const token = await vscode.window.showInputBox({
    title: 'NoteDockのトークン',
    prompt: 'WebUIがNoteDockを読むときに使うトークン。空のまま確定すると保存済みのトークンを消す。',
    password: true,
    ignoreFocusOut: true,
  });
  if (token === undefined) return;
  const trimmed = token.trim();
  if (trimmed) {
    await secrets.store(NOTEDOCK_TOKEN_SECRET, trimmed);
    void vscode.window.showInformationMessage('NoteDockのトークンを保存しました。');
  } else {
    await secrets.delete(NOTEDOCK_TOKEN_SECRET);
    void vscode.window.showInformationMessage('NoteDockのトークンを消しました。');
  }
}

/** WebUIを開くコマンド。`package.json`にも同じidがある */
export const OPEN_WEB_COMMAND = 'agent.missionControl.openWeb';

/**
 * WebUIを開く入口をステータスバーへ出す（Issue #2829）。WebUIは開く操作まで起動しないので、
 * Mission Controlのパネルもサイドバーも開いていないウィンドウから押せる場所に置く。
 * 使用量の項目（`usageStatusBar.ts`の優先度100・99）の右隣に並ぶ。
 */
export function createWebStatusBarItem(): vscode.StatusBarItem {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 98);
  item.name = 'Mission ControlのWebUI';
  item.text = '$(globe) WebUI';
  item.tooltip = 'Mission ControlのWebUIをブラウザーで開く';
  item.command = OPEN_WEB_COMMAND;
  item.show();
  return item;
}

interface Host {
  attach(options: {
    port: number;
    manual: boolean;
    /** 開く操作まで自分からは配信を始めず、ほかのウィンドウが始めた配信にだけ加わる（Issue #2829） */
    passive: boolean;
    storage: string;
    control: (raw: unknown) => Promise<unknown>;
    missionControl?:
      | {
          styles: string;
          script: string;
          open: WebMissionControlOpen;
        }
      | undefined;
    notedock: () => Promise<NoteDockEnv>;
    openBrowser: (url: string) => Thenable<boolean>;
    warn: (message: string) => void;
    /** 画面に出さず、拡張のログだけへ書く */
    log: (message: string) => void;
  }): vscode.Disposable & {
    show(): Promise<void>;
    ready: Promise<unknown>;
  };
}

// 旧WebUIが受ける操作の集合。実際に受けるのは、これと許可表（missionControlWebPolicy.ts）の積
// （許可表だけに寄せると、旧WebUIに無かった操作まで通る）。
const allowed = new Set([
  'open',
  'interrupt',
  'send',
  'rename',
  'pauseLoop',
  'resumeLoop',
  'recentTurns',
  'approvalDetail',
  'approvalDecision',
  'handoffDetail',
  'handoffDecision',
  'pin',
  'unpin',
  'queuedMessages',
  'cancelQueued',
  'sessionSettings',
  'capabilities',
  'childHistory',
  'changeSetting',
  'markRead',
  'fork',
  'handoff',
]);

type WebSession = SessionControlTarget & { handoffKept: boolean | undefined };
type ParsedAction = NonNullable<ReturnType<typeof parseAction>>;

const WEB_CONTROL_DENIED = { ok: false, error: '会話が閉じたか、操作を利用できません。' } as const;

/**
 * 旧WebUIから届いた操作1件を確かめ、送り先と操作を返す。断るときは応答の値を返す。
 * 信頼済みワークスペースかどうかと、破棄済みかどうかは呼び出し側で見る。
 */
export function checkWebControl(
  raw: unknown,
  sessions: readonly WebSession[],
): { target: WebSession; action: ParsedAction } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return WEB_CONTROL_DENIED;
  const data = raw as Record<string, unknown>;
  if (typeof data.action !== 'string' || !allowed.has(data.action)) return WEB_CONTROL_DENIED;
  if (!isWebControlActionAllowed(data.action)) return WEB_CONTROL_DENIED;
  const target = sessions.find(
    ({ windowId, provider, threadId }) =>
      createHash('sha256')
        .update(JSON.stringify([windowId, provider, threadId]))
        .digest('hex') === data.id,
  );
  const action = parseAction({ ...data, limit: 20, before: undefined });
  if (!target || !action || (action.kind === 'send' && !action.text.trim())) {
    return WEB_CONTROL_DENIED;
  }
  // 承認レベルと追加ルートは、ブラウザ経由では変えさせない（ルートは利用者のホストのパスを開く）
  if (
    action.kind === 'changeSetting' &&
    (action.change.setting === 'approvalLevel' || action.change.setting === 'roots')
  ) {
    return WEB_CONTROL_DENIED;
  }
  // 参照資料の引用は共有先・期限をここで照合できないので送らない（Issue #2416）
  if ('text' in action && typeof action.text === 'string' && hasCitationMarker(action.text)) {
    return { ok: false, error: CITATION_ELSEWHERE_ERROR };
  }
  if (target.handoffKept && action.kind !== 'open' && action.kind !== 'recentTurns') {
    return { ok: false, error: '引き継ぎ先の会話を選び直してください。' };
  }
  return { target, action };
}

export function registerMissionControlWeb(
  context: vscode.ExtensionContext,
  log: Logger,
  sessions: () => WebSession[],
  dispatch: SessionControl,
  /** MCの画面を開く口。Managerの組み立ては後で行うので、関数で受ける（Issue #2517）。 */
  openMissionControl?: () => WebMissionControlOpen | undefined,
): void {
  const config = vscode.workspace.getConfiguration('agent.missionControl');
  const port = config.get<number>('webPort', 4317);
  // 既定（オフ）では、開く操作（ステータスバー・地球儀ボタン・コマンド）まで配信を始めない（Issue #2829）
  const autoStart = config.get<boolean>('webAutoStart', false);
  let disposed = false;
  let active: ReturnType<Host['attach']> | undefined;
  let loading: Promise<void> | undefined;
  let showOnLoad = false;
  const warn = (message: string) => {
    log.warn(message);
    void vscode.window.showWarningMessage(message);
  };
  const logOnly = (message: string) => log.warn(message);
  // 失敗の知らせ先。開く操作（`requested`）も自動起動も無いときの失敗は、頼まれていない警告になるのでログだけに残す
  const reportTo = (requested: boolean) => (requested || autoStart ? warn : logOnly);
  const control = async (raw: unknown) => {
    if (!vscode.workspace.isTrusted || disposed) return WEB_CONTROL_DENIED;
    const checked = checkWebControl(raw, sessions());
    if (!('target' in checked)) return checked;
    return dispatch(checked.target, checked.action);
  };

  async function start(manual: boolean) {
    if (!vscode.workspace.isTrusted || disposed) {
      if (manual) warn('WebUIは信頼済みのワークスペースで開いてください。');
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      reportTo(manual)('agent.missionControl.webPortに1〜65535を指定してください。');
      return;
    }
    if (active) return manual ? active.show() : undefined;
    showOnLoad ||= manual;
    if (loading) return loading;
    loading = (async () => {
      const url = pathToFileURL(path.join(context.extensionPath, 'webapp', 'host.js')).href;
      const host = (await import(url)) as Host;
      if (disposed) return;
      active = host.attach({
        port,
        manual: showOnLoad,
        passive: !autoStart,
        storage: context.globalStorageUri.fsPath,
        control,
        missionControl: openMissionControl && {
          styles: MISSION_CONTROL_STYLES,
          script: path.join(context.extensionPath, 'dist', 'missionControl.js'),
          open: (send) => {
            const open = openMissionControl();
            if (!vscode.workspace.isTrusted || disposed || open === undefined) {
              send({ type: 'webUnavailable' });
              return { receive: () => undefined, close: () => undefined };
            }
            return open(send);
          },
        },
        // 設定を変えてもReloadせずに効くよう、毎回読み直す
        notedock: () =>
          noteDockEnv(
            vscode.workspace.getConfiguration('agent.missionControl'),
            context.secrets,
            process.env,
          ),
        warn,
        log: logOnly,
        openBrowser: (address) => vscode.env.openExternal(vscode.Uri.parse(address)),
      });
      await active.ready;
    })()
      .catch(() =>
        reportTo(showOnLoad)('WebUIを読み込めません。拡張のインストールを確認してください。'),
      )
      .finally(() => {
        loading = undefined;
        showOnLoad = false;
      });
    return loading;
  }
  context.subscriptions.push(
    {
      dispose: () => {
        disposed = true;
        active?.dispose();
      },
    },
    vscode.commands.registerCommand(OPEN_WEB_COMMAND, () => start(true)),
    vscode.commands.registerCommand('agent.missionControl.setNoteDockToken', () =>
      promptNoteDockToken(context.secrets),
    ),
    createWebStatusBarItem(),
  );
  // 設定がオフでも読み込む。開く操作をしていないウィンドウも、ほかのウィンドウが始めた配信の
  // 待機には加わり、配信担当が閉じたら引き継ぐ（自分からは始めない）
  if (context.extensionMode !== vscode.ExtensionMode.Test) {
    void start(false);
    context.subscriptions.push(
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        void start(false);
      }),
    );
  }
}
