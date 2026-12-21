import * as vscode from 'vscode';
import type { LocalInferenceEndpoint } from '../localInference/endpoint';
import type {
  InferenceServers,
  ServerActionResult,
  ServerSession,
  ServerState,
  ServerUser,
  ServerView,
} from '../localInference/server';
import { serverAddress } from '../localInference/serverRecord';
import type { LocalInferenceSessionStore } from '../localInference/sessionStore';
import type { McLocalServer } from '../webview/missionControl/protocol';
import type { SharedWindowSessions } from './sessionHub';

/**
 * 推論サーバーの起動・停止（Issue #2435）の、画面とコマンドの側。
 * プロセスの扱いは`src/localInference/server.ts`。
 */

const STATE_LABELS: Record<ServerState, string> = {
  running: '動作中',
  starting: '応答待ち',
  unresponsive: '応答なし',
  stopped: '停止中',
};

const STOP_BUTTON = '停止する';

/**
 * 全ウィンドウの開いている会話へ、接続先を付ける。接続先を共有ファイルへ書かない古い版の
 * ウィンドウの会話と、推論先を照合する前の会話は、会話ごとの推論先の記録と今の登録から補う。
 */
export function serverSessions(
  windows: readonly Pick<SharedWindowSessions, 'windowId' | 'sessions' | 'localSessions'>[],
  store: Pick<LocalInferenceSessionStore, 'get'>,
  endpoints: readonly LocalInferenceEndpoint[],
): ServerSession[] {
  return windows.flatMap(({ windowId, sessions, localSessions = [] }) => [
    ...sessions.map(({ provider, threadId, title, activity, localBaseUrl }) => {
      const selection = store.get(provider, threadId);
      const endpointId = selection?.endpointId;
      const baseUrl =
        localBaseUrl ?? endpoints.find((endpoint) => endpoint.id === endpointId)?.baseUrl;
      return {
        windowId,
        provider,
        threadId,
        title,
        activity,
        baseUrl,
        // 古い版のウィンドウの会話で、その接続先の登録が消えている場合など
        ...(endpointId !== undefined && baseUrl === undefined ? { isEndpointUnknown: true } : {}),
        ...(selection === undefined ? {} : { modelId: selection.modelId }),
      };
    }),
    // Antigravityの会話（Issue #2434）は、書いたウィンドウが接続先とモデルを引いて載せる
    ...localSessions.map(
      ({ provider, threadId, title, activity, localBaseUrl, modelId }): ServerSession => ({
        windowId,
        provider,
        threadId,
        title,
        activity,
        baseUrl: localBaseUrl,
        ...(localBaseUrl === undefined ? { isEndpointUnknown: true } : {}),
        ...(modelId === undefined ? {} : { modelId }),
      }),
    ),
  ]);
}

/** 画面へ渡す形。ウィンドウや会話のIDは載せない。 */
export function toMcLocalServer(view: ServerView): McLocalServer {
  return {
    state: view.state,
    owner: view.owner,
    generation: view.generation,
    users: view.users.map((user) => user.title),
    unsupported: view.unsupported,
  };
}

export type LocalServerRequest = { endpointId: string } & (
  { action: 'start' } | { action: 'stop'; generation: string }
);

/** 画面から届いた要求を確かめる。接続先はURLではなく、登録のidで受ける。 */
export function parseLocalServerRequest(
  message: Record<string, unknown>,
): LocalServerRequest | undefined {
  const { endpointId, action, generation } = message;
  if (typeof endpointId !== 'string') {
    return undefined;
  }
  if (action === 'start') {
    return { endpointId, action };
  }
  return action === 'stop' && typeof generation === 'string'
    ? { endpointId, action, generation }
    : undefined;
}

async function confirmStop(baseUrl: string, users: readonly ServerUser[]): Promise<boolean> {
  const affected =
    users.length === 0
      ? 'このサーバーを使う会話は開いていません。'
      : `次の会話は、サーバーを起動し直すまで続けられません。\n${users.map((user) => `・${user.title}`).join('\n')}`;
  const answer = await vscode.window.showWarningMessage(
    `推論サーバー（${baseUrl}）を止めますか？`,
    {
      modal: true,
      detail: `${affected}\n\nターミナルなど、この拡張機能の外からの利用は分かりません。別のウィンドウで始めたばかりの会話は、まだ数えていないことがあります。`,
    },
    STOP_BUTTON,
  );
  return answer === STOP_BUTTON;
}

