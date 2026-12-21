import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  agyLocalEnv,
  copyAgyHome,
  findLocalCommandProblem,
  pinVerifiedAgy,
  prepareAgyHome,
  removeAgyHome,
  startAgyLocalRuntime,
} from '../../src/antigravity/localRuntime';
import type { LocalLaunch } from '../../src/localInference/launch';

const TO = {
  home: '/store/homes/h-1',
  apiKey: 'a'.repeat(32),
  bridgeUrl: 'http://127.0.0.1:41000',
  proxyUrl: 'http://127.0.0.1:41001',
};
const EXPECTED = { ...TO, userHome: '/home/user' };

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'agy-local-'));
}

describe('agyLocalEnv', () => {
  it('許可した環境変数だけを残し、隔離に要る値を足す', () => {
    const env = agyLocalEnv(
      {
        PATH: '/usr/bin',
        LANG: 'ja_JP.UTF-8',
        GOOGLE_API_KEY: 'leak',
        GOOGLE_GENAI_USE_VERTEXAI: 'true',
        NO_PROXY: '*',
        XDG_CONFIG_HOME: '/home/user/.config',
        HTTPS_PROXY: 'http://corp:8080',
        HOME: '/home/user',
      },
      TO,
    );
    expect(env).toEqual({
      PATH: '/usr/bin',
      LANG: 'ja_JP.UTF-8',
      HOME: TO.home,
      USERPROFILE: TO.home,
      TMPDIR: join(TO.home, 'tmp'),
      TMP: join(TO.home, 'tmp'),
      TEMP: join(TO.home, 'tmp'),
      GEMINI_API_KEY: TO.apiKey,
      GOOGLE_GEMINI_BASE_URL: TO.bridgeUrl,
      HTTPS_PROXY: TO.proxyUrl,
      HTTP_PROXY: TO.proxyUrl,
      https_proxy: TO.proxyUrl,
      http_proxy: TO.proxyUrl,
      AGY_CLI_DISABLE_AUTO_UPDATE: '1',
    });
  });
});

describe('findLocalCommandProblem', () => {
  const good = () => ({
    file: '/store/bin/1.6.1/agy',
    args: ['acp', '--disable-telemetry'],
    env: agyLocalEnv({ PATH: '/usr/bin' }, TO),
  });

  it('6つの条件がそろえば問題なし', () => {
    expect(findLocalCommandProblem(good(), EXPECTED)).toBeUndefined();
  });

  it.each<[string, (command: ReturnType<typeof good>) => void, string]>([
    ['隔離HOMEでない', (c) => (c.env['HOME'] = '/home/user'), '隔離HOME'],
    ['許可していない環境変数', (c) => (c.env['NO_PROXY'] = '*'), 'NO_PROXY'],
    ['使い捨ての鍵が短い', (c) => (c.env['GEMINI_API_KEY'] = 'dummy'), '使い捨ての鍵'],
    [
      'ループバックでない推論先',
      (c) => (c.env['GOOGLE_GEMINI_BASE_URL'] = 'https://generativelanguage.googleapis.com'),
      'ループバックの推論先',
    ],
    ['テレメトリーを切っていない', (c) => (c.args = ['acp']), '--disable-telemetry'],
    ['拒否用のプロキシが無い', (c) => delete c.env['https_proxy'], '拒否用のプロキシ'],
  ])('%sときは理由を返す', (_label, spoil, name) => {
    const command = good();
    spoil(command);
    expect(findLocalCommandProblem(command, EXPECTED)).toContain(name);
  });

  it('環境変数を絞っていない起動は断る', () => {
    expect(
      findLocalCommandProblem({ file: 'agy', args: ['acp', '--disable-telemetry'] }, EXPECTED),
    ).toBeDefined();
  });
});

