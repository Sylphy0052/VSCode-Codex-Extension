import { describe, expect, it } from 'vitest';
import { codexLoginCommand, codexSpawnEnv, withoutCodexAuthEnv } from '../../src/codex/spawnEnv';

const base = {
  PATH: '/bin',
  OPENAI_API_KEY: 'a',
  CODEX_API_KEY: 'b',
  CODEX_ACCESS_TOKEN: 'c',
  CODEX_HOME: '/old',
};

describe('codexSpawnEnv', () => {
  it('プロファイルはCODEX_HOMEを指し、APIキー系を外す。元は変えない', () => {
    const env = codexSpawnEnv({ profileHome: '/p/1', configuredHome: '/ignored', base });
    expect(env).toEqual({ PATH: '/bin', CODEX_HOME: '/p/1' });
    expect(base.CODEX_API_KEY).toBe('b');
  });

  it('既定で設定codexHomeが空ならundefined（継承）', () => {
    expect(codexSpawnEnv({ configuredHome: '', base })).toBeUndefined();
    expect(codexSpawnEnv({ configuredHome: '  ', base })).toBeUndefined();
    expect(codexSpawnEnv({ base })).toBeUndefined();
  });

  it('既定で設定があればCODEX_HOMEだけ足す（APIキー系は残す）', () => {
    expect(codexSpawnEnv({ configuredHome: ' /cfg ', base })).toEqual({
      ...base,
      CODEX_HOME: '/cfg',
    });
  });

  it('綴り違いの環境変数も外す', () => {
    expect(withoutCodexAuthEnv({ openai_api_key: 'x', A: '1' })).toEqual({ A: '1' });
  });
});

describe('codexLoginCommand', () => {
  it('POSIXはAPIキー系を外し、ホームと実行ファイルを引用する', () => {
    expect(codexLoginCommand("/h/it's", '/bin/codex', 'linux')).toBe(
      "env -u OPENAI_API_KEY -u CODEX_API_KEY -u CODEX_ACCESS_TOKEN CODEX_HOME='/h/it'\\''s' '/bin/codex' login",
    );
  });

  it('PowerShellは$env:で設定して後で外す', () => {
    const cmd = codexLoginCommand('C:\\h', 'codex', 'win32');
    expect(cmd).toContain("$env:CODEX_HOME='C:\\h'");
    expect(cmd).toContain('Remove-Item Env:OPENAI_API_KEY');
    expect(cmd.endsWith('Remove-Item Env:CODEX_HOME')).toBe(true);
  });
});
