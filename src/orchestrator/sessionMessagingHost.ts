import { randomBytes } from 'node:crypto';

import {
  pruneStaleMcpConfigFiles,
  removeMcpConfigFile,
  writeMcpConfigFile,
} from '../claude/mcpConfigFile';

import { startHttpMcpServer, type HttpMcpServerHandle } from './mcpHttpServer';
import {
  MESSAGING_MCP_SERVER_NAME,
  MessagingMcpServer,
  TaskMessagingHub,
  type DiscussionPort,
  type DispatchErrorLogPort,
  type McpConnection,
  type McpTransportPort,
  type RecallLineagePort,
  type SessionProfilePort,
  type SessionLinkEvent,
  type StartRoadmapOrchestratorPort,
  type DebatePort,
  type WebGptDiscussionPort,
} from './messaging';
import { formatToolUsageMetricsLine, ToolUsageCounter } from './toolUsageMetrics';
import { formatSessionTarget, type SessionBridgePort, type SessionProvider } from './sessionBridge';

/**
 * 通常のチャットセッション向けのメッセージング用MCPサーバ（Issue #1305）。
 *
 * ワークフローのrunは`runner.ts`がrunごとにMCPサーバを立てるが（`startHttpMcpTransport`）、
 * `codex.newChat` / `claude.newChat`で開いた普通の会話にはその口が無く、エージェントは
 * `list_sessions` も `send_message` も呼べなかった。ここはウィンドウにつき1つのHTTPサーバを
 * 立て、セッション1つにつき1つのURLを発行する。
 *
 * **hubはセッションごとに作り、HTTPサーバだけを共有する。** `TaskMessagingHub`は
 * 「セッション宛に送った総数」（`MAX_MESSAGES_PER_RUN`）をインスタンスごとに数える。
 * ウィンドウで1つのhubを共有すると、VS Codeを開いている限りカウンタが累積し、いずれ
 * どのセッションからも送れなくなる。セッション単位で持てば上限もセッション単位で効く。
 *
 * hubへ渡すのは`sessionBridge`だけで、`orchestratorControl`（ワークフローの制御）と
 * `handoff`（ファイル受け渡し）は渡さない。通常の会話にワークフロー由来の権限を与えない。
 */

/** セッション1つ分の登録。CLIへ渡すURLと、宛先が確定したときの束縛口を持つ。 */
export interface SessionMessagingRegistration {
  /** CLIの起動設定へ書き込むMCPサーバのURL。 */
  url: string;
  /**
   * Claude Codeの`--mcp-config`へ渡す設定ファイルのパス。URLを引数へ直接書くとトークンが
   * プロセスの引数一覧に載るため、権限600のファイルに書いてパスだけを渡す（Issue #1905）。
   * Claude以外、`configDir`が無いとき、書けなかったときは`undefined`で、その場合は呼び出し側が
   * `url`をJSONで渡す。
   */
  claudeConfigPath: string | undefined;
  /**
   * このセッションのスレッドid（Codexは`threadId`、Claude Codeは`sessionId`）が確定した
   * 時点で呼ぶ。これを呼ぶまでURLは404のままで、要求を一切受け付けない。
   *
   * 送信元の名乗り（`from`）はここで組み立てた宛先refに固定され、リクエストの中身からは
   * 一切取らない（`mcpHttpServer.ts`のJSDoc参照）。
   */
  bind(threadId: string): void;
  /** セッションが閉じたときに呼ぶ。トークンを失効させ、以後そのURLは404になる。 */
  dispose(): void;
}

export interface SessionMessagingHost {
  /**
   * セッション1つ分のURLを発行する。`bind`を呼ぶまでは宛先が未確定で、要求は通らない。
   *
   * Codexは`thread/start`の応答でしかスレッドidが判らないため、起動前にここでURLを取り、
   * 起動後に`bind`する。Claude Codeは起動前にセッションidが決まるため、発行直後に
   * `bind`できる。
   *
   * `options.webGptDiscussion`を渡すと、その会話へ`start_webgpt_discussion`を見せる
   * （Issue #2051）。タスク実行の会話では渡さない。
   */
  register(
    provider: SessionProvider,
    options?: SessionMessagingRegisterOptions,
  ): SessionMessagingRegistration;
  close(): Promise<void>;
}

export interface SessionMessagingRegisterOptions {
  /** この会話でWebGPTとの議論を始める口（Issue #2051）。会話に束縛した関数を渡す。 */
  webGptDiscussion?: WebGptDiscussionPort | undefined;
  /** この会話から新しい会話2つの議論を始める口（Issue #2622）。会話に束縛した関数を渡す。 */
  debate?: DebatePort | undefined;
  /** この会話のmodel/effortを変える口（Issue #2053）。会話に束縛した関数を渡す。 */
  sessionProfile?: SessionProfilePort | undefined;
  /**
   * この会話でロードマップのオーケストレータモードを起動する口（Issue #2070）。会話に束縛した
   * 関数を渡す。Orchestratorと工程セッションでは渡さない。
   */
  startRoadmapOrchestrator?: StartRoadmapOrchestratorPort | undefined;
}

