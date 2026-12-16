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

interface Host {
  attach(options: {
    port: number;
    manual: boolean;
    storage: string;
    control: (raw: unknown) => Promise<unknown>;
    openBrowser: (url: string) => Thenable<boolean>;
    warn: (message: string) => void;
  }): vscode.Disposable & {
    show(): Promise<void>;
    confirm(code: string): Promise<boolean>;
    ready: Promise<unknown>;
  };
}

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
  'changeSetting',
  'markRead',
  'fork',
  'handoff',
]);

export function registerMissionControlWeb(
  context: vscode.ExtensionContext,
  log: Logger,
  sessions: () => (SessionControlTarget & { handoffKept: boolean | undefined })[],
  dispatch: SessionControl,
): void {
  const config = vscode.workspace.getConfiguration('agent.missionControl');
  const port = config.get<number>('webPort', 4317);
  let disposed = false;
  let active: ReturnType<Host['attach']> | undefined;
  let loading: Promise<void> | undefined;
  let showOnLoad = false;
  const warn = (message: string) => {
    log.warn(message);
    void vscode.window.showWarningMessage(message);
  };
  const control = async (raw: unknown) => {
    const denied = { ok: false, error: '会話が閉じたか、操作を利用できません。' };
    if (!vscode.workspace.isTrusted || !raw || typeof raw !== 'object' || disposed) return denied;
    const data = raw as Record<string, unknown>;
    if (typeof data.action !== 'string' || !allowed.has(data.action)) return denied;
    const target = sessions().find(
      ({ windowId, provider, threadId }) =>
        createHash('sha256')
          .update(JSON.stringify([windowId, provider, threadId]))
          .digest('hex') === data.id,
    );
    const action = parseAction({ ...data, limit: 20, before: undefined });
    if (!target || !action || (action.kind === 'send' && !action.text.trim())) return denied;
    if (action.kind === 'changeSetting' && action.change.setting === 'approvalLevel') return denied;
    if (target.handoffKept && action.kind !== 'open' && action.kind !== 'recentTurns') {
      return { ok: false, error: '引き継ぎ先の会話を選び直してください。' };
    }
    return dispatch(target, action);
  };

  let prompting = false;
  async function pairWeb() {
    if (prompting || disposed) return;
    if (!active || !vscode.workspace.isTrusted) {
      warn('信頼済みのウィンドウでMission ControlのWebUIを開いてください。');
      return;
    }
    prompting = true;
    try {
      let prompt = '自分で開いたMission Controlの画面に表示された8桁の番号を入力します。';
      for (let attempt = 0; attempt < 3; attempt++) {
        const value = await vscode.window.showInputBox({
          title: 'Mission ControlのWebUIに接続',
          prompt,
          placeHolder: '確認番号（8桁）',
          ignoreFocusOut: true,
          validateInput: (input) =>
            /^\d{8}$/.test(input.replace(/\s/g, '')) ? undefined : '数字8桁を入力してください。',
        });
        if (value === undefined || disposed || !vscode.workspace.isTrusted) return;
        if (await active.confirm(value.replace(/\s/g, ''))) return;
        prompt = '番号が違うか、有効期限が切れています。ブラウザーの番号を確認してください。';
      }
      warn('ブラウザーを再読み込みし、「WebUIの確認番号を入力」を実行してください。');
    } catch {
      if (!disposed) warn('WebUIに接続できません。再接続してから確認番号を入力してください。');
    } finally {
      prompting = false;
    }
  }

  async function start(manual: boolean) {
    if (!vscode.workspace.isTrusted || disposed) {
      if (manual) warn('WebUIは信頼済みのワークスペースで開いてください。');
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      warn('agent.missionControl.webPortに1〜65535を指定してください。');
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
        storage: context.globalStorageUri.fsPath,
        control,
        warn,
        openBrowser: async (address) => {
          const opened = await vscode.env.openExternal(vscode.Uri.parse(address));
          if (opened) void pairWeb();
          return opened;
        },
      });
      await active.ready;
    })()
      .catch(() => warn('WebUIを読み込めません。拡張のインストールを確認してください。'))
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
    vscode.commands.registerCommand('agent.missionControl.openWeb', () => start(true)),
    vscode.commands.registerCommand('agent.missionControl.pairWeb', pairWeb),
  );
  if (
    context.extensionMode !== vscode.ExtensionMode.Test &&
    config.get<boolean>('webAutoStart', true)
  ) {
    void start(false);
    context.subscriptions.push(
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        void start(false);
      }),
    );
  }
}
