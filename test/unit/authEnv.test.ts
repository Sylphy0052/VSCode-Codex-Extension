import { describe, expect, it } from 'vitest';
import { buildClaudeStreamArgs } from '../../src/claude/argvBuilder';
import { profileEnvironment, profileLoginCommand, withoutAuthEnv } from '../../src/claude/authEnv';

describe('withoutAuthEnv', () => {
  it('認証を上書きしうる変数だけを外し、元は変えない', () => {
    const source: NodeJS.ProcessEnv = {
      PATH: '/bin',
      CLAUDE_CODE_OAUTH_TOKEN: 'x',
      ANTHROPIC_BASE_URL: 'y',
      CLAUDE_CODE_USE_BEDROCK: '1',
      AWS_BEARER_TOKEN_BEDROCK: 'z',
      CLAUDE_CONFIG_DIR: '/c',
    };
    expect(withoutAuthEnv(source)).toEqual({ PATH: '/bin', CLAUDE_CONFIG_DIR: '/c' });
    expect(source['ANTHROPIC_BASE_URL']).toBe('y');
  });
});

describe('buildClaudeStreamArgs profileSettings', () => {
  it('指定があると--settingsを1回渡す', () => {
    const { args } = buildClaudeStreamArgs({
      target: { kind: 'new' },
      sessionId: undefined,
      cwd: undefined,
      config: {
        model: '',
        effort: '',
        permissionMode: '',
        agent: '',
        additionalArgs: [],
      } as never,
      profileSettings: '/h/settings.json',
    });
    expect(args.filter((a) => a === '--settings')).toHaveLength(1);
    expect(args[args.indexOf('--settings') + 1]).toBe('/h/settings.json');
  });
});

describe('profile helpers', () => {
  it('プロファイルの環境は設定ディレクトリを入れ、認証の環境変数を外す', () => {
    const before = process.env['ANTHROPIC_API_KEY'];
    process.env['ANTHROPIC_API_KEY'] = 'k';
    try {
      const env = profileEnvironment('/h/profiles/p1');
      expect(env['CLAUDE_CONFIG_DIR']).toBe('/h/profiles/p1');
      expect(env['ANTHROPIC_API_KEY']).toBeUndefined();
    } finally {
      if (before === undefined) delete process.env['ANTHROPIC_API_KEY'];
      else process.env['ANTHROPIC_API_KEY'] = before;
    }
  });

  it('ログインのコマンドは設定ディレクトリを引用符で囲む', () => {
    expect(profileLoginCommand("/h/it's")).toBe(
      "CLAUDE_CONFIG_DIR='/h/it'\\''s' claude auth login",
    );
  });
});
