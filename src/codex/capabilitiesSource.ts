/**
 * Codexの会話で使えるMCPサーバー・ツール・プラグインの材料を、`mcpServerStatus/list`の
 * 応答から読む（Issue #2404）。vscodeにもプロセスにも依存しない純関数だけを置く。
 *
 * `detail: 'full'`で呼んだ応答の各要素は`runtimeStatus`（notStarted|starting|connected|
 * authenticationRequired|failed|cancelled|disabled|null）と`toolsError`を持つ。
 */

import type { CapabilityCandidate, ObservedMcpServer } from '../provider/capabilities';

export interface McpServerStatusCapabilities {
  candidates: CapabilityCandidate[];
  observed: ObservedMcpServer[];
  /** 応答に出てきたpluginId（重複なし）。 */
  plugins: string[];
}

/** 設定由来のサーバーの提供元。 */
export const CONFIG_ORIGIN = 'config';

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const rec = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function observe(entry: Record<string, unknown>, name: string): ObservedMcpServer {
  const status = typeof entry['runtimeStatus'] === 'string' ? entry['runtimeStatus'] : null;
  const toolsError = str(entry['toolsError']);
  const toolsRec = rec(entry['tools']);
  const tools = toolsRec === undefined ? [] : Object.keys(toolsRec);
  const failed = (reason: string): ObservedMcpServer => ({
    name,
    state: 'failed',
    reason,
    tools: undefined,
  });
  switch (status) {
    case 'connected':
      return toolsError !== '' ? failed(toolsError) : { name, state: 'available', tools };
    case 'disabled':
      return { name, state: 'disabled', tools: undefined };
    case 'notStarted':
    case 'starting':
      return { name, state: 'pending', tools: undefined };
    case 'authenticationRequired':
      return failed('認証が必要');
    case 'failed':
    case 'cancelled':
      return failed(toolsError !== '' ? toolsError : status);
    case null:
      if (rec(entry['serverInfo']) !== undefined) {
        return toolsError !== '' ? failed(toolsError) : { name, state: 'available', tools };
      }
      return { name, state: 'pending', reason: '実行時の状態なし', tools: undefined };
    default:
      return { name, state: 'pending', tools: undefined };
  }
}

/**
 * `mcpServerStatus/list`の応答（全ページを`data`へまとめたもの）から候補と観測を作る。
 * `enabledMap`は`config/read`由来の有効/無効（`parseConfigMcpServersEnabled`）。
 * 省略した名前は有効とみなす。応答に`data`配列が無ければ`undefined`。
 */
export function readMcpServerStatusCapabilities(
  result: unknown,
  enabledMap: ReadonlyMap<string, boolean> = new Map(),
): McpServerStatusCapabilities | undefined {
  const data = rec(result)?.['data'];
  if (!Array.isArray(data)) {
    return undefined;
  }
  const candidates: CapabilityCandidate[] = [];
  const observed: ObservedMcpServer[] = [];
  const plugins: string[] = [];
  const seenNames = new Set<string>();
  for (const raw of data) {
    const entry = rec(raw);
    const name = str(entry?.['name']);
    if (entry === undefined || name === '' || seenNames.has(name)) {
      continue;
    }
    seenNames.add(name);
    const pluginId = str(entry['pluginId']);
    if (pluginId !== '' && !plugins.includes(pluginId)) {
      plugins.push(pluginId);
    }
    candidates.push({
      kind: 'mcpServer',
      origin: pluginId !== '' ? `plugin:${pluginId}` : CONFIG_ORIGIN,
      name,
      enabled: enabledMap.get(name) ?? true,
    });
    observed.push(observe(entry, name));
  }
  // 応答に出てこない設定だけのサーバーも候補に残す
  for (const [name, enabled] of enabledMap) {
    if (!seenNames.has(name)) {
      candidates.push({ kind: 'mcpServer', origin: CONFIG_ORIGIN, name, enabled });
    }
  }
  return { candidates, observed, plugins };
}
