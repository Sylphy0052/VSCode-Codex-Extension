import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import * as vscode from 'vscode';

import { removeMcpConfigFile, writeMcpConfigFile } from '../claude/mcpConfigFile';
import { startHttpMcpServer, type HttpMcpServerHandle } from '../orchestrator/mcpHttpServer';
import {
  failure,
  success,
  toolTextResult,
  type JsonRpcRequest,
  type McpConnection,
} from '../orchestrator/messaging';
import type { ConversationRef } from '../provider/conversation';
import { Consultations, consultationText, consultTool, type Answer, type Turn } from './consult';

export const ADVISOR_SERVER = 'session_advisor';
type Provider = ConversationRef['provider'];

function settings() {
  if (!vscode.workspace?.isTrusted || !vscode.workspace.getConfiguration) return;
  const config = vscode.workspace.getConfiguration('agent.advisor');
  if (config.get('enabled') !== true) return;
  const limit = config.get<number>('limit', 3);
  const seconds = config.get<number>('timeoutSeconds', 60);
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 20 ||
    !Number.isInteger(seconds) ||
    seconds < 5 ||
    seconds > 300
  )
    return;
  return { limit, seconds };
}

export function advisorEnabled() {
  return settings() !== undefined;
}

export async function openAntigravityAdvisor(
  http: boolean,
  cwd: string,
  current: () => Turn | undefined,
  closed: () => boolean,
  budget?: { used: number },
) {
  if (!advisorEnabled() || closed()) return;
  if (http) return openAdvisor('antigravity', cwd, current, closed, budget);
  void vscode.window.showWarningMessage(
    'このAntigravity接続はHTTP MCP非対応のためAdvisorは無効です。',
  );
}

// 会話ごとに許可を取り、ワークスペース設定やツール引数からは相談先を選ばせない。
export async function openAdvisor(
  provider: Provider,
  cwd: string | undefined,
  current: () => Turn | undefined,
  closed: () => boolean,
  budget = { used: 0 },
): Promise<Advisor | undefined> {
  const options = settings();
  if (!options || closed()) return;
  try {
    const select = '相談先を選ぶ';
    const optIn = await vscode.window.showInformationMessage(
      provider + ' のこの会話でAdvisorを使いますか？',
      {
        modal: true,
        detail:
          (cwd ?? '') +
          '\nGitHub Copilotへの相談は最大' +
          options.limit +
          '回です。外部送信の前に毎回内容を確認します。',
      },
      select,
    );
    if (optIn !== select || closed() || !advisorEnabled()) return;
    const models = await vscode.lm?.selectChatModels({ vendor: 'copilot' });
    if (closed()) return;
    const choices = models
      ?.filter((m) => m.vendor === 'copilot')
      .map((model) => ({
        label: model.name,
        description: model.id,
        model,
      }));
    if (!choices?.length) {
      void vscode.window.showWarningMessage(
        'Advisorを使うにはVS CodeでGitHub Copilotのモデルを有効にしてください。',
      );
      return;
    }
    const choice = await vscode.window.showQuickPick(choices, {
      title: provider + ' · ' + (cwd ?? '') + ' の相談先（GitHub Copilot）',
      placeHolder:
        'この会話で作業役に相談を許可するモデルを選択。Escで無効。送信のたびに内容を確認します。',
    });
    if (!choice || closed() || !advisorEnabled()) return;
    const advisor = new Advisor(provider, choice.model, current, budget, options);
    await advisor.listen();
    if (!closed() && advisor.active()) return advisor;
    advisor.dispose();
  } catch {
    void vscode.window.showWarningMessage(
      'Advisorを開始できません。Copilotの利用権限と接続を確認し、会話を開き直してください。',
    );
  }
  return;
}

export class Advisor {
  private server?: HttpMcpServerHandle;
  private token = '';
  private configFile: string | undefined;
  private calls: Consultations;
  private listed = false;
  private cliApproval?: { id: string | number; source: vscode.CancellationTokenSource };
  private interrupted: Turn['revision'] | undefined;
  private disposed = false;
  private readonly changes: vscode.Disposable;

