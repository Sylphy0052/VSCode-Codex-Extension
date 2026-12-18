import { execFile } from 'node:child_process';
import { isSessionId } from '../codex/argvBuilder';
import { codexSpawnEnv } from '../codex/spawnEnv';

export type SessionAction = 'archive' | 'unarchive' | 'delete';

export interface CommandResult {
  code: number;
  stderr: string;
}

export interface CommandRunner {
  run(
    executable: string,
    args: string[],
    stdin?: string,
    environment?: NodeJS.ProcessEnv,
  ): Promise<CommandResult>;
}

/**
 * 破壊操作の引数を組み立てる。
 *
 * `delete` は対話端末が無いと拒否されるため `--force` が必須（実機検証済み）。
 * 拡張機能はTTYを持たないので、ユーザーへの確認は呼び出し側のダイアログで行う。
 */
export function buildActionArgs(action: SessionAction, sessionId: string): string[] {
  if (!isSessionId(sessionId)) {
    throw new Error(`不正なsession id: ${sessionId}`);
  }
  return action === 'delete' ? ['delete', '--force', sessionId] : [action, sessionId];
}

export const nodeCommandRunner: CommandRunner = {
  run(
    executable: string,
    args: string[],
    _stdin?: string,
    environment?: NodeJS.ProcessEnv,
  ): Promise<CommandResult> {
    return new Promise((resolve) => {
      // envを渡さないと、プロファイルの会話を既定のホームで操作してしまう（Issue #2427）
      const options =
        environment === undefined ? { timeout: 30_000 } : { timeout: 30_000, env: environment };
      execFile(executable, args, options, (error, _stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stderr });
          return;
        }
        const code = typeof error.code === 'number' ? error.code : 1;
        resolve({ code, stderr: stderr === '' ? error.message : stderr });
      });
    });
  },
};

export class SessionActions {
  constructor(
    private readonly runner: CommandRunner,
    private readonly codexPath: () => string,
    /** 子プロセスの環境。実行のたびに評価し、`undefined`なら継承する（Issue #2427）。 */
    private readonly spawnEnv: () => NodeJS.ProcessEnv | undefined = () => undefined,
    /**
     * 会話の持ち主のプロファイルのホーム。プロファイルの会話を既定のホームで操作しないための
     * 口で、`undefined`なら既定（Issue #2427）。
     */
    private readonly profileHomeOf: (sessionId: string) => Promise<string | undefined> = () =>
      Promise.resolve(undefined),
  ) {}

  async run(action: SessionAction, sessionId: string): Promise<CommandResult> {
    const args = buildActionArgs(action, sessionId);
    let profileHome: string | undefined;
    try {
      profileHome = await this.profileHomeOf(sessionId);
    } catch (e) {
      // 持ち主が分からない会話を既定のホームで操作しない。呼び出し側はCLIの失敗と同じに扱う
      return { code: 1, stderr: e instanceof Error ? e.message : String(e) };
    }
    return this.runner.run(
      this.codexPath(),
      args,
      undefined,
      profileHome === undefined ? this.spawnEnv() : codexSpawnEnv({ profileHome }),
    );
  }
}
