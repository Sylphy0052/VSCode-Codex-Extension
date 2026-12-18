import { describe, expect, it } from 'vitest';
import {
  codexLoginCommand,
  codexSpawnEnv,
  withoutProfileExcludedEnv,
} from '../../src/codex/spawnEnv';

const base = {
  PATH: '/bin',
  OPENAI_API_KEY: 'a',
  CODEX_API_KEY: 'b',
  CODEX_ACCESS_TOKEN: 'c',
  OPENAI_IDENTITY_TOKEN_FILE: '/token',
  CODEX_SQLITE_HOME: '/shared-db',
  CODEX_HOME: '/old',
};

describe('codexSpawnEnv', () => {
  it('プロファイルはCODEX_HOMEを指し、認証と状態DBの変数を外す。元は変えない', () => {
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
    expect(withoutProfileExcludedEnv({ openai_api_key: 'x', A: '1' })).toEqual({ A: '1' });
  });
});

describe('codexLoginCommand', () => {
  it('POSIXはAPIキー系を外し、ホームと実行ファイルを引用する', () => {
    const cmd = codexLoginCommand("/h/it's", '/bin/codex', 'linux');
    expect(cmd.startsWith('env -u OPENAI_API_KEY -u CODEX_API_KEY ')).toBe(true);
    expect(cmd.endsWith(" CODEX_HOME='/h/it'\\''s' '/bin/codex' login")).toBe(true);
  });

  it('PowerShellは$env:で設定し、外した変数を後で元の値へ戻す', () => {
    const cmd = codexLoginCommand('C:\\h', 'codex', 'win32');
    expect(cmd).toContain("$env:CODEX_HOME='C:\\h'");
    expect(cmd).toContain("foreach ($k in 'OPENAI_API_KEY',");
    expect(cmd.indexOf("& 'codex' login")).toBeLessThan(
      cmd.indexOf('Set-Item "Env:$k" $saved[$k]'),
    );
  });
});
