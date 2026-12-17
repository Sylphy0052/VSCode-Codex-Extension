import { describe, expect, it } from 'vitest';
import { buildClaudeStreamArgs } from '../../src/claude/argvBuilder';
import {
  profileEnvironment,
  profileLoginCommand,
  settingsAuthOverrides,
  UNPARSABLE_SETTINGS,
  withoutAuthEnv,
} from '../../src/claude/authEnv';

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

  it('ログインのコマンドは設定ディレクトリと実行ファイルを引用符で囲む', () => {
    expect(profileLoginCommand("/h/it's", '/opt/claude', 'linux')).toBe(
      "CLAUDE_CONFIG_DIR='/h/it'\\''s' '/opt/claude' auth login",
    );
  });

  it('WindowsではPowerShellの書き方にする', () => {
    expect(profileLoginCommand("C:\\h\\it's", 'claude', 'win32')).toBe(
      "$env:CLAUDE_CONFIG_DIR='C:\\h\\it''s'; & 'claude' auth login; Remove-Item Env:CLAUDE_CONFIG_DIR",
    );
  });
});

describe('withoutAuthEnv の接頭辞', () => {
  it('OAuthの更新トークンやファイル記述子の鍵も外す', () => {
    const env = withoutAuthEnv({
      CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'r',
      CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: '3',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
    });
    expect(env).toEqual({ CLAUDE_CODE_ENTRYPOINT: 'cli' });
  });

  it('大文字小文字の違う綴りも外す（Windowsの環境変数は区別しない）', () => {
    expect(withoutAuthEnv({ Anthropic_Api_Key: 'k', Path: 'p' })).toEqual({ Path: 'p' });
  });
});

describe('profileLoginCommand のPowerShell引用符', () => {
  it('PowerShellが単引用符として扱う‘’も重ねる', () => {
    expect(profileLoginCommand('C:\\h\\a\u2019b', 'claude', 'win32')).toContain(
      "'C:\\h\\a\u2019\u2019b'",
    );
  });
});

describe('settingsAuthOverrides', () => {
  it('apiKeyHelperとenvの資格情報だけを挙げる', () => {
    const json = JSON.stringify({
      apiKeyHelper: '/bin/key',
      env: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'm', CLAUDE_CODE_OAUTH_TOKEN: 't' },
    });
    expect(settingsAuthOverrides(json)).toEqual([
      'apiKeyHelper',
      'env.ANTHROPIC_API_KEY',
      'env.CLAUDE_CODE_OAUTH_TOKEN',
    ]);
  });

  it('接続先・認証ヘッダ・AWSの資格情報コマンドも挙げ、モデルの指定は挙げない', () => {
    const json = JSON.stringify({
      awsAuthRefresh: 'aws sso login',
      awsCredentialExport: '/bin/export',
      env: {
        ANTHROPIC_BASE_URL: 'https://example.invalid',
        anthropic_custom_headers: 'Authorization: x',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'm',
        ANTHROPIC_SMALL_FAST_MODEL: 'm',
      },
    });
    expect(settingsAuthOverrides(json)).toEqual([
      'awsAuthRefresh',
      'awsCredentialExport',
      'env.ANTHROPIC_BASE_URL',
      'env.anthropic_custom_headers',
    ]);
  });

  it('BOM付きも読み、解釈できなければ止める側に倒す', () => {
    expect(settingsAuthOverrides('\uFEFF{"apiKeyHelper":"/bin/key"}')).toEqual(['apiKeyHelper']);
    expect(settingsAuthOverrides('{')).toEqual([UNPARSABLE_SETTINGS]);
  });

  it('キー名は制御文字を除いて切り詰め、6件目からは件数だけにする', () => {
    const env: Record<string, string> = { ['ANTHROPIC_X\u001b[31m' + 'A'.repeat(100)]: 'v' };
    for (let i = 0; i < 6; i++) env[`ANTHROPIC_K${String(i)}`] = 'v';
    const found = settingsAuthOverrides(JSON.stringify({ env }));
    expect(found).toHaveLength(6);
    expect(found[0]).not.toContain('\u001b');
    expect(found[0]?.endsWith('…')).toBe(true);
    expect(found[5]).toBe('ほか2件');
  });

  it('無い・空のときは空', () => {
    expect(settingsAuthOverrides('{"env":{"ANTHROPIC_MODEL":"m"}}')).toEqual([]);
    expect(settingsAuthOverrides('  ')).toEqual([]);
    expect(settingsAuthOverrides('')).toEqual([]);
  });
});