  constructor(
    private readonly provider: Provider,
    private readonly model: vscode.LanguageModelChat,
    private readonly current: () => Turn | undefined,
    private readonly budget: { used: number },
    private readonly options: { limit: number; seconds: number },
  ) {
    this.calls = this.newCalls();
    this.changes = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('agent.advisor')) this.dispose();
    });
  }

  active() {
    const config = settings();
    return (
      !this.disposed &&
      config?.limit === this.options.limit &&
      config.seconds === this.options.seconds
    );
  }

  private newCalls() {
    return new Consultations(this.budget, this.options.limit, this.options.seconds * 1000, () =>
      this.active() ? this.current() : undefined,
    );
  }

  async listen() {
    try {
      this.server = await startHttpMcpServer((token) => {
        if (token !== this.token || this.disposed) return;
        const turn = this.current();
        return {
          connectionId: token,
          handle: (connection) => this.handle(connection, turn),
          cancel: (id) => this.calls.cancel(id),
        };
      });
      this.token = randomBytes(16).toString('hex');
      if (this.disposed) void this.server.close();
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  codexServers() {
    if (!this.active() || !this.server) return {};
    return {
      [ADVISOR_SERVER]: {
        url: this.server.urlForToken(this.token),
        type: 'streamable_http',
        tool_timeout_sec: this.options.seconds + 10,
      },
    };
  }

  acpServers(name = ADVISOR_SERVER) {
    if (!this.active() || !this.server) return [];
    return [{ name, type: 'http', url: this.server.urlForToken(this.token), headers: [] }];
  }

  // 休止から復帰するたびに旧プロセスのURLを失効させる。
  claudeConfig(storage: string) {
    if (!this.active() || !this.server) return [];
    this.calls.cancelAll();
    this.calls = this.newCalls();
    this.listed = false;
    this.token = randomBytes(16).toString('hex');
    if (this.configFile) removeMcpConfigFile(this.configFile);
    try {
      this.configFile = writeMcpConfigFile(join(storage, 'advisor'), 'advisor', {
        [ADVISOR_SERVER]: { type: 'http', url: this.server.urlForToken(this.token) },
      });
      return [this.configFile];
    } catch {
      this.dispose();
      void vscode.window.showWarningMessage(
        'Advisorの接続設定を保存できないため、この会話では無効にしました。',
      );
      return [];
    }
  }

  /** CLIへの応答だけを許可する。実際に届いた本文の送信はaskで別に確認する。 */
  async confirmConsult(id: string | number, args: unknown): Promise<boolean> {
    const turn = this.current();
    if (
      !turn ||
      !this.active() ||
      !this.listed ||
      this.cliApproval ||
      this.interrupted === turn.revision ||
      !(typeof id === 'string' ? /^[A-Za-z0-9._:-]{1,160}$/u.test(id) : Number.isSafeInteger(id)) ||
      !consultationText(args)
    )
      return false;

    const { sessionId, revision, model } = turn;
    const source = new vscode.CancellationTokenSource();
    this.cliApproval = { id, source };
    const timeout = this.options.seconds * 1000;
    const deadline = performance.now() + timeout;
    const timer = setTimeout(() => source.cancel(), timeout);
    try {
      const allow = '今回だけ許可';
      const choice = await vscode.window.showQuickPick(
        ['拒否', allow],
        {
          title: this.provider + ' · ' + ADVISOR_SERVER + ' の consult を実行しますか？',
          placeHolder: '会話 ' + sessionId + ' · 要求 ' + id + '（外部送信は別途確認）',
        },
        source.token,
      );
      const now = this.current();
      return (
        choice === allow &&
        !source.token.isCancellationRequested &&
        performance.now() < deadline &&
        this.active() &&
        now?.sessionId === sessionId &&
        now.revision === revision &&
        now.model === model
      );
    } finally {
      clearTimeout(timer);
      delete this.cliApproval;
      source.dispose();
    }
  }

  cancelApproval(id: string | number) {
    if (this.cliApproval?.id === id) this.cliApproval.source.cancel();
  }

  interrupt() {
    this.interrupted = this.current()?.revision;
    this.cliApproval?.source.cancel();
    this.calls.interrupt();
  }
  endTurn() {
    this.cliApproval?.source.cancel();
    this.calls.cancelAll();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.endTurn();
    this.changes.dispose();
    if (this.configFile) removeMcpConfigFile(this.configFile);
    void this.server?.close();
  }

  private handle(connection: McpConnection, turn: Turn | undefined) {
    const calls = this.calls;
    connection.onRequest((request) => {
      void this.dispatch(connection, request, calls, turn).then(
        (response) => connection.send(response),
        () => connection.send(failure(request.id, -32603, '相談に失敗しました')),
      );
    });
  }

  private async dispatch(
    connection: McpConnection,
    request: JsonRpcRequest,
    calls: Consultations,
    received: Turn | undefined,
  ) {
    const { id, method, params } = request;
    if (request.jsonrpc !== '2.0' || (typeof id !== 'number' && typeof id !== 'string'))
      return failure(id, -32600, '不正な要求です');
    if (method === 'initialize')
      return success(id, {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: ADVISOR_SERVER, version: '1' },
      });
    if (method === 'ping') return success(id, {});
    if (method === 'tools/list') {
      this.listed = this.active();
      return success(id, { tools: this.listed ? [consultTool] : [] });
    }
    if (method !== 'tools/call') return failure(id, -32601, '未対応の要求です');
    if (
      !this.listed ||
      !this.active() ||
      !params ||
      typeof params !== 'object' ||
      !('name' in params) ||
      params.name !== consultTool.name ||
      !('arguments' in params)
    )
      return failure(id, -32602, '相談ツールを利用できません');
    const text = consultationText(params.arguments);
    if (!text) return failure(id, -32602, '質問と抜粋を確認してください');
    const answer = await calls.consult(id, received, (turn, signal, valid) => {
      connection.onClose(() => calls.cancel(id));
      return this.ask(text, turn, signal, valid, () => calls.cancel(id));
    });
    return success(id, toolTextResult(JSON.stringify(answer), answer.outcome !== 'ok'));
  }

  private async ask(
    text: string,
    turn: Turn,
    signal: AbortSignal,
    valid: () => boolean,
    cancel: () => void,
  ): Promise<Answer> {
    const { id, vendor, version } = this.model;
    if (vendor !== 'copilot' || turn.model === id) return { outcome: 'denied' };
    const number = this.budget.used;
    const allow = 'この内容を送信';
    const choice = await vscode.window.showWarningMessage(
      this.provider + ' の作業役からGitHub Copilot（' + id + '）に外部送信しますか？',
      {
        modal: true,
        detail:
          '相談 ' +
          number +
          ' / ' +
          this.options.limit +
          '　会話 ' +
          turn.sessionId +
          '\n秘密情報が含まれていないことを確認してください。\n\n' +
          text,
      },
      allow,
    );
    if (choice !== allow) return { outcome: 'denied' };
    if (!valid()) return { outcome: 'stale' };
    const models = await vscode.lm.selectChatModels({ vendor, id });
    const target = models.find((m) => m.vendor === vendor && m.id === id && m.version === version);
    if (!target) return { outcome: 'unsupported' };
    if (!valid()) return { outcome: 'stale' };
    return vscode.window.withProgress<Answer>(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Advisor #' + number + ' · ' + this.provider + ' · ' + id + ' · ' + turn.sessionId,
        cancellable: true,
      },
      async (_, token): Promise<Answer> => {
        const subscription = token.onCancellationRequested(cancel);
        try {
          if (!valid() || token.isCancellationRequested) return { outcome: 'cancelled' };
          return await this.request(target, text, signal, valid);
        } finally {
          subscription.dispose();
        }
      },
    );
  }

  private async request(
    target: vscode.LanguageModelChat,
    text: string,
    signal: AbortSignal,
    valid: () => boolean,
  ): Promise<Answer> {
    const source = new vscode.CancellationTokenSource();
    const abort = () => source.cancel();
    signal.addEventListener('abort', abort, { once: true });
    try {
      // 履歴、作業場所、ファイルやMCPのツールは渡さない。テキスト以外を実行する経路も持たない。
      const response = await target.sendRequest(
        [vscode.LanguageModelChatMessage.User(text)],
        {},
        source.token,
      );
      let advice = '';
      for await (const part of response.text) {
        if (!valid()) return { outcome: 'stale' };
        advice += part;
        if (advice.length > 16000) return { outcome: 'failed' };
      }
      return advice.trim() ? { outcome: 'ok', advice } : { outcome: 'failed' };
    } finally {
      signal.removeEventListener('abort', abort);
      source.cancel();
      source.dispose();
    }
  }
}
