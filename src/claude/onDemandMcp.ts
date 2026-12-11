import { readFileSync, realpathSync } from 'node:fs';
import * as path from 'node:path';
import { nodeLocatorDeps } from '../codex/cliLocator';
import { resolveClaudeGlobalConfig } from './cliLocator';

interface McpScope {
  mcpServers?: Record<
    string,
    { type?: string; command?: string; args?: string[]; env?: Record<string, string> }
  >;
  disabledMcpServers?: string[];
  disabledMcpjsonServers?: string[];
  projects?: Record<string, McpScope>;
}

function readScope(file: string): McpScope {
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('MCP設定形式が不明です');
    return value as McpScope;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

/** Keep custom transports, pending project approvals and explicit disablement under Claude's control. */
export function blockedClaudeMcpNames(
  cwd: string,
  home: string,
  definitions: Record<string, readonly string[]>,
): Set<string> {
  const global = readScope(resolveClaudeGlobalConfig(home, nodeLocatorDeps));
  const blocked = new Set<string>();
  function inspect(scope: McpScope, allowStandard: boolean): void {
    for (const name of [
      ...(scope.disabledMcpServers ?? []),
      ...(scope.disabledMcpjsonServers ?? []),
    ])
      blocked.add(name);
    for (const [name, config] of Object.entries(scope.mcpServers ?? {})) {
      const standard = definitions[name];
      if (
        !allowStandard ||
        !standard ||
        !config ||
        (config.type && config.type !== 'stdio') ||
        config.command !== standard[0] ||
        JSON.stringify(config.args) !== JSON.stringify(standard.slice(1)) ||
        Object.keys(config.env ?? {}).length ||
        Object.keys(config).some((k) => !['type', 'command', 'args', 'env'].includes(k))
      )
        blocked.add(name);
    }
  }
  inspect(global, true);
  inspect(readScope(path.join(home, 'settings.json')), false);
  inspect(readScope('/etc/claude-code/managed-mcp.json'), false);
  for (let dir = realpathSync(cwd); ; dir = path.dirname(dir)) {
    inspect(readScope(path.join(dir, '.mcp.json')), false);
    inspect(readScope(path.join(dir, '.claude/settings.json')), false);
    inspect(readScope(path.join(dir, '.claude/settings.local.json')), false);
    const project = global.projects?.[dir];
    if (project) inspect(project, true);
    if (dir === path.dirname(dir)) break;
  }
  return blocked;
}
