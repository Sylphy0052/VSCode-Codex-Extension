import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeStreamSession, type ClaudeSpawnPort } from '../../src/claude/streamSession';
import { emptyClaudeConfig } from '../../src/claude/types';
import type { Logger } from '../../src/log';
import { createFakeChildProcess } from '../helpers/fakeChildProcess';

const fakeLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  show: () => undefined,
};

const KEYS = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'] as const;
const saved: Partial<Record<(typeof KEYS)[number], string | undefined>> = {};

beforeEach(() => {
  for (const k of KEYS) {
    saved[k] = process.env[k];
    process.env[k] = 'from-env';
  }
});

afterEach(() => {
  for (const k of KEYS) {
    const v = saved[k];
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
});

function launch(
  withProfile: boolean,
  target: Parameters<ClaudeStreamSession['start']>[0]['target'] = { kind: 'new' },
  resolve?: Parameters<ClaudeStreamSession['setProfileResolver']>[0],
): { env: NodeJS.ProcessEnv; args: readonly string[] } {
  let captured: { env: NodeJS.ProcessEnv; args: readonly string[] } | undefined;
  const spawnProcess: ClaudeSpawnPort = (_command, args, options) => {
    captured = { env: options.env, args };
    return createFakeChildProcess().proc;
  };
  const session = new ClaudeStreamSession(
    () => 'claude',
    fakeLogger,
    () => undefined,
    () => undefined,
    () => undefined,
    undefined,
    spawnProcess,
  );
  if (withProfile) {
    session.setProfile({
      id: 'p1',
      configDir: '/home/.claude/profiles/p1',
      settingsPath: '/home/.claude/settings.json',
    });
  }
  session.setProfileResolver(resolve);
  session.start({
    cwd: '/w',
    target,
    sessionId: '11111111-1111-1111-1111-111111111111',
    config: emptyClaudeConfig,
  });
  if (captured === undefined) {
    throw new Error('spawnが呼ばれなかった');
  }
  return captured;
}

describe('ClaudeStreamSession: プロファイルの会話（Issue #2427）', () => {
  it('設定ディレクトリをプロファイルにし、認証の環境変数を外し、--settingsを渡す', () => {
    const { env, args } = launch(true);
    expect(env['CLAUDE_CONFIG_DIR']).toBe('/home/.claude/profiles/p1');
    expect(env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(env['CLAUDE_CODE_OAUTH_TOKEN']).toBeUndefined();
    expect(args[args.indexOf('--settings') + 1]).toBe('/home/.claude/settings.json');
  });

  it('プロファイルが無い会話は従来どおり', () => {
    const { env, args } = launch(false);
    expect(env['CLAUDE_CONFIG_DIR']).toBe(process.env['CLAUDE_CONFIG_DIR']);
    expect(env['ANTHROPIC_API_KEY']).toBe('from-env');
    expect(args).not.toContain('--settings');
  });

  it('resumeは履歴の持ち主のプロファイルで起動する', () => {
    const { env, args } = launch(
      false,
      { kind: 'resume', sessionId: '22222222-2222-2222-2222-222222222222' },
      (id) =>
        id === '22222222-2222-2222-2222-222222222222'
          ? { id: 'p9', configDir: '/h/profiles/p9', settingsPath: '/h/settings.json' }
          : undefined,
    );
    expect(env['CLAUDE_CONFIG_DIR']).toBe('/h/profiles/p9');
    expect(env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(args).toContain('--settings');
  });

  it('resumeで既定のsettings.jsonを渡さないと決めたら、--settingsを付けずにプロファイルで起動する', () => {
    const { env, args } = launch(
      false,
      { kind: 'resume', sessionId: '22222222-2222-2222-2222-222222222222' },
      () => ({ id: 'p9', configDir: '/h/profiles/p9' }),
    );
    expect(env['CLAUDE_CONFIG_DIR']).toBe('/h/profiles/p9');
    expect(env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(args).not.toContain('--settings');
  });

  it('resumeの持ち主のプロファイルが削除済みなら、前の起動のプロファイルを使わない', () => {
    const { env, args } = launch(
      true,
      { kind: 'resume', sessionId: '22222222-2222-2222-2222-222222222222' },
      () => 'deleted',
    );
    expect(env['CLAUDE_CONFIG_DIR']).toBe(process.env['CLAUDE_CONFIG_DIR']);
    expect(args).not.toContain('--settings');
  });
});
