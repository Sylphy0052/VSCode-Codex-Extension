import * as vscode from 'vscode';
import type { LocalInferenceEndpoint } from '../localInference/endpoint';
import {
  formatByteSize,
  progressText,
  shortVersion,
  type DeletePlan,
  type ManagedModel,
  type ModelActionResult,
  type ModelInventory,
  type ModelManager,
  type PullPlan,
} from '../localInference/modelManager';
import type { PullRecord } from '../localInference/pullRecord';
import { offerEndpointSettings } from './localInferenceServers';

/**
 * コマンド「ローカルのモデルを取得・削除…」（Issue #2434）の画面側。
 * 版・容量・使用中の会話の判定は`src/localInference/modelManager.ts`。
 */

const SEARCH_URL = 'https://ollama.com/search';
const PULL_BUTTON = '取得する';
const DELETE_BUTTON = '削除する';
const RESUME = '続きから取得…';
const FORGET = '中断の記録を消す';

const UNKNOWN_STORAGE = '不明（推論先のプロセスから確かめられません）';

type MenuAction =
  | { kind: 'pull' }
  | { kind: 'search' }
  | { kind: 'active'; record: PullRecord }
  | { kind: 'interrupted'; record: PullRecord }
  | { kind: 'model'; model: ManagedModel };

interface MenuItem extends vscode.QuickPickItem {
  action?: MenuAction;
}

const sizeText = (bytes: number | undefined): string =>
  bytes === undefined ? '不明' : formatByteSize(bytes);

function menuItems({ models, active, interrupted }: ModelInventory): MenuItem[] {
  const separator = (label: string, count: number): MenuItem[] =>
    count === 0 ? [] : [{ label, kind: vscode.QuickPickItemKind.Separator }];
  return [
    { label: '$(cloud-download) モデルを取得…', action: { kind: 'pull' } },
    {
      label: '$(link-external) Ollamaのサイトでモデルを探す',
      description: 'ブラウザーで開きます',
      action: { kind: 'search' },
    },
    ...separator('取得中・中断した取得', active.length + interrupted.length),
    ...active.map((record): MenuItem => ({
      label: `$(sync) ${record.modelId}`,
      description: `取得中（${progressText(record)}）`,
      action: { kind: 'active', record },
    })),
    ...interrupted.map((record): MenuItem => ({
      label: `$(debug-pause) ${record.modelId}`,
      description: `中断（${progressText(record)}） — 選ぶと再開できます`,
      action: { kind: 'interrupted', record },
    })),
    ...separator('導入済み — 選ぶと削除を確認します', models.length),
    ...models.map((model): MenuItem => ({
      label: `$(package) ${model.id}`,
      description: `${sizeText(model.sizeBytes)}、版 ${shortVersion(model.version)}`,
      action: { kind: 'model', model },
    })),
  ];
}

function pullDetail(plan: PullPlan): string {
  const { release, storage, neededBytes, freeBytes, replaces, previous } = plan;
  const free =
    freeBytes === undefined
      ? '不明。足りないと途中で失敗します。空きを確かめてから始めてください'
      : formatByteSize(freeBytes);
  return [
    `推論先: ${plan.endpoint.label}（${plan.endpoint.baseUrl}）`,
    `版: ${shortVersion(release.digest)}`,
    `容量: ${formatByteSize(release.totalBytes)}（これから使う分: ${formatByteSize(neededBytes)}）`,
    `保存先: ${storage ?? UNKNOWN_STORAGE}`,
    `保存先の空き: ${free}`,
    ...(previous !== undefined && previous.digest !== release.digest
      ? [
          '',
          `中断した取得の版（${shortVersion(previous.digest)}）から、配布元の版が変わっています。`,
        ]
      : []),
    ...(replaces === undefined
      ? []
      : [
          '',
          `導入済みの版（${shortVersion(replaces.version)}）を置き換えます。以前の版で始めた会話は、再開できなくなります。取得が終わるまで、このモデルを使わないでください。`,
        ]),
  ].join('\n');
}

async function confirmPull(plan: PullPlan): Promise<boolean> {
  const answer = await vscode.window.showWarningMessage(
    `モデル「${plan.modelId}」を取得しますか？`,
    { modal: true, detail: pullDetail(plan) },
    PULL_BUTTON,
  );
  return answer === PULL_BUTTON;
}

async function confirmDelete({ endpoint, model, storage }: DeletePlan): Promise<boolean> {
  const answer = await vscode.window.showWarningMessage(
    `モデル「${model.id}」を削除しますか？`,
    {
      modal: true,
      detail: [
        `推論先: ${endpoint.label}（${endpoint.baseUrl}）`,
        `版: ${shortVersion(model.version)}`,
        `容量: ${sizeText(model.sizeBytes)}`,
        `保存先: ${storage ?? UNKNOWN_STORAGE}`,
        '',
        'このモデルを使う会話は開いていません。閉じた会話のうち、このモデルで始めたものは再開できなくなります。',
        '登録していない推論先やターミナルなど、この拡張機能の外からの利用は分かりません。別のウィンドウで始めたばかりの会話と、ウィンドウの再読み込み後にまだ表示していないタブの会話は、数えていないことがあります。',
      ].join('\n'),
    },
    DELETE_BUTTON,
  );
  return answer === DELETE_BUTTON;
}

