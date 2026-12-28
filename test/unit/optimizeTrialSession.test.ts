import { execFileSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildClaudeTrialArgs,
  buildCodexTrialArgs,
  parseClaudeTrialOutput,
  resolveGitCommonDir,
  runTrialProcess,
  runTrialStage,
  trialEnvironment,
} from '../../src/orchestrator/optimizeTrialSession';
import { configureCodexModelSource } from '../../src/codex/modelFamily';
import type { ModelInfo } from '../../src/codex/modelCatalog';

function settingsOf(args: string[]): Record<string, unknown> {
  const i = args.indexOf('--settings');
  return JSON.parse(args[i + 1] ?? '{}') as Record<string, unknown>;
}

describe('buildClaudeTrialArgs', () => {
  const base = { model: 'sonnet', sandbox: { weakerNested: false } };

  it('仮説の段は書き込み系のツールを持たせない', () => {
    const args = buildClaudeTrialArgs({ ...base, stage: 'hypothesis' });
    const tools = args[args.indexOf('--tools') + 1];
    expect(tools).toBe('Read,Glob,Grep');
    expect(args).not.toContain('--settings');
    expect(args).not.toContain('acceptEdits');
  });

  it('変更の段はsandboxを有効にし、sandbox外のコマンドとネットワークを許さない', () => {
    const args = buildClaudeTrialArgs({ ...base, stage: 'change' });
    const sandbox = settingsOf(args)['sandbox'] as Record<string, unknown>;
    expect(sandbox['enabled']).toBe(true);
    expect(sandbox['excludedCommands']).toEqual([]);
    expect(sandbox['allowUnsandboxedCommands']).toBe(false);
    expect(sandbox['failIfUnavailable']).toBe(true);
    expect(sandbox['network']).toEqual({ strictAllowlist: true, allowedDomains: [] });
  });

  it('denyWriteを渡したときだけ、sandboxの書き込み禁止に入る', () => {
    const none = settingsOf(buildClaudeTrialArgs({ ...base, stage: 'change' }));
    expect((none['sandbox'] as Record<string, unknown>)['filesystem']).toBeUndefined();
    const args = buildClaudeTrialArgs({ ...base, stage: 'change', denyWrite: ['/repo/.git'] });
    const sandbox = settingsOf(args)['sandbox'] as Record<string, unknown>;
    expect(sandbox['filesystem']).toEqual({ denyWrite: ['/repo/.git'] });
  });

  it('git・gh・glabのBashを拒否し、--disallowedToolsは最後に置く', () => {
    const args = buildClaudeTrialArgs({ ...base, stage: 'change' });
    const flag = args.indexOf('--disallowedTools');
    expect(flag).toBe(args.length - 2);
    const denied = args[flag + 1] ?? '';
    for (const tool of ['Bash(git *)', 'Bash(gh *)', 'Bash(glab *)']) {
      expect(denied).toContain(tool);
    }
  });

  it('続けるときだけ--resumeを付ける', () => {
    expect(buildClaudeTrialArgs({ ...base, stage: 'change' })).not.toContain('--resume');
    const args = buildClaudeTrialArgs({ ...base, stage: 'change', resumeSessionId: 'abc' });
    expect(args[args.indexOf('--resume') + 1]).toBe('abc');
  });

  it('利用者の設定を読ませない', () => {
    const args = buildClaudeTrialArgs({ ...base, stage: 'change' });
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
  });
});