describe('pinVerifiedAgy', () => {
  function userAgy(dir: string, body: string): string {
    const file = join(dir, 'agy-user');
    writeFileSync(file, body);
    return file;
  }

  it('確かめた版なら写し、写しを起動に使う。利用者のagyが更新されても写しは変わらない', async () => {
    const dir = scratch();
    const binDir = join(dir, 'bin');
    const user = userAgy(dir, 'v1');
    const first = await pinVerifiedAgy(user, binDir, {
      readVersion: async () => '1.6.1',
      verified: ['1.6.1'],
    });
    expect(first).toEqual({ ok: true, file: join(binDir, '1.6.1', 'agy'), version: '1.6.1' });
    writeFileSync(user, 'v2');
    const second = await pinVerifiedAgy(user, binDir, {
      readVersion: async () => '1.7.0',
      verified: ['1.6.1'],
    });
    expect(second).toEqual(first);
    expect(readFileSync(join(binDir, '1.6.1', 'agy'), 'utf8')).toBe('v1');
  });

  it('写しがまだ無く、利用者のagyが確かめた版でなければ断る', async () => {
    const dir = scratch();
    const result = await pinVerifiedAgy(userAgy(dir, 'v2'), join(dir, 'bin'), {
      readVersion: async () => '1.7.0',
      verified: ['1.6.1'],
    });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.message).toContain('1.7.0');
  });

  it('版を読めないときも、写しが無ければ断る', async () => {
    const dir = scratch();
    const result = await pinVerifiedAgy(userAgy(dir, 'x'), join(dir, 'bin'), {
      readVersion: async () => undefined,
      verified: ['1.6.1'],
    });
    expect(result.ok).toBe(false);
  });

  it('写しのsha256が記録と合わなければ断る', async () => {
    const dir = scratch();
    const binDir = join(dir, 'bin');
    const user = userAgy(dir, 'v1');
    const deps = { readVersion: async () => '1.6.1', verified: ['1.6.1'] };
    await pinVerifiedAgy(user, binDir, deps);
    writeFileSync(join(binDir, '1.6.1', 'agy'), 'tampered');
    const result = await pinVerifiedAgy(user, binDir, deps);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.message).toContain('書き換わっています');
  });
});

describe('隔離HOME', () => {
  it('Gemini形式の接続を使う設定だけを置き、作り直しでも設定を保つ', async () => {
    const homesDir = join(scratch(), 'homes');
    const home = await prepareAgyHome(homesDir);
    const settings = join(home, '.gemini', 'antigravity-cli', 'settings.json');
    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ modelProvider: 'gemini' });
    writeFileSync(settings, JSON.stringify({ modelProvider: 'other', theme: 'dark' }));
    expect(await prepareAgyHome(homesDir, home)).toBe(home);
    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({
      modelProvider: 'gemini',
      theme: 'dark',
    });
  });

  it('保存領域の外の隔離HOMEは使わず、消さない', async () => {
    const root = scratch();
    const homesDir = join(root, 'homes');
    await expect(prepareAgyHome(homesDir, root)).rejects.toThrow('保存領域の外');
    await removeAgyHome(homesDir, root);
    expect(existsSync(root)).toBe(true);
  });

  it('分岐では元の履歴を持つ別の隔離HOMEを作り、消すと元は残る', async () => {
    const homesDir = join(scratch(), 'homes');
    const from = await prepareAgyHome(homesDir);
    writeFileSync(join(from, 'history.json'), 'h');
    const copied = await copyAgyHome(homesDir, from);
    expect(copied).not.toBe(from);
    expect(readFileSync(join(copied, 'history.json'), 'utf8')).toBe('h');
    await removeAgyHome(homesDir, copied);
    expect(readFileSync(join(from, 'history.json'), 'utf8')).toBe('h');
  });

  it('保存領域の中からsymlinkで外を指す隔離HOMEは使わず、指す先も消さない', async () => {
    const root = scratch();
    const homesDir = join(root, 'homes');
    const outside = join(root, 'outside');
    mkdirSync(homesDir);
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep'), 'k');
    const link = join(homesDir, 'h-link');
    symlinkSync(outside, link);
    await expect(prepareAgyHome(homesDir, link)).rejects.toThrow('保存領域の外');
    await expect(copyAgyHome(homesDir, link)).rejects.toThrow('保存領域の外');
    await removeAgyHome(homesDir, link);
    expect(readFileSync(join(outside, 'keep'), 'utf8')).toBe('k');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '分岐の写しに失敗したら、途中まで写したHOMEを残さない',
    async () => {
      const homesDir = join(scratch(), 'homes');
      const from = await prepareAgyHome(homesDir);
      const unreadable = join(from, 'secret');
      writeFileSync(unreadable, 's');
      chmodSync(unreadable, 0o000);
      try {
        await expect(copyAgyHome(homesDir, from)).rejects.toThrow();
        expect(readdirSync(homesDir)).toEqual([from.slice(homesDir.length + 1)]);
      } finally {
        chmodSync(unreadable, 0o600);
      }
    },
  );
});

