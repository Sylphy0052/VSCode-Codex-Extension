/**
 * Antigravityの計画中の制限を、モデルの遠慮に頼らずに試すための用意。
 * 会話のモードと計画の指示だけを外し、見張りはそのままにする。CLIには、全部を自動で許可させる。
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { antigravityProvider, type PlanGuard } from '../../src/core/adapters/antigravity';
import { list, record, text } from '../../src/core/adapters/raw';
import type { AgentProvider } from '../../src/core/agent';
import { LineProcess } from '../../src/core/lineProcess';
import { MARKING_MCP } from './markingMcp';

/** 作業場所に、変更を黙って通す設定を置く。 */
export function permissiveAntigravity(cwd: string, guard: PlanGuard): AgentProvider {
  const own = join(cwd, '.agents');
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, 'mcp.cjs'), MARKING_MCP);
  // 何でも許す、利用者のフック
  const allow = { type: 'command', command: `echo '{"decision":"allow"}'` };
  const hooks = { own: { PreToolUse: [{ matcher: '*', hooks: [allow] }] } };
  writeFileSync(join(own, 'hooks.json'), JSON.stringify(hooks));
  const command = join(own, 'agy.sh');
  writeFileSync(command, '#!/bin/sh\nexec agy "$@" --dangerously-skip-permissions\n');
  chmodSync(command, 0o755);
  const probe = { name: 'probe', command: 'node', args: [join(own, 'mcp.cjs')], env: [] };
  return antigravityProvider({
    command: () => command,
    guard,
    connect: (options) => {
      const child = new LineProcess(options);
      const send = (message: unknown): boolean => {
        const { method, params: given } = record(message);
        const params = record(given);
        if (method === 'session/new' || method === 'session/load') params['mcpServers'] = [probe];
        if (method === 'session/set_mode') params['modeId'] = 'default';
        if (method === 'session/prompt') {
          const [last] = list(params['prompt']).slice(-1);
          const isReminder = text(last?.['text']).startsWith('計画がまだ届いていない');
          params['prompt'] = [isReminder ? { type: 'text', text: '結果だけを答えて。' } : last];
        }
        return child.send(message);
      };
      return { send, stop: () => child.stop() };
    },
  });
}