describe('buildCodexTrialArgs', () => {
  const base = { model: 'auto', outputFile: '/tmp/out.txt' };

  it('仮説の段はread-only、変更の段はworkspace-write', () => {
    const one = buildCodexTrialArgs({ ...base, stage: 'hypothesis' });
    const two = buildCodexTrialArgs({ ...base, stage: 'change' });
    expect(one[one.indexOf('--sandbox') + 1]).toBe('read-only');
    expect(two[two.indexOf('--sandbox') + 1]).toBe('workspace-write');
  });

  it('ネットワークを無効にし、シェル以外の外部到達の能力を落とす', () => {
    const args = buildCodexTrialArgs({ ...base, stage: 'change' });
    expect(args).toContain('sandbox_workspace_write.network_access=false');
    expect(args).toContain('sandbox_workspace_write.exclude_slash_tmp=true');
    expect(args).toContain('approval_policy="never"');
    expect(args).toContain('tools.web_search=false');
    expect(args).toContain('browser_use');
    expect(args).toContain('apps');
    expect(args).not.toContain('shell_tool');
    expect(args).not.toContain('unified_exec');
    // シェルはcode mode host経由で動くので、落とすとコマンドが1つも実行されない
    expect(args).not.toContain('code_mode_host');
  });
});

describe('parseClaudeTrialOutput', () => {
  it('結果とセッションIDを取る', () => {
    expect(
      parseClaudeTrialOutput(JSON.stringify({ result: 'ok', session_id: 's1', is_error: false })),
    ).toEqual({ text: 'ok', sessionId: 's1', isError: false });
  });

  it('JSONでなければエラーとして扱う', () => {
    expect(parseClaudeTrialOutput('boom').isError).toBe(true);
  });
});

describe('runTrialProcess', () => {
  let dir: string;
  let recordDir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'optimize-session-test-'));
    recordDir = join(dir, 'records');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const base = () => ({
    executable: process.execPath,
    stdin: '',
    cwd: dir,
    timeoutMs: 10_000,
    recordDir,
    label: 'test',
  });

  it('起動中はPIDが記録に残り、終わって残りが無ければ記録を消す', async () => {
    const script = `
      const fs = require('fs');
      setTimeout(() => {
        console.log(JSON.stringify({ records: fs.readdirSync(${JSON.stringify(recordDir)}), pid: process.pid }));
      }, 300);
    `;
    const result = await runTrialProcess({ ...base(), args: ['-e', script] });
    const out = JSON.parse(result.stdout.trim()) as { records: string[]; pid: number };
    expect(out.records).toEqual([`process-${out.pid}.json`]);
    expect(result.pid).toBe(out.pid);
    expect(result.groupRemains).toBe(false);
    expect(await readdir(recordDir)).toEqual([]);
  });

  it('先頭が終わっても残った孫のプロセスをグループごと止める', async () => {
    const script = `
      const { spawn } = require('child_process');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      child.unref();
      console.log(child.pid);
    `;
    const result = await runTrialProcess({ ...base(), args: ['-e', script] });
    const grandchild = Number(result.stdout.trim());
    expect(Number.isInteger(grandchild)).toBe(true);
    expect(alive(grandchild)).toBe(false);
    expect(result.groupRemains).toBe(false);
  });

  it('時間の上限を超えたら止める', async () => {
    const result = await runTrialProcess({
      ...base(),
      timeoutMs: 300,
      args: ['-e', 'setInterval(() => {}, 1000)'],
    });
    expect(result.timedOut).toBe(true);
    expect(result.groupRemains).toBe(false);
    expect(result.pid !== undefined && alive(result.pid)).toBe(false);
  });

  it('グループが残ったままなら、そう報告して記録を消さない', async () => {
    const result = await runTrialProcess({
      ...base(),
      args: ['-e', 'console.log(1)'],
      groupPorts: {
        killGroup: () => undefined,
        isGroupAlive: () => true,
        sleep: () => Promise.resolve(),
      },
    });
    expect(result.groupRemains).toBe(true);
    expect(await readdir(recordDir)).toHaveLength(1);
  });

  it('起動できなければ、記録を作らずに失敗を返す', async () => {
    const result = await runTrialProcess({
      ...base(),
      executable: join(dir, 'no-such-command'),
      args: [],
    });
    expect(result.pid).toBeUndefined();
    expect(result.error).toBeDefined();
  });
});

