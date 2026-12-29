import { claudeProvider } from '../core/adapters/claude';
import { codexProvider } from '../core/adapters/codex';
import type { AgentProvider } from '../core/agent';
import type { CliId } from '../shared/model';

/** 使えるCLI。`configured`は設定に書いた実行ファイルの場所で、空なら名前で探す。 */
export function createProviders(
  configured: (cli: CliId) => string | undefined,
): ReadonlyMap<CliId, AgentProvider> {
  const command = (cli: CliId, name: string) => (): string => configured(cli)?.trim() || name;
  const all = [
    claudeProvider({ command: command('claude', 'claude') }),
    codexProvider({ command: command('codex', 'codex') }),
  ];
  return new Map(all.map((provider) => [provider.id, provider]));
}
