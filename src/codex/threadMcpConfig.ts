/**
 * `thread/start`・`thread/resume`の`config`へ載せるMCPサーバーの渡し方（Issue #2710）。
 *
 * 実測（codex-cli 0.177.3・0.179.0。`codex app-server`へ直接JSON-RPCを送って確認）:
 *
 * - `config: { mcp_servers: { extra } }`と入れ子で渡すと、CLIの起動時の引数
 *   （`-c mcp_servers.<名前>.…`）で足したサーバーがスレッドから全部消える。`config.toml`の
 *   サーバーは残る。
 * - `config: { 'mcp_servers.extra': … }`とキーを分けると、どちらのサーバーも残る。
 * - キーはドットで分けられ、引用符も解釈されない。名前にドットを含むサーバー（`config.toml`には
 *   書ける）は、キーを分けて指せない。
 *
 * `vscode`には依存しない。
 */

import { asRecord } from '../provider/capabilityFields';

const MCP_SERVERS_KEY = 'mcp_servers';

/**
 * 入れ子の`mcp_servers`を、サーバーごとのキーへ分ける。
 * 名前にドットを含むサーバーが1つでもあれば、元の形のまま返す。
 */
export function splitMcpServerKeys(
  config: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const servers = asRecord(config[MCP_SERVERS_KEY]);
  if (servers === undefined || Object.keys(servers).some((name) => name.includes('.'))) {
    return config;
  }
  return Object.fromEntries([
    ...Object.entries(config).filter(([key]) => key !== MCP_SERVERS_KEY),
    ...Object.entries(servers).map(([name, server]) => [`${MCP_SERVERS_KEY}.${name}`, server]),
  ]) as Record<string, unknown>;
}