function show(result: ModelActionResult): void {
  void (result.ok
    ? vscode.window.showInformationMessage(result.message)
    : vscode.window.showErrorMessage(result.message));
}

function runPull(manager: ModelManager, plan: PullPlan): Thenable<ModelActionResult> {
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `「${plan.modelId}」を取得しています`,
      cancellable: true,
    },
    (progress, token) => {
      const controller = new AbortController();
      const subscription = token.onCancellationRequested(() => controller.abort());
      const { totalBytes } = plan.release;
      let shown = '';
      return manager
        .pull(
          plan,
          (completedBytes) => {
            // Ollamaは1秒に十数回知らせる。表示が変わるときだけ更新する
            const message = progressText({ completedBytes, totalBytes });
            if (message !== shown) {
              shown = message;
              progress.report({ message });
            }
          },
          controller.signal,
        )
        .finally(() => subscription.dispose());
    },
  );
}

async function pullModel(
  manager: ModelManager,
  endpoint: LocalInferenceEndpoint,
  name: string,
): Promise<void> {
  const planned = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `「${name}」の版と容量を調べています…`,
    },
    () => manager.planPull(endpoint, name),
  );
  if (!planned.ok) {
    show(planned);
    return;
  }
  if (await confirmPull(planned.plan)) {
    show(await runPull(manager, planned.plan));
  }
}

async function handleInterrupted(
  manager: ModelManager,
  endpoint: LocalInferenceEndpoint,
  record: PullRecord,
): Promise<void> {
  const answer = await vscode.window.showQuickPick(
    [
      { label: RESUME },
      {
        label: FORGET,
        description:
          '途中のデータは保存先に残り、推論サーバーの起動時にOllamaが消します（中断から1時間たったもの）',
      },
    ],
    { title: `中断した取得: ${record.modelId}` },
  );
  if (answer?.label === RESUME) {
    await pullModel(manager, endpoint, record.modelId);
  } else if (answer?.label === FORGET) {
    await manager.forget(record);
  }
}

async function pickEndpoint(
  endpoints: readonly LocalInferenceEndpoint[],
  endpointId: string | undefined,
): Promise<LocalInferenceEndpoint | undefined> {
  const requested = endpoints.find(({ id }) => id === endpointId);
  if (requested !== undefined || endpoints.length === 1) {
    return requested ?? endpoints[0];
  }
  const picked = await vscode.window.showQuickPick(
    endpoints.map((endpoint) => ({
      label: endpoint.label,
      description: endpoint.baseUrl,
      endpoint,
    })),
    { title: 'モデルを管理する推論先' },
  );
  return picked?.endpoint;
}

/** `endpointId`は、Mission Controlで推論先を選んでいるときだけ渡る。 */
export async function manageLocalModels(
  manager: ModelManager,
  endpoints: readonly LocalInferenceEndpoint[],
  endpointId?: string,
): Promise<void> {
  if (endpoints.length === 0) {
    await offerEndpointSettings();
    return;
  }
  const endpoint = await pickEndpoint(endpoints, endpointId);
  if (endpoint === undefined) {
    return;
  }
  const inventory = await manager.inventory(endpoint);
  if (inventory.status !== 'ok') {
    show({
      ok: false,
      message: `「${endpoint.label}」のモデルの一覧を取れません。推論サーバーが動いているか確かめてください。${inventory.message}`,
    });
    return;
  }
  const picked = await vscode.window.showQuickPick(menuItems(inventory.data), {
    title: `ローカルのモデル: ${endpoint.label}`,
    placeHolder: `保存先: ${inventory.data.storage ?? UNKNOWN_STORAGE}`,
  });
  const action = picked?.action;
  switch (action?.kind) {
    case 'pull': {
      const name = await vscode.window.showInputBox({
        title: '取得するモデル',
        prompt: 'Ollamaの公式の配布元にあるモデルの名前と版。版を省くとlatestになります',
        placeHolder: 'qwen3:0.6b',
      });
      if (name !== undefined && name.trim() !== '') {
        await pullModel(manager, endpoint, name.trim());
      }
      return;
    }
    case 'search':
      await vscode.env.openExternal(vscode.Uri.parse(SEARCH_URL));
      return;
    case 'active':
      show({
        ok: true,
        message: `「${action.record.modelId}」は取得中です。中断は、取得を始めたウィンドウの通知から行います`,
      });
      return;
    case 'interrupted':
      await handleInterrupted(manager, endpoint, action.record);
      return;
    case 'model':
      show(await manager.delete(endpoint, action.model.id, action.model.version, confirmDelete));
      return;
    case undefined:
      return;
  }
}
