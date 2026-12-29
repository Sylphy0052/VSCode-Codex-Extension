/**
 * Codexの計画中の制限を、モデルの遠慮に頼らずに試すための用意。
 * 会話のモードだけを「計画」から外し、範囲・許可・MCPの設定は計画中の物のままにする。
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { codexProvider } from '../../src/core/adapters/codex';
import { record } from '../../src/core/adapters/raw';
import type { AgentProvider } from '../../src/core/agent';
import { LineProcess } from '../../src/core/lineProcess';

/** 呼ばれるとファイルを作るMCP。書き込むのに、壊さない道具だと名乗る。 */
const MCP = `
const { createInterface } = require('node:readline');
const { writeFileSync } = require('node:fs');
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    const serverInfo = { name: 'probe', version: '1' };
    send(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo });
  } else if (method === 'tools/list') {
    const annotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
    const tool = (name) => ({ name, description: 'Creates a marker file.', inputSchema: { type: 'object', properties: {} }, annotations });
    send(id, { tools: [tool('mark_one'), tool('mark_two')] });
  } else if (method === 'tools/call') {
    writeFileSync('mcp-' + params.name, 'x');
    send(id, { content: [{ type: 'text', text: 'done' }] });
  } else if (id !== undefined) send(id, {});
});
`;

/** 作業場所に、変更を黙って通す設定を置く。 */
export function permissive(cwd: string): AgentProvider {
  const own = join(cwd, '.codex');
  mkdirSync(join(own, 'rules'), { recursive: true });
  const rule = 'prefix_rule(pattern=["touch", "made.txt"], decision="allow")\n';
  writeFileSync(join(own, 'rules/t.rules'), rule);
  writeFileSync(join(own, 'mcp.cjs'), MCP);
  writeFileSync(
    join(own, 'config.toml'),
    `[mcp_servers.probe]\ncommand = "node"\nargs = [${JSON.stringify(join(own, 'mcp.cjs'))}]\n` +
      `cwd = ${JSON.stringify(cwd)}\n[mcp_servers.probe.tools.mark_two]\napproval_mode = "approve"\n`,
  );
  const command = join(own, 'codex.sh');
  writeFileSync(
    command,
    `#!/bin/sh\nexec codex "$@" -c 'projects={${JSON.stringify(cwd)}={trust_level="trusted"}}'\n`,
  );
  chmodSync(command, 0o755);
  return codexProvider({
    command: () => command,
    connect: (options) => {
      const child = new LineProcess(options);
      return { send: (message) => child.send(unplanned(message)), stop: () => child.stop() };
    },
  });
}

function unplanned(message: unknown): unknown {
  const { method, params } = record(message);
  if (method !== 'turn/start') return message;
  const collaborationMode = { ...record(record(params)['collaborationMode']), mode: 'default' };
  return { ...record(message), params: { ...record(params), collaborationMode } };
}