export interface SessionMessagingHostDeps {
  /** このウィンドウのid（`SessionHubWriter`が書くファイル名と同じ値）。宛先refの組み立てに使う。 */
  windowId: string;
  /** セッション宛の解決。`extension.ts`が組み立てた実体を毎回読む（値で持たない）。 */
  sessionBridge: () => SessionBridgePort | undefined;
  /** セッション間メッセージの記録の口（Issue #2372）。 */
  recordSessionLink?: ((event: SessionLinkEvent) => void) | undefined;
  /** 引き継ぎ系列の年表を作る口（Issue #2372）。 */
  recallLineage?: RecallLineagePort | undefined;
  /**
   * 複数セッションの議論の口（Issue #2418）。ウィンドウ共通で、Claude・Codex・Antigravityの
   * 通常の会話すべてに`discuss`を見せる。設定の切替が既存の会話へ効くよう、`tools/list`のたびに
   * 呼ぶ関数で受け、`undefined`を返す間は見せない。
   */
  discussion?: (() => DiscussionPort | undefined) | undefined;
  logPort?: DispatchErrorLogPort;
  /**
   * ツールの実利用率の記録（Issue #1324 受入基準1）。会話ごとにカウンタを持ち、有効な間の
   * 呼び出しだけを数えて、会話の`dispose`時点でも有効なら1行出す。`enabled`は毎回読む
   * （会話の途中で設定を切り替えても効く）。ワークフローのrun側（`runner.ts`）と設定キーは同じ。
   */
  toolUsageMetrics?: { enabled: () => boolean; log: (line: string) => void };
  /** Claude Code用のMCP設定ファイルを置くディレクトリ。省略するとファイルを作らない。 */
  configDir?: string;
}

interface SessionEntry {
  provider: SessionProvider;
  /** 宛先ref。`bind`されるまでは`undefined`で、その間この接続は使えない。 */
  ref: string | undefined;
  /** この接続へ1リクエストを渡す。`MessagingMcpServer`が登録したハンドラ。 */
  handler: ((connection: McpConnection) => void) | undefined;
}

export async function startSessionMessagingHost(
  deps: SessionMessagingHostDeps,
): Promise<SessionMessagingHost> {
  const entries = new Map<string, SessionEntry>();

  const server: HttpMcpServerHandle = await startHttpMcpServer((token) => {
    const entry = entries.get(token);
    if (entry?.ref === undefined || entry.handler === undefined) {
      return undefined;
    }
    const handler = entry.handler;
    return { connectionId: entry.ref, handle: (connection) => handler(connection) };
  });

  const CONFIG_PREFIX = 'session-messaging-mcp';
  const configPaths = new Set<string>();
  let closed = false;
  if (deps.configDir !== undefined) pruneStaleMcpConfigFiles(deps.configDir, CONFIG_PREFIX);

  return {
    register(
      provider: SessionProvider,
      options?: SessionMessagingRegisterOptions,
    ): SessionMessagingRegistration {
      const token = randomBytes(16).toString('hex');
      const entry: SessionEntry = { provider, ref: undefined, handler: undefined };
      const transport: McpTransportPort = {
        onConnection(handler) {
          entry.handler = handler;
        },
      };
      const hub = new TaskMessagingHub({
        // 通常の会話はワークフローのrunに属さない。run内のタスクは1つも無い
        listRunTasks: () => [],
        sessionBridge: deps.sessionBridge,
        recordSessionLink: deps.recordSessionLink,
        recallLineage: deps.recallLineage,
        sessionOnly: true,
        get discussion() {
          return deps.discussion?.();
        },
        webGptDiscussion: options?.webGptDiscussion,
        debate: options?.debate,
        sessionProfile: options?.sessionProfile,
        startRoadmapOrchestrator: options?.startRoadmapOrchestrator,
      });
      // 有効かどうかは呼び出しのたびと会話の終了時に読む。通常の会話はrunより長く開いたままに
      // なりやすく、登録時に1回だけ決めると、設定を切り替えても既存の会話へ反映されない
      const metrics = deps.toolUsageMetrics;
      const toolUsage = metrics === undefined ? undefined : new ToolUsageCounter();
      const mcpServer = new MessagingMcpServer(
        hub,
        transport,
        deps.logPort,
        metrics === undefined || toolUsage === undefined
          ? undefined
          : {
              record: (taskId, toolName) => {
                if (metrics.enabled()) toolUsage.record(taskId, toolName);
              },
            },
      );
      void mcpServer; // 生成することで`transport.onConnection`にハンドラを登録させる
      entries.set(token, entry);
      const url = server.urlForToken(token);
      let claudeConfigPath: string | undefined;
      // close後に書くと掃除する者がいなくなる
      if (provider === 'claude' && deps.configDir !== undefined && !closed) {
        try {
          claudeConfigPath = writeMcpConfigFile(deps.configDir, CONFIG_PREFIX, {
            [MESSAGING_MCP_SERVER_NAME]: { type: 'http', url },
          });
          configPaths.add(claudeConfigPath);
        } catch (error) {
          // 書けなければ呼び出し側がURLを直接渡す（引数には載るが、会話は他セッションと話せる）
          deps.logPort?.error(
            `セッション間メッセージングのMCP設定ファイルを書けませんでした: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return {
        url,
        claudeConfigPath,
        bind(threadId: string): void {
          entry.ref = formatSessionTarget({ windowId: deps.windowId, provider, threadId });
        },
        dispose(): void {
          // 終了時点で無効なら、途中まで数えた分も出さない。呼ばれなかった会話は行を出さない
          // （接続ごとの集計が空）
          if (metrics !== undefined && toolUsage !== undefined && metrics.enabled()) {
            for (const counts of toolUsage.snapshot()) {
              metrics.log(formatToolUsageMetricsLine(`chat-${provider}`, counts));
            }
          }
          entries.delete(token);
          if (claudeConfigPath !== undefined) {
            removeMcpConfigFile(claudeConfigPath);
            configPaths.delete(claudeConfigPath);
          }
        },
      };
    },
    async close(): Promise<void> {
      closed = true;
      await server.close();
      entries.clear();
      for (const path of configPaths) removeMcpConfigFile(path);
      configPaths.clear();
    },
  };
}
