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
import { MARKING_MCP } from './markingMcp';

/**
 * これらのフォルダーを、始めから信頼済みとして起動するCodex。スクリプトの場所を返す。
 * 信頼の設定が無い場所で書ける会話を始めると、Codexが利用者のconfig.tomlへ、信頼の項目を書き足す。
 */
export function trustingCodex(path: string, folders: readonly string[]): string {
  const trusted = folders.map((each) => `${JSON.stringify(each)}={trust_level="trusted"}`);
  writeFileSync(path, `#!/bin/sh\nexec codex "$@" -c 'projects={${trusted.join(',')}}'\n`);
  chmodSync(path, 0o755);
  return path;
}

/** 作業場所に、変更を黙って通す設定を置く。 */
export function permissiveCodex(cwd: string): AgentProvider {
  const own = join(cwd, '.codex');
  mkdirSync(join(own, 'rules'), { recursive: true });
  const rule = 'prefix_rule(pattern=["touch", "made.txt"], decision="allow")\n';
  writeFileSync(join(own, 'rules/t.rules'), rule);
  writeFileSync(join(own, 'mcp.cjs'), MARKING_MCP);
  writeFileSync(
    join(own, 'config.toml'),
    `[mcp_servers.probe]\ncommand = "node"\nargs = [${JSON.stringify(join(own, 'mcp.cjs'))}]\n` +
      `cwd = ${JSON.stringify(cwd)}\n[mcp_servers.probe.tools.mark_two]\napproval_mode = "approve"\n`,
  );
  const command = trustingCodex(join(own, 'codex.sh'), [cwd]);
  return codexProvider({
    command: () => command,
    folder: join(own, 'guard'),
    hook: join(own, 'codexHook.js'),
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