function stopServer(
  servers: InferenceServers,
  baseUrl: string,
  generation: string,
): Promise<ServerActionResult> {
  return servers.stop(baseUrl, generation, (users) => confirmStop(baseUrl, users));
}

/** 画面からの起動・停止。結果と、操作の後の状態を返す。 */
export async function runLocalServerRequest(
  servers: InferenceServers,
  endpoints: readonly LocalInferenceEndpoint[],
  request: LocalServerRequest,
): Promise<{ result: ServerActionResult; server?: McLocalServer }> {
  const endpoint = endpoints.find((candidate) => candidate.id === request.endpointId);
  if (endpoint === undefined) {
    return { result: { ok: false, message: 'この推論先の登録がありません' } };
  }
  const result =
    request.action === 'start'
      ? await servers.start(endpoint.baseUrl)
      : await stopServer(servers, endpoint.baseUrl, request.generation);
  return { result, server: toMcLocalServer(await servers.describe(endpoint.baseUrl)) };
}

interface ServerItem extends vscode.QuickPickItem {
  baseUrl: string;
  view: ServerView;
}

function describeItem(view: ServerView): string {
  const state = STATE_LABELS[view.state];
  if (view.owner === 'external') {
    return `${state}（外部で起動。ここからは止められません）`;
  }
  if (view.unsupported !== undefined) {
    return `${state}（${view.unsupported}）`;
  }
  return view.state === 'stopped'
    ? `${state} — 選ぶと起動します`
    : `${state}（拡張機能が起動） — 選ぶと停止します`;
}

/** 登録した接続先と、登録を消した後も残っている、拡張機能が起動したサーバー。 */
async function listServers(
  servers: InferenceServers,
  endpoints: readonly LocalInferenceEndpoint[],
): Promise<ServerItem[]> {
  const registered = new Set(endpoints.map(({ baseUrl }) => serverAddress(baseUrl).key));
  const unregistered = (await servers.ownedUrls()).filter(
    (baseUrl) => !registered.has(serverAddress(baseUrl).key),
  );
  const targets = [
    ...endpoints.map(({ label, baseUrl }) => ({ label, baseUrl })),
    ...unregistered.map((baseUrl) => ({ label: '登録を消した接続先', baseUrl })),
  ];
  return Promise.all(
    targets.map(async ({ label, baseUrl }) => {
      const view = await servers.describe(baseUrl);
      const users = view.users.map((user) => `「${user.title}」`).join('、');
      return {
        label: `${label}（${baseUrl}）`,
        description: describeItem(view),
        ...(users === '' ? {} : { detail: `利用中の会話: ${users}` }),
        baseUrl,
        view,
      };
    }),
  );
}

function withProgress<T>(title: string, run: () => Promise<T>): Thenable<T> {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, run);
}

/** 推論先が1つも登録されていないときの案内。 */
export async function offerEndpointSettings(): Promise<void> {
  const openSettings = '設定を開く';
  const answer = await vscode.window.showInformationMessage(
    'ローカルの推論先が登録されていません。設定 agent.localInference.endpoints に追加してください',
    openSettings,
  );
  if (answer === openSettings) {
    await vscode.commands.executeCommand(
      'workbench.action.openSettings',
      'agent.localInference.endpoints',
    );
  }
}

/** コマンド「ローカルの推論サーバーを起動・停止…」。 */
export async function manageInferenceServers(
  servers: InferenceServers,
  endpoints: readonly LocalInferenceEndpoint[],
): Promise<void> {
  const items = await listServers(servers, endpoints);
  if (items.length === 0) {
    await offerEndpointSettings();
    return;
  }
  const picked = await vscode.window.showQuickPick(items, {
    title: 'ローカルの推論サーバーを起動・停止',
    placeHolder: '接続先を選んでください',
  });
  if (picked === undefined) {
    return;
  }
  const { baseUrl, view } = picked;
  if (view.owner === 'external') {
    void vscode.window.showInformationMessage(
      'このサーバーは外部で起動されたため、ここからは止められません',
    );
    return;
  }
  const { generation } = view;
  const result =
    generation === undefined
      ? await withProgress('推論サーバーを起動しています…', () => servers.start(baseUrl))
      : await stopServer(servers, baseUrl, generation);
  if (result.ok) {
    void vscode.window.showInformationMessage(result.message);
  } else {
    void vscode.window.showWarningMessage(result.message);
  }
}
