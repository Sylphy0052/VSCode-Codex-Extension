import { claudeProvider } from '../core/adapters/claude';
import { antigravityProvider, type PlanGuard } from '../core/adapters/antigravity';
import { codexProvider } from '../core/adapters/codex';
import type { AgentProvider } from '../core/agent';
import type { CliId } from '../shared/model';

/** 使えるCLI。`configured`は設定に書いた実行ファイルの場所で、空なら名前で探す。`guard`は、計画中と、計画への返事を待つ間の見張りの置き場。 */
export function createProviders(
  configured: (cli: CliId) => string | undefined,
  guard: PlanGuard,
): ReadonlyMap<CliId, AgentProvider> {
  const command = (cli: CliId, name: string) => (): string => configured(cli)?.trim() || name;
  const all = [
    claudeProvider({ command: command('claude', 'claude') }),
    codexProvider({ command: command('codex', 'codex'), folder: guard.folder }),
    antigravityProvider({ command: command('antigravity', 'agy'), guard }),
  ];
  return new Map(all.map((provider) => [provider.id, provider]));
}