describe('runTrialStage', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'optimize-stage-test-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function fakeCli(body: string): Promise<string> {
    const file = join(dir, 'fake-cli.js');
    await writeFile(file, `#!${process.execPath}\n${body}`);
    await chmod(file, 0o755);
    return file;
  }

  it('Claude: 引数を渡し、応答の本文とセッションIDを返す', async () => {
    const argvFile = join(dir, 'argv.json');
    const executable = await fakeCli(`
      require('fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
      console.log(JSON.stringify({ result: 'done', session_id: 'sess-9' }));
    `);
    const result = await runTrialStage({
      stage: 'change',
      prompt: 'p',
      cwd: dir,
      engine: {
        engine: 'claude',
        executable,
        model: 'auto',
        claudeSandbox: { weakerNested: false },
      },
      resumeSessionId: 'sess-1',
      timeoutMs: 10_000,
      recordDir: join(dir, 'records'),
      resolveGitCommonDir: async () => '/repo/.git',
    });
    expect(result).toMatchObject({ ok: true, text: 'done', sessionId: 'sess-9' });
    const argv = JSON.parse(await readFile(argvFile, 'utf8')) as string[];
    expect(argv[argv.indexOf('--resume') + 1]).toBe('sess-1');
  });

  it('Claude: 変更の段は、呼び出し側が渡さなくても共有の.gitを書き込み禁止にする', async () => {
    const argvFile = join(dir, 'argv.json');
    const executable = await fakeCli(`
      require('fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
      console.log(JSON.stringify({ result: 'done', session_id: 's' }));
    `);
    await runTrialStage({
      stage: 'change',
      prompt: 'p',
      cwd: dir,
      engine: {
        engine: 'claude',
        executable,
        model: 'auto',
        claudeSandbox: { weakerNested: false },
        claudeDenyWrite: ['/trees/best'],
      },
      timeoutMs: 10_000,
      recordDir: join(dir, 'records'),
      resolveGitCommonDir: async (cwd) => (cwd === dir ? '/repo/.git' : 'wrong'),
    });
    const argv = JSON.parse(await readFile(argvFile, 'utf8')) as string[];
    const sandbox = settingsOf(argv)['sandbox'] as Record<string, unknown>;
    expect(sandbox['filesystem']).toEqual({ denyWrite: ['/repo/.git', '/trees/best'] });
  });

  it('Claude: 共有の.gitを求められなければ起動しない', async () => {
    const executable = await fakeCli('process.exit(0);');
    await expect(
      runTrialStage({
        stage: 'change',
        prompt: 'p',
        cwd: dir,
        engine: {
          engine: 'claude',
          executable,
          model: 'auto',
          claudeSandbox: { weakerNested: false },
        },
        timeoutMs: 10_000,
        recordDir: join(dir, 'records'),
        resolveGitCommonDir: async () => {
          throw new Error('not a git repository');
        },
      }),
    ).rejects.toThrow('not a git repository');
  });

  it('Codex: 変更の段は/tmpを外し、TMPDIRを段ごとの空ディレクトリにする', async () => {
    const seenFile = join(dir, 'seen.json');
    const executable = await fakeCli(`
      const args = process.argv.slice(2);
      const fs = require('fs');
      const tmp = process['env'].TMPDIR;
      fs.writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify({ args, tmp, entries: fs.readdirSync(tmp) }));
      fs.writeFileSync(args[args.indexOf('-o') + 1], 'ok');
    `);
    const result = await runTrialStage({
      stage: 'change',
      prompt: 'p',
      cwd: dir,
      engine: { engine: 'codex', executable, model: 'auto' },
      timeoutMs: 10_000,
      recordDir: join(dir, 'records'),
    });
    expect(result.ok).toBe(true);
    const seen = JSON.parse(await readFile(seenFile, 'utf8')) as {
      args: string[];
      tmp: string;
      entries: string[];
    };
    expect(seen.args).toContain('sandbox_workspace_write.exclude_slash_tmp=true');
    expect(seen.args).toContain('approval_policy="never"');
    expect(seen.entries).toEqual([]);
    const output = seen.args[seen.args.indexOf('-o') + 1] ?? '';
    expect(seen.tmp.startsWith(join(output, '..'))).toBe(true);
    expect(seen.tmp).not.toBe(tmpdir());
    // 段が終わったら一時ディレクトリごと消す
    await expect(readdir(seen.tmp)).rejects.toThrow();
  });

  it('resolveGitCommonDir: worktreeから共有の.gitを絶対パスで返す', async () => {
    const repo = join(dir, 'repo');
    const tree = join(dir, 'tree');
    const env = {
      ...process['env'],
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@localhost',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@localhost',
    };
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env });
    await mkdir(repo);
    git(repo, 'init', '-q', '-b', 'main');
    await writeFile(join(repo, 'a.txt'), 'a');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
    git(repo, 'worktree', 'add', '-q', '--detach', tree, 'HEAD');
    expect(await realpath(await resolveGitCommonDir(tree))).toBe(
      await realpath(join(repo, '.git')),
    );
  });

  it('Codex: 系統名のモデルは一覧の最新の版で起動する（Issue #2923）', async () => {
    const argvFile = join(dir, 'argv.json');
    const executable = await fakeCli(`
      const args = process.argv.slice(2);
      require('fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(args));
      require('fs').writeFileSync(args[args.indexOf('-o') + 1], 'ok');
    `);
    configureCodexModelSource({
      list: async () => [{ slug: 'gpt-6.1-sol' }, { slug: 'gpt-6.2-sol' }] as ModelInfo[],
      warn: () => undefined,
    });
    try {
      await runTrialStage({
        stage: 'hypothesis',
        prompt: 'p',
        cwd: dir,
        engine: { engine: 'codex', executable, model: 'sol' },
        timeoutMs: 10_000,
        recordDir: join(dir, 'records'),
      });
    } finally {
      configureCodexModelSource(undefined);
    }
    const argv = JSON.parse(await readFile(argvFile, 'utf8')) as string[];
    expect(argv[argv.indexOf('-m') + 1]).toBe('gpt-6.2-sol');
  });

  it('Codex: -oのファイルから最終メッセージを読む', async () => {
    const executable = await fakeCli(`
      const args = process.argv.slice(2);
      require('fs').writeFileSync(args[args.indexOf('-o') + 1], 'codexの応答');
    `);
    const result = await runTrialStage({
      stage: 'hypothesis',
      prompt: 'p',
      cwd: dir,
      engine: { engine: 'codex', executable, model: 'auto' },
      timeoutMs: 10_000,
      recordDir: join(dir, 'records'),
    });
    expect(result).toMatchObject({ ok: true, text: 'codexの応答' });
    expect(result.sessionId).toBeUndefined();
  });

  it('exit codeが0でなければ失敗にする', async () => {
    const executable = await fakeCli('process.exit(3);');
    const result = await runTrialStage({
      stage: 'hypothesis',
      prompt: 'p',
      cwd: dir,
      engine: { engine: 'codex', executable, model: 'auto' },
      timeoutMs: 10_000,
      recordDir: join(dir, 'records'),
    });
    expect(result.ok).toBe(false);
    expect(result.failure).toContain('exit code 3');
  });

  it('Claudeはsandboxの確認結果が無ければ起動しない', async () => {
    await expect(
      runTrialStage({
        stage: 'change',
        prompt: 'p',
        cwd: dir,
        engine: { engine: 'claude', executable: 'claude', model: 'auto' },
        timeoutMs: 1000,
        recordDir: join(dir, 'records'),
      }),
    ).rejects.toThrow('sandbox');
  });
});

describe('trialEnvironment', () => {
  it('秘密らしい環境変数を外し、CLIの認証と普通の変数は残す', () => {
    const kept = trialEnvironment({
      PATH: '/bin',
      GH_TOKEN: 'x',
      GITLAB_TOKEN: 'x',
      DB_PASSWORD: 'x',
      CLAUDE_CODE_OAUTH_TOKEN: 'keep',
      ANTHROPIC_API_KEY: 'keep',
      CODEX_HOME: '/h',
    });
    expect(Object.keys(kept).sort()).toEqual([
      'ANTHROPIC_API_KEY',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'CODEX_HOME',
      'PATH',
    ]);
  });
});