describe('startAgyLocalRuntime（Issue #2671）', () => {
  const launch: LocalLaunch = {
    endpoint: { id: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:9' },
    modelId: 'qwen3:1.7b',
    modelDigest: 'd',
    contextTokens: 8192,
  };

  function input(readVersion: () => Promise<string | undefined>) {
    const dir = scratch();
    const userAgy = join(dir, 'agy');
    writeFileSync(userAgy, 'binary');
    const paths = { binDir: join(dir, 'bin'), homesDir: join(dir, 'homes') };
    return { launch, userAgy, paths, onFailure: () => undefined, baseEnv: {}, readVersion };
  }

  it('写したagyを、隔離HOMEと推論先だけへの接続で起動する組み替えを返す', async () => {
    const given = input(() => Promise.resolve('1.6.1'));
    const runtime = await startAgyLocalRuntime(given);
    try {
      const command = runtime.wrap(given.userAgy, ['acp']);
      expect(command.file).not.toBe(given.userAgy);
      expect(command.file.startsWith(given.paths.binDir)).toBe(true);
      expect(command.args).toEqual(['acp', '--disable-telemetry']);
      expect(command.env?.HOME).toBe(runtime.homeDir);
      expect(runtime.homeDir.startsWith(given.paths.homesDir)).toBe(true);
      expect(runtime.version).toBe('1.6.1');
    } finally {
      await runtime.close();
    }
  });

  it('確かめていない版では起動せず、作った隔離HOMEも残さない', async () => {
    const given = input(() => Promise.resolve('9.9.9'));
    await expect(startAgyLocalRuntime(given)).rejects.toThrow();
    expect(readdirSync(given.paths.homesDir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    '版を読む間にagyが推論先以外へつなごうとしたら、起動せず理由を返す',
    async () => {
      const given = input(() => Promise.resolve(undefined));
      // 版を答える前に、渡されたプロキシへCONNECTを送る偽のagy
      const connect = [
        "const u=new URL(process.env.HTTPS_PROXY);",
        "const s=require('net').connect(Number(u.port),'127.0.0.1',()=>",
        "s.write('CONNECT telemetry.example:443 HTTP/1.1\\r\\nHost: telemetry.example:443\\r\\n\\r\\n'));",
        "s.on('data',()=>{s.destroy();process.stdout.write('1.6.1');});",
      ].join('');
      writeFileSync(given.userAgy, `#!/bin/sh\n"${process.execPath}" -e "${connect}"\n`);
      chmodSync(given.userAgy, 0o700);
      const { readVersion: _unused, ...rest } = given;
      await expect(startAgyLocalRuntime(rest)).rejects.toThrow('telemetry.example:443');
      expect(readdirSync(given.paths.homesDir)).toEqual([]);
    },
  );

  it('再開で渡した隔離HOMEは、起動できなくても消さない', async () => {
    const given = input(() => Promise.resolve(undefined));
    const home = await prepareAgyHome(given.paths.homesDir);
    await expect(startAgyLocalRuntime({ ...given, homeDir: home })).rejects.toThrow();
    expect(existsSync(home)).toBe(true);
  });
});
