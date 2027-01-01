import { dirname, join } from 'node:path';
import { claudeProvider } from '../core/adapters/claude';
import { antigravityProvider, type PlanGuard } from '../core/adapters/antigravity';
import { codexProvider } from '../core/adapters/codex';
import type { AgentProvider } from '../core/agent';
import type { CliId } from '../shared/model';

const NAMES: Record<CliId, string> = { claude: 'claude', codex: 'codex', antigravity: 'agy' };
export type Configured = (cli: CliId) => string | undefined;
/** 設定に書いた実行ファイルの場所か、探す名前。 */
export const commandOf = (configured: Configured, cli: CliId): string =>
  configured(cli)?.trim() || NAMES[cli];

/** 使えるCLI。`configured`は設定に書いた実行ファイルの場所で、空なら名前で探す。`guard`は、計画中と、計画への返事を待つ間の見張りの置き場。 */
export function createProviders(
  configured: Configured,
  guard: PlanGuard,
): ReadonlyMap<CliId, AgentProvider> {
  const command = (cli: CliId) => (): string => commandOf(configured, cli);
  const all = [
    claudeProvider({ command: command('claude') }),
    codexProvider({
      ...{
        command: command('codex'),
        folder: guard.folder,
        hook: join(dirname(guard.script), 'codexHook.js'),
      },
    }),
    antigravityProvider({ command: command('antigravity'), guard }),
  ];
  return new Map(all.map((provider) => [provider.id, provider]));
}
