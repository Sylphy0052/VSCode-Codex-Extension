import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  agyLocalEnv,
  copyAgyHome,
  findLocalCommandProblem,
  pinVerifiedAgy,
  prepareAgyHome,
  removeAgyHome,
  startAgyLocalRuntime,
  VERIFIED_AGYS,
  type VerifiedAgy,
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
  const PLATFORM = 'linux-x64';

  function userAgy(dir: string, body: string): string {
    const file = join(dir, 'agy-user');
    writeFileSync(file, body);
    return file;
  }

  function verifiedOf(version: string, body: string, platform = PLATFORM): VerifiedAgy {
    const sha256 = createHash('sha256').update(body).digest('hex');
    return { version, platform, size: Buffer.byteLength(body), sha256 };
  }

  it('確かめたファイルと同じなら写し、写しを起動に使う。利用者のagyが替わっても写しは変わらない', async () => {
    const dir = scratch();
    const binDir = join(dir, 'bin');
    const user = userAgy(dir, 'v1');
    const deps = { verified: [verifiedOf('1.6.1', 'v1')], platform: PLATFORM };
    const first = await pinVerifiedAgy(user, binDir, deps);
    expect(first).toEqual({ ok: true, file: join(binDir, '1.6.1', 'agy'), version: '1.6.1' });
    writeFileSync(user, 'v2');
    const second = await pinVerifiedAgy(user, binDir, deps);
    expect(second).toEqual(first);
    expect(readFileSync(join(binDir, '1.6.1', 'agy'), 'utf8')).toBe('v1');
  });

  it.each<[string, string]>([
    ['大きさが同じで中身が違う', 'v9'],
    ['大きさも違う', 'v1-rebuilt'],
  ])(
    '写しがまだ無く、利用者のagyが確かめたファイルと違えば（%s）写さずに断る',
    async (_label, body) => {
      const dir = scratch();
      const binDir = join(dir, 'bin');
      const result = await pinVerifiedAgy(userAgy(dir, body), binDir, {
        verified: [verifiedOf('1.6.1', 'v1')],
        platform: PLATFORM,
      });
      expect(result.ok).toBe(false);
      expect(!result.ok && result.message).toContain('一致しません');
      expect(existsSync(binDir)).toBe(false);
    },
  );

  it('写しの途中で残った置き場は、古いものだけ消し、別のウィンドウが使う新しいものは残す', async () => {
    const dir = scratch();
    const binDir = join(dir, 'bin');
    mkdirSync(binDir);
    const stale = join(binDir, '1.6.1.tmp-old');
    const fresh = join(binDir, '1.6.1.tmp-new');
    mkdirSync(stale);
    mkdirSync(fresh);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(stale, twoHoursAgo, twoHoursAgo);
    const result = await pinVerifiedAgy(userAgy(dir, 'v1'), binDir, {
      verified: [verifiedOf('1.6.1', 'v1')],
      platform: PLATFORM,
    });
    expect(result.ok).toBe(true);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it('別の環境向けに確かめたファイルは、中身が同じでも使わない', async () => {
    const dir = scratch();
    const result = await pinVerifiedAgy(userAgy(dir, 'v1'), join(dir, 'bin'), {
      verified: [verifiedOf('1.6.1', 'v1', 'darwin-arm64')],
      platform: PLATFORM,
    });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.message).toContain(`この環境（${PLATFORM}）`);
  });

  describe('古い写しの片付け', () => {
    const VERSIONS = ['1.6.1', '1.6.2', '1.6.3', '1.6.4'];
    const verified = VERSIONS.map((version) => verifiedOf(version, `body-${version}`));

    /** 指定した版の写しを置く。中身は確かめたファイルと同じにする。 */
    function withCopies(versions: readonly string[]): { dir: string; binDir: string } {
      const dir = scratch();
      const binDir = join(dir, 'bin');
      for (const version of versions) {
        const copy = join(binDir, version);
        mkdirSync(copy, { recursive: true });
        writeFileSync(join(copy, 'agy'), `body-${version}`);
        const sha256 = createHash('sha256').update(`body-${version}`).digest('hex');
        writeFileSync(join(copy, 'record.json'), JSON.stringify({ version, sha256 }));
      }
      return { dir, binDir };
    }

    const idle = { verified, platform: PLATFORM, runningFiles: () => Promise.resolve([]) };

    it('3版の写しがあるときに最新の版を使うと、最も古い写しだけを消す', async () => {
      const { dir, binDir } = withCopies(['1.6.2', '1.6.3', '1.6.4']);
      await pinVerifiedAgy(userAgy(dir, 'body-1.6.4'), binDir, idle);
      expect(readdirSync(binDir).sort()).toEqual(['1.6.3', '1.6.4']);
    });

    it('新しい版へ切り替えると、直前の1版を残して、それより古い写しを消す', async () => {
      const { dir, binDir } = withCopies(['1.6.1', '1.6.2', '1.6.3']);
      const result = await pinVerifiedAgy(userAgy(dir, 'body-1.6.4'), binDir, idle);
      expect(result).toEqual({ ok: true, file: join(binDir, '1.6.4', 'agy'), version: '1.6.4' });
      expect(readdirSync(binDir).sort()).toEqual(['1.6.3', '1.6.4']);
    });

    it('間の版の写しが無ければ、残っている中で最も新しい古い版を残す', async () => {
      const { dir, binDir } = withCopies(['1.6.1', '1.6.4']);
      await pinVerifiedAgy(userAgy(dir, 'unknown'), binDir, idle);
      expect(readdirSync(binDir).sort()).toEqual(['1.6.1', '1.6.4']);
    });

    it('使う版より新しい写しと、一覧に無いフォルダーは残す', async () => {
      const { dir, binDir } = withCopies(['1.6.0', '1.6.1', '1.6.2', '1.6.3', '1.6.4']);
      const result = await pinVerifiedAgy(userAgy(dir, 'body-1.6.3'), binDir, idle);
      expect(result.ok && result.version).toBe('1.6.3');
      expect(readdirSync(binDir).sort()).toEqual(['1.6.0', '1.6.2', '1.6.3', '1.6.4']);
    });

    it.each<[string, (copy: string) => void]>([
      ['記録が無い', (copy) => rmSync(join(copy, 'record.json'))],
      ['agyが無い', (copy) => rmSync(join(copy, 'agy'))],
      ['agyの中身が違う', (copy) => writeFileSync(join(copy, 'agy'), 'body-broken')],
    ])('直前の版の写しが壊れていれば（%s）、その前の使える写しを残す', async (_label, spoil) => {
      const { dir, binDir } = withCopies(['1.6.2', '1.6.3', '1.6.4']);
      spoil(join(binDir, '1.6.3'));
      await pinVerifiedAgy(userAgy(dir, 'unknown'), binDir, idle);
      expect(readdirSync(binDir).sort()).toEqual(['1.6.2', '1.6.4']);
    });

    it('古い写しを読めずに照合できなければ、どれも消さずに警告を残す', async () => {
      const { dir, binDir } = withCopies(VERSIONS);
      const unreadable = join(binDir, '1.6.3', 'agy');
      rmSync(unreadable);
      mkdirSync(unreadable);
      const result = await pinVerifiedAgy(userAgy(dir, 'unknown'), binDir, idle);
      expect(result.ok && result.version).toBe('1.6.4');
      expect(result.ok && result.warning).toContain('消しませんでした');
      expect(readdirSync(binDir).sort()).toEqual(VERSIONS);
    });

    it('消す途中で終わって残った古い版の残骸を、次の起動で消す', async () => {
      const { dir, binDir } = withCopies(['1.6.4']);
      const trash = join(binDir, '1.6.1.tmp-abcd');
      mkdirSync(trash);
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      utimesSync(trash, twoHoursAgo, twoHoursAgo);
      await pinVerifiedAgy(userAgy(dir, 'unknown'), binDir, idle);
      expect(readdirSync(binDir)).toEqual(['1.6.4']);
    });

    it('保存領域がリンクの先にあっても、動いているプロセスがある写しは残す', async () => {
      const { dir, binDir } = withCopies(VERSIONS);
      const linked = join(dir, 'linked-bin');
      symlinkSync(binDir, linked);
      const running = join(realpathSync(binDir), '1.6.1', 'agy');
      await pinVerifiedAgy(userAgy(dir, 'unknown'), linked, {
        ...idle,
        runningFiles: () => Promise.resolve([running]),
      });
      expect(readdirSync(binDir).sort()).toEqual(['1.6.1', '1.6.3', '1.6.4']);
    });

    it('動いているプロセスがある写しは残し、ほかの古い写しは消す', async () => {
      const { dir, binDir } = withCopies(['1.6.1', '1.6.2', '1.6.3', '1.6.4']);
      const running = join(realpathSync(binDir), '1.6.1', 'agy');
      await pinVerifiedAgy(userAgy(dir, 'unknown'), binDir, {
        ...idle,
        runningFiles: () => Promise.resolve([running]),
      });
      expect(readdirSync(binDir).sort()).toEqual(['1.6.1', '1.6.3', '1.6.4']);
    });

    it('使用中か調べられなければ、どれも消さない', async () => {
      const { dir, binDir } = withCopies(VERSIONS);
      const result = await pinVerifiedAgy(userAgy(dir, 'unknown'), binDir, {
        ...idle,
        runningFiles: () => Promise.resolve(undefined),
      });
      expect(result.ok).toBe(true);
      expect(readdirSync(binDir).sort()).toEqual(VERSIONS);
    });

    it.runIf(process.platform === 'linux')(
      '実際に動いているプロセスを見つけ、終わった後の起動で消す',
      async () => {
        const { dir, binDir } = withCopies(VERSIONS);
        const copy = join(binDir, '1.6.1', 'agy');
        // 名前を変えて写しても動くシェルを使い、標準入力を待たせて動かし続ける。
        // coreutilsがRust版の環境では、`sleep`の写しは実行名が違うと終了する。
        copyFileSync('/bin/sh', copy);
        chmodSync(copy, 0o700);
        const child = spawn(copy);
        const exited = once(child, 'exit');
        const deps = { verified, platform: PLATFORM };
        const user = userAgy(dir, 'unknown');
        try {
          await once(child, 'spawn');
          await pinVerifiedAgy(user, binDir, deps);
          expect(readdirSync(binDir).sort()).toEqual(['1.6.1', '1.6.3', '1.6.4']);
          expect(child.exitCode).toBeNull();
          expect(child.signalCode).toBeNull();
        } finally {
          child.kill('SIGKILL');
          await exited;
        }
        await pinVerifiedAgy(user, binDir, deps);
        expect(readdirSync(binDir).sort()).toEqual(['1.6.3', '1.6.4']);
      },
    );
  });

  it('写しが確かめたファイルと合わなければ、記録が書き換えられていても断る', async () => {
    const dir = scratch();
    const binDir = join(dir, 'bin');
    const user = userAgy(dir, 'v1');
    const deps = { verified: [verifiedOf('1.6.1', 'v1')], platform: PLATFORM };
    await pinVerifiedAgy(user, binDir, deps);
    const copy = join(binDir, '1.6.1', 'agy');
    writeFileSync(copy, 'tampered');
    const forged = createHash('sha256').update('tampered').digest('hex');
    writeFileSync(
      join(binDir, '1.6.1', 'record.json'),
      JSON.stringify({ version: '1.6.1', sha256: forged }),
    );
    const result = await pinVerifiedAgy(user, binDir, deps);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.message).toContain('一致しません');
  });

  it('確かめたファイルの一覧は、照合に要る値の形がそろっている', () => {
    for (const item of VERIFIED_AGYS) {
      expect(item.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(item.size).toBeGreaterThan(0);
      expect(item.platform).toMatch(/^[a-z0-9]+-[a-z0-9]+$/);
    }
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

  it('再開で渡した隔離HOMEが無ければ、見つからないと伝える', async () => {
    const homesDir = join(scratch(), 'homes');
    await expect(prepareAgyHome(homesDir, join(homesDir, 'h-gone'))).rejects.toThrow(
      '見つかりません',
    );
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

  const BODY = 'binary';
  const VERIFIED: VerifiedAgy = {
    version: '1.6.1',
    platform: 'linux-x64',
    size: Buffer.byteLength(BODY),
    sha256: createHash('sha256').update(BODY).digest('hex'),
  };

  function input(verified: readonly VerifiedAgy[]) {
    const dir = scratch();
    const userAgy = join(dir, 'agy');
    writeFileSync(userAgy, BODY);
    const paths = { binDir: join(dir, 'bin'), homesDir: join(dir, 'homes') };
    const pin = { verified, platform: 'linux-x64' };
    const onFailure = vi.fn<(message: string, canResume: boolean) => void>();
    return { launch, userAgy, paths, repositories: [dir] as const, onFailure, baseEnv: {}, pin };
  }

  it('写したagyを、隔離HOMEと推論先だけへの接続で起動する組み替えを返す', async () => {
    const given = input([VERIFIED]);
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

  function connectThrough(proxy: string, target: string): void {
    const outgoing = request(proxy, { method: 'CONNECT', path: target });
    outgoing.on('error', () => undefined);
    outgoing.on('connect', (_response, socket) => socket.destroy());
    outgoing.end();
  }

  /** 会話を起動し、agyの代わりに外のホストへつなぐ。会話へ知らせた文を返す。 */
  async function failureOfOutbound(given: ReturnType<typeof input>, masks: number) {
    const runtime = await startAgyLocalRuntime(given);
    try {
      expect(runtime.gitMasks).toHaveLength(masks);
      const { env } = runtime.wrap(given.userAgy, ['acp']);
      connectThrough(env?.HTTP_PROXY ?? '', 'git.invalid:443');
      await vi.waitFor(() => expect(given.onFailure).toHaveBeenCalled());
      expect(given.onFailure.mock.calls[0]?.[1]).toBe(false);
      return given.onFailure.mock.calls[0]?.[0] ?? '';
    } finally {
      await runtime.close();
      // 閉じたら、認証情報が入りうる設定の写しを残さない
      for (const { source } of runtime.gitMasks) expect(existsSync(source)).toBe(false);
    }
  }

  it('リモートを隠しても、推論先以外への接続では今までどおり会話を止める（Issue #2762）', async () => {
    const given = input([VERIFIED]);
    const [repository] = given.repositories;
    execFileSync('git', ['init', '-q', repository]);
    execFileSync('git', ['-C', repository, 'remote', 'add', 'origin', 'https://git.invalid/a']);
    expect(await failureOfOutbound(given, 1)).toBe(
      'Antigravityが推論先以外への接続（CONNECT git.invalid:443）を試みたため、会話を止めました',
    );
  });

  it('リモートを隠せなかったリポジトリがあれば、始めた後に止めた理由へ添える（Issue #2762）', async () => {
    const given = input([VERIFIED]);
    const [repository] = given.repositories;
    execFileSync('git', ['init', '-q', repository]);
    writeFileSync(join(repository, '.git', 'config'), '[remote "origin\n');
    const message = await failureOfOutbound(given, 0);
    expect(message).toContain('推論先以外への接続');
    expect(message).toContain(`${repository}のGitのリモートを隠せませんでした`);
  });

  it('確かめたファイルと違うagyでは起動せず、作った隔離HOMEも残さない', async () => {
    const given = input([{ ...VERIFIED, sha256: '0'.repeat(64) }]);
    await expect(startAgyLocalRuntime(given)).rejects.toThrow('一致しません');
    expect(readdirSync(given.paths.homesDir)).toEqual([]);
  });

  it('再開で渡した隔離HOMEは、起動できなくても消さない', async () => {
    const given = input([]);
    const home = await prepareAgyHome(given.paths.homesDir);
    await expect(startAgyLocalRuntime({ ...given, homeDir: home })).rejects.toThrow();
    expect(existsSync(home)).toBe(true);
  });
});
