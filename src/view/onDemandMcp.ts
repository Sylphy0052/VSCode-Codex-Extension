import { blockedClaudeMcpNames } from '../claude/onDemandMcp';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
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

const RELAY_FILE = 'relay.mjs';
let relayDirectory: string | undefined;

function bundledRelayDirectory(): string {
  return path.resolve(__dirname, '../resources/on-demand-mcp');
}

/**
 * 中継のファイルを保存領域へ複製し、以後の会話からは複製を起動する（Issue #2772）。
 * 拡張機能を更新すると、Reload前のウィンドウが使う旧版のフォルダーが消えることがある。
 * 消える前に済ませるため、拡張機能の起動時に呼ぶ。複製できなければ例外を投げ、
 * インストール先のファイルを使い続ける。
 */
export function prepareOnDemandMcpRelay(storage: string, source = bundledRelayDirectory()): string {
  const files = readdirSync(source)
    .sort()
    .map((name) => ({ name, content: readFileSync(path.join(source, name)) }));
  const digest = createHash('sha256');
  for (const { name, content } of files)
    digest.update(`${name}\0${content.length}\0`).update(content);
  // 内容ごとにフォルダーを分け、版が違うウィンドウの複製を上書きしない。
  const target = path.join(storage, `on-demand-mcp-${digest.digest('hex').slice(0, 16)}`);
  if (!existsSync(target)) {
    mkdirSync(storage, { recursive: true });
    const staging = mkdtempSync(path.join(storage, 'on-demand-mcp-staging-'));
    try {
      for (const { name, content } of files) {
        writeFileSync(path.join(staging, name), content, { mode: 0o600 });
      }
      renameSync(staging, target);
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      // 別のウィンドウが先に作った場合は、下の照合で中身を確かめて使う。
      if (!existsSync(target)) throw error;
    }
  }
  for (const { name, content } of files) {
    if (!readFileSync(path.join(target, name)).equals(content)) {
      throw new Error(`複製した中継のファイルが元と一致しません: ${name}`);
    }
  }
  relayDirectory = target;
  return target;
}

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
            path.join(relayDirectory ?? bundledRelayDirectory(), RELAY_FILE),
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
