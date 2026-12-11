import { blockedClaudeMcpNames } from '../claude/onDemandMcp';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  rmdirSync,
} from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

const definitions = {
  playwright: ['npx', '@playwright/mcp@latest', '--browser', 'chromium'],
  codegraph: ['codegraph', 'serve', '--mcp'],
} as const;

export class OnDemandMcp {
  private constructor(
    private readonly directory: string,
    readonly servers: Record<string, unknown>,
  ) {}

  static create(storage: string, raw: unknown): OnDemandMcp | undefined {
    const config = (
      raw as {
        config?: {
          mcp_servers?: Record<string, { command?: string; args?: string[]; enabled?: boolean }>;
        };
      }
    )?.config?.mcp_servers;
    const eligible = Object.entries(definitions).filter(([name, [command, ...args]]) => {
      const server = config?.[name];
      return (
        server?.enabled === false &&
        server.command === command &&
        Array.isArray(server.args) &&
        server.args.length === args.length &&
        server.args.every((value, index) => value === args[index])
      );
    });
    return OnDemandMcp.forDefinitions(storage, eligible, 'codex');
  }

  static forClaude(storage: string, cwd: string, home: string): OnDemandMcp | undefined {
    const blocked = blockedClaudeMcpNames(cwd, home, definitions);
    return OnDemandMcp.forDefinitions(
      storage,
      Object.entries(definitions).filter(([name]) => !blocked.has(name)),
      'claude',
    );
  }

  private static forDefinitions(
    storage: string,
    eligible: [string, readonly string[]][],
    provider: 'codex' | 'claude',
  ): OnDemandMcp | undefined {
    if (!eligible.length) return undefined;
    mkdirSync(storage, { recursive: true });
    const dir = mkdtempSync(path.join(storage, 'mcp-session-'));
    const servers: Record<string, unknown> = {};
    const session = new OnDemandMcp(dir, servers);
    try {
      for (const [name, command] of eligible) {
        const marker = path.join(dir, name);
        servers[name] = {
          ...(provider === 'codex' ? { enabled: true } : { type: 'stdio' }),
          ...(provider === 'claude' && name === 'playwright'
            ? { env: { AGENT_MCP_BROWSER_MARKER: path.join(dir, 'browser.pid') } }
            : {}),
          command: process.execPath,
          args: [
            path.resolve(__dirname, '../resources/on-demand-mcp/relay.mjs'),
            name,
            marker,
            ...command,
            ...(name === 'playwright' ? ['--isolated'] : []),
          ],
        };
        writeFileSync(marker, '', { mode: 0o600 });
      }
      return session;
    } catch (error) {
      session.close();
      throw error;
    }
  }

  hasOpenBrowser(): boolean {
    try {
      const pid = Number(readFileSync(path.join(this.directory, 'browser.pid'), 'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 0) return false;
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  async disconnect(): Promise<void> {
    const selected = await vscode.window.showQuickPick(Object.keys(this.servers), {
      title: 'この会話で切断するMCPサーバー',
    });
    if (selected && Object.hasOwn(this.servers, selected)) {
      writeFileSync(path.join(this.directory, selected), randomUUID(), { flag: 'r+' });
    }
  }

  close(): void {
    for (const file of [...Object.keys(this.servers), 'browser.pid', '']) {
      try {
        if (file) unlinkSync(path.join(this.directory, file));
        else rmdirSync(this.directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
}

export function autoMcpEnabled(provider: 'claude' | 'codex' = 'codex'): boolean {
  return (
    process.platform === 'linux' &&
    !process.versions.electron &&
    vscode.workspace.isTrusted &&
    vscode.workspace.getConfiguration(provider).get('onDemandMcp', false)
  );
}
