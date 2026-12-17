/**
 * Claude Codeの会話で使えるスキル・ツール・MCPサーバー・プラグインの材料を、CLIの応答から読む
 * （Issue #2404）。vscodeにもプロセスにも依存しない純関数だけを置く。
 *
 * 材料は`system`/`init`イベントと`mcp_status`の応答だけで、ツールは実行しない。
 */

import type { CapabilityCandidate, ObservedMcpServer } from '../provider/capabilities';
import { MCP_SERVER_ORIGIN } from '../provider/capabilities';

/** `system`/`init`イベントが知らせる、実行時に登録済みの名前。 */
export interface InitCapabilities {
  /** MCP由来でない組み込みツールの名前（`mcp__`で始まるものは`mcp_status`側から取る）。 */
  builtinTools: string[];
  skills: string[];
  plugins: string[];
}

export interface McpStatusCapabilities {
  candidates: CapabilityCandidate[];
  observed: ObservedMcpServer[];
  /**
   * claude.aiのコネクタをまだ読み込んでいる（応答の`connectorsPending: true`）。
   * 実測（CLI 2.1.351）: 起動直後は`mcpServers: []`とこの印だけが返り、15秒後には9件そろった。
   * このときの空の一覧は「MCPが無い」ではない。
   */
  connectorsPending: boolean;
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const rec = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function names(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((v): v is string => typeof v === 'string' && v !== '');
}

/** `system`/`init`イベントから`tools`・`skills`・`plugins`を読む。initでなければ`undefined`。 */
export function readInitCapabilities(event: Record<string, unknown>): InitCapabilities | undefined {
  if (event['type'] !== 'system' || event['subtype'] !== 'init') {
    return undefined;
  }
  const plugins: string[] = [];
  if (Array.isArray(event['plugins'])) {
    for (const entry of event['plugins']) {
      const name = str(rec(entry)?.['name']);
      if (name !== '') {
        plugins.push(name);
      }
    }
  }
  return {
    builtinTools: names(event['tools']).filter((t) => !t.startsWith('mcp__')),
    skills: names(event['skills']),
    plugins,
  };
}

function observeServer(
  name: string,
  status: string,
  error: string,
  tools: string[] | undefined,
): ObservedMcpServer {
  switch (status) {
    case 'connected':
      return { name, state: 'available', tools };
    case 'disabled':
      return { name, state: 'disabled', tools: undefined };
    case 'pending':
      return { name, state: 'pending', tools: undefined };
    case 'needs-auth':
      return {
        name,
        state: 'failed',
        reason: error !== '' ? error : '認証が必要',
        tools: undefined,
      };
    case 'failed':
      return {
        name,
        state: 'failed',
        reason: error !== '' ? error : '接続に失敗',
        tools: undefined,
      };
    default:
      return { name, state: 'pending', tools: undefined };
  }
}

/** `mcp_status`の応答から、MCPサーバーの候補と観測を作る。一覧が無ければ`undefined`。 */
export function readMcpStatusCapabilities(payload: unknown): McpStatusCapabilities | undefined {
  const raw = rec(payload)?.['mcpServers'];
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const candidates: CapabilityCandidate[] = [];
  const observed: ObservedMcpServer[] = [];
  for (const entry of raw) {
    const server = rec(entry);
    const name = str(server?.['name']);
    if (server === undefined || name === '') {
      continue;
    }
    const status = str(server['status']);
    const scope = str(server['scope']);
    candidates.push({
      kind: 'mcpServer',
      origin: scope !== '' ? scope : MCP_SERVER_ORIGIN,
      name,
      enabled: status !== 'disabled',
    });
    const toolList = Array.isArray(server['tools'])
      ? server['tools'].map((t) => str(rec(t)?.['name'])).filter((n) => n !== '')
      : [];
    observed.push(observeServer(name, status, str(server['error']), toolList));
  }
  return { candidates, observed, connectorsPending: rec(payload)?.['connectorsPending'] === true };
}
