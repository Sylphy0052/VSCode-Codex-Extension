import { describe, expect, it } from 'vitest';
import { buildClaudeStreamArgs } from '../../src/claude/argvBuilder';
import { withoutAuthEnv } from '../../src/claude/authEnv';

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
