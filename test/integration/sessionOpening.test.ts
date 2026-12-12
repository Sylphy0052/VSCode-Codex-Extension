import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { FakeAppServerConnection, createFakeClaudeSpawn } from './helpers/chat';
import { activateExtension } from './helpers/extension';
import { readManifest } from './helpers/manifest';
import { waitFor } from './helpers/waitFor';

interface Opening {
  windowId: string;
  generation: number;
  status: string;
}

interface Reply {
  seq: number;
  ok: boolean;
  history?: Array<{
    threadId: string;
    provider: string;
    opening: Opening;
  }>;
  opened?: { kind: string; text?: string };
}

suite('Mission Controlの会話履歴', () => {
  test('F054: 同じIDの2つのCLIに復帰しても起動・送信を繰り返さない', async function () {
    this.timeout(60000);
    const { chat } = await activateExtension();
    assert.ok(chat);
    const claude = createFakeClaudeSpawn();
    const create = vscode.window.createWebviewPanel;
    // 実パネルで、履歴画面からの要求だけを模擬する。
    const requests = new vscode.EventEmitter<unknown>();
    const replies = new Map<number, Reply>();
    const wait = { timeoutMs: 10000, intervalMs: 50 };
    let seq = 0;
    async function call(message: object): Promise<Reply> {
      const id = ++seq;
      requests.fire({ ...message, seq: id });
      const reply = await waitFor(() => replies.get(id), Boolean, wait);
      assert.ok(reply?.ok);
      return reply;
    }

    try {
      chat.setClaudeSpawn(claude.spawn);
      await vscode.commands.executeCommand('claude.newChat');
      await waitFor(() => claude.calls.length, Boolean, wait);
      const args = claude.calls[0]!.args;
      const sessionId = args[args.indexOf('--session-id') + 1];
      assert.ok(sessionId);
      let codex: FakeAppServerConnection | undefined;
      chat.setCodexConnection((notify, request) => {
        codex = Object.assign(new FakeAppServerConnection(notify, request), {
          processIdentity: {},
        });
        codex.respond('thread/start', () => ({ thread: { id: sessionId } }));
        return codex;
      });
      await vscode.commands.executeCommand('codex.newChat');
      await waitFor(() => codex?.called('thread/start'), Boolean, wait);
      assert.ok(codex);
      const before = codex.startedCount;
      vscode.window.createWebviewPanel = (...args) => {
        const panel = create(...args);
        if (panel.viewType === 'agent.missionControl') {
          Object.defineProperty(panel.webview, 'onDidReceiveMessage', { value: requests.event });
          const post = panel.webview.postMessage.bind(panel.webview);
          panel.webview.postMessage = (message: Reply & { type: string }) => {
            if (message.type === 'reply') replies.set(message.seq, message);
            return post(message);
          };
        }
        return panel;
      };
      await vscode.commands.executeCommand('agent.missionControl.open');
      requests.fire({ type: 'ready' });
      const { history } = await call({ type: 'history' });
      const fixture = readManifest();
      for (const stored of [fixture.codex.unnamed, fixture.claude.inScope]) {
        const opening = history?.find((i) => i.threadId === stored.id)?.opening;
        assert.ok(opening);
        const result = await call({
          type: 'openSession',
          sessionId: stored.id,
          windowId: opening.windowId,
          generation: opening.generation,
          mode: 'history',
        });
        assert.equal(result.opened?.kind, 'history');
        assert.ok(result.opened.text?.includes(stored.firstMessage));
      }
      for (const provider of ['codex', 'claude']) {
        const opening: Opening | undefined = history?.find(
          (i) => i.threadId === sessionId && i.provider === provider,
        )?.opening;
        assert.equal(opening?.status, 'running');
        const message: object = {
          type: 'openSession',
          sessionId,
          windowId: opening.windowId,
          generation: opening.generation,
          mode: 'terminal',
        };
        for (let i = 0; i < 2; i++) assert.equal((await call(message)).opened?.kind, 'terminal');
        if (provider === 'claude') {
          claude.processes[0]!.kill();
          assert.equal((await call(message)).opened?.kind, 'history');
        }
      }
      requests.fire({ type: 'ready' });
      await call({ type: 'history' });
      assert.equal(claude.processes.length, 1);
      assert.equal(claude.processes[0]!.writtenLines().filter((m) => m.type === 'user').length, 0);
      assert.equal(codex.startedCount, before);
      assert.equal(codex.callsFor('thread/start').length, 1);
      assert.equal(codex.callsFor('thread/resume').length, 0);
      assert.equal(codex.callsFor('turn/start').length, 0);
    } finally {
      vscode.window.createWebviewPanel = create;
      requests.dispose();
      chat.setClaudeSpawn(undefined);
      chat.setCodexConnection(undefined);
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }
  });
});
