import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { AcpCommand, AcpWrap } from './acp';
import { startDenyProxy } from '../localInference/denyProxy';
import { normalizeLoopbackUrl } from '../localInference/endpoint';
import { reasonOf } from '../localInference/errorText';
import { startGeminiBridge } from '../localInference/geminiBridge';
import type { LocalLaunch } from '../localInference/launch';

/**
 * Antigravityのローカルの会話の起動（Issue #2671）。
 *
 * 推論の要求を拡張機能の変換（`geminiBridge.ts`）へ向け、それ以外の外向きの接続を拒否用の
 * プロキシ（`denyProxy.ts`）で断る。agyは利用者の`~/.gemini/`を読まないよう会話ごとの
 * 隔離HOMEで動かし、確かめた版のバイナリの写しを起動する。agyは自分で自分を更新するため、
 * 利用者のagyをそのまま起動すると、確かめていない版で動きうる（判断の記録 F27）。
 */

/**
 * ローカルの会話で、外部への接続が0件だと確かめた版。上げるときは、READMEの手順でstraceを
 * 取って確かめてからPRで足す。古い順に並べ、写しが複数あれば後ろの版を使う。
 */
export const VERIFIED_AGY_VERSIONS: readonly string[] = ['1.6.1'];

/** VS Codeの環境変数のうち、agyへそのまま渡すもの。ほかは渡さない（判断の記録 F26）。 */
const PASSED_ENV: readonly string[] = [
  'PATH',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TERM',
  'USER',
  'LOGNAME',
  'SHELL',
  // Windowsで子プロセスを動かすのに要る
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
];
/** 拡張機能が値を決めて渡すもの。 */
const SET_ENV: readonly string[] = [
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'GEMINI_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'https_proxy',
  'http_proxy',
  'AGY_CLI_DISABLE_AUTO_UPDATE',
];
const ALLOWED_ENV: ReadonlySet<string> = new Set(
  [...PASSED_ENV, ...SET_ENV].map((key) => key.toUpperCase()),
);
/** 使い捨ての鍵の長さの下限（16進の文字数）。 */
const MIN_KEY_CHARS = 32;
const VERSION_TIMEOUT_MS = 30_000;
const SETTINGS_PATH = ['.gemini', 'antigravity-cli', 'settings.json'] as const;

export interface AgyLocalPaths {
  /** 確かめた版の写しを置く場所。 */
  binDir: string;
  /** 会話ごとの隔離HOMEを置く場所。 */
  homesDir: string;
}

export function agyLocalPaths(storageDir: string): AgyLocalPaths {
  const root = join(storageDir, 'antigravity-local');
  return { binDir: join(root, 'bin'), homesDir: join(root, 'homes') };
}

interface Destination {
  home: string;
  apiKey: string;
  bridgeUrl: string;
  proxyUrl: string;
}

/** 許可した環境変数だけを残し、隔離に要る値を足す。 */
export function agyLocalEnv(base: NodeJS.ProcessEnv, to: Destination): NodeJS.ProcessEnv {
  const passed = Object.fromEntries(
    Object.entries(base).filter(
      ([key, value]) =>
        value !== undefined && PASSED_ENV.some((name) => name === key.toUpperCase()),
    ),
  );
  const tmp = join(to.home, 'tmp');
  return {
    ...passed,
    HOME: to.home,
    USERPROFILE: to.home,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    GEMINI_API_KEY: to.apiKey,
    GOOGLE_GEMINI_BASE_URL: to.bridgeUrl,
    HTTPS_PROXY: to.proxyUrl,
    HTTP_PROXY: to.proxyUrl,
    https_proxy: to.proxyUrl,
    http_proxy: to.proxyUrl,
    AGY_CLI_DISABLE_AUTO_UPDATE: '1',
  };
}

/**
 * 起動の6つの条件（隔離HOME・許可した環境変数だけ・使い捨ての鍵・ループバックの推論先・
 * `--disable-telemetry`・拒否用のプロキシ）を確かめる。欠けていれば理由を返す。
 */
export function findLocalCommandProblem(
  command: AcpCommand,
  expected: Destination & { userHome: string },
): string | undefined {
  const env = command.env;
  if (env === undefined) {
    return '環境変数を絞っていません';
  }
  const problems: string[] = [];
  const home = env['HOME'];
  if (home !== expected.home || !isAbsolute(home) || resolve(home) === resolve(expected.userHome)) {
    problems.push('隔離HOME');
  }
  const extra = Object.keys(env).filter((key) => !ALLOWED_ENV.has(key.toUpperCase()));
  if (extra.length > 0) {
    problems.push(`許可していない環境変数（${extra.join('、')}）`);
  }
  const key = env['GEMINI_API_KEY'];
  if (key !== expected.apiKey || key.length < MIN_KEY_CHARS) {
    problems.push('使い捨ての鍵');
  }
  const base = env['GOOGLE_GEMINI_BASE_URL'];
  if (base !== expected.bridgeUrl || normalizeLoopbackUrl(base) === undefined) {
    problems.push('ループバックの推論先');
  }
  if (!command.args.includes('--disable-telemetry')) {
    problems.push('--disable-telemetry');
  }
  const proxies = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'].map(
    (name) => env[name],
  );
  if (
    proxies.some((value) => value !== expected.proxyUrl) ||
    normalizeLoopbackUrl(expected.proxyUrl) === undefined
  ) {
    problems.push('拒否用のプロキシ');
  }
  return problems.length === 0
    ? undefined
    : `ローカルの会話の起動の条件がそろっていません（${problems.join('、')}）`;
}

export async function sha256Of(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

interface PinRecord {
  version: string;
  sha256: string;
}

export type PinResult =
  { ok: true; file: string; version: string } | { ok: false; message: string };

export interface PinDeps {
  /** 利用者のagyの版。読めなければ`undefined`。 */
  readVersion: (file: string) => Promise<string | undefined>;
  verified?: readonly string[];
}

async function readRecord(dir: string): Promise<PinRecord | undefined> {
  try {
    const value = JSON.parse(await readFile(join(dir, 'record.json'), 'utf8')) as unknown;
    const record = value as Partial<PinRecord>;
    return typeof record.version === 'string' && typeof record.sha256 === 'string'
      ? { version: record.version, sha256: record.sha256 }
      : undefined;
  } catch {
    return undefined;
  }
}

/** 写しの途中の置き場を、別のウィンドウが使っていないとみなすまでの時間。 */
const STALE_STAGING_MS = 60 * 60 * 1000;

/** 写しの途中で拡張機能が落ちたときに残った置き場を消す。新しいものは別のウィンドウが使っている。 */
async function removeStaleStaging(dir: string, now = Date.now()): Promise<void> {
  const prefix = `${basename(dir)}.tmp-`;
  const names = await readdir(dirname(dir)).catch(() => [] as string[]);
  await Promise.allSettled(
    names
      .filter((name) => name.startsWith(prefix))
      .map(async (name) => {
        const path = join(dirname(dir), name);
        if (now - (await stat(path)).mtimeMs > STALE_STAGING_MS) {
          await rm(path, { recursive: true, force: true });
        }
      }),
  );
}

/** 利用者のagyを写す。同時に別のウィンドウが写しても、途中の写しを使わないよう名前を替えて置く。 */
async function copyPinned(userFile: string, dir: string, version: string): Promise<void> {
  await mkdir(dirname(dir), { recursive: true, mode: 0o700 });
  await removeStaleStaging(dir);
  const staging = await mkdtemp(`${dir}.tmp-`);
  try {
    const file = join(staging, 'agy');
    await copyFile(userFile, file);
    await chmod(file, 0o700);
    const record: PinRecord = { version, sha256: await sha256Of(file) };
    await writeFile(join(staging, 'record.json'), JSON.stringify(record));
    await rename(staging, dir).catch(async (error: unknown) => {
      // 別のウィンドウが先に置いた。置かれた方を使う
      if ((await readRecord(dir)) === undefined) throw error;
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/**
 * ローカルの会話で起動する、確かめた版のagyの写しを決める。利用者のagyが確かめた版なら写し、
 * 写しのsha256を毎回照合する。合わなければ断る。
 */
export async function pinVerifiedAgy(
  userFile: string,
  binDir: string,
  deps: PinDeps,
): Promise<PinResult> {
  const verified = deps.verified ?? VERIFIED_AGY_VERSIONS;
  const userVersion = await deps.readVersion(userFile);
  if (userVersion !== undefined && verified.includes(userVersion)) {
    const dir = join(binDir, userVersion);
    if ((await readRecord(dir)) === undefined) {
      try {
        await copyPinned(userFile, dir, userVersion);
      } catch (error) {
        return {
          ok: false,
          message: `確かめた版のAntigravity CLIを写せませんでした（${reasonOf(error)}）`,
        };
      }
    }
  }
  const order = [...verified].reverse();
  const preferred =
    userVersion !== undefined && verified.includes(userVersion)
      ? [userVersion, ...order.filter((version) => version !== userVersion)]
      : order;
  for (const version of preferred) {
    const dir = join(binDir, version);
    const record = await readRecord(dir);
    if (record === undefined || record.version !== version) continue;
    const file = join(dir, 'agy');
    const actual = await sha256Of(file).catch(() => undefined);
    if (actual !== record.sha256) {
      return {
        ok: false,
        message: `確かめた版のAntigravity CLI（${version}）の写しが書き換わっています。${dir} を消してから、確かめた版のagyで始め直してください`,
      };
    }
    return { ok: true, file, version };
  }
  return {
    ok: false,
    message: `Antigravity CLIの版（${userVersion ?? '不明'}）は、ローカルの会話で外部への接続が無いことを確かめた版（${verified.join('、')}）ではありません。拡張機能の更新で確かめた版が増えるのを待つか、確かめた版のagyを入れてください`,
  };
}

/** `agy --version`を、隔離した環境で読む。外へ通信しても拒否用のプロキシで断られる。 */
export function versionReader(
  env: NodeJS.ProcessEnv,
): (file: string) => Promise<string | undefined> {
  return async (file) => {
    try {
      const { stdout } = await promisify(execFile)(file, ['--version'], {
        env,
        timeout: VERSION_TIMEOUT_MS,
        windowsHide: true,
      });
      const version = stdout.trim();
      return /^\d+\.\d+\.\d+$/.test(version) ? version : undefined;
    } catch {
      return undefined;
    }
  };
}

/** 隔離HOMEを作る。利用者の`~/.gemini/`の代わりに、Gemini形式の接続を使う設定だけを置く。 */
export async function prepareAgyHome(homesDir: string, existing?: string): Promise<string> {
  await mkdir(homesDir, { recursive: true, mode: 0o700 });
  if (existing !== undefined) {
    if (!(await isInside(existing, homesDir))) {
      throw new Error('隔離HOMEが拡張機能の保存領域の外を指しています');
    }
    return writeAgyHomeSettings(existing);
  }
  const home = await mkdtemp(join(homesDir, 'h-'));
  try {
    return await writeAgyHomeSettings(home);
  } catch (error) {
    // 作ったばかりのHOMEは会話の履歴を持たないので、途中で失敗したら残さない
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function writeAgyHomeSettings(home: string): Promise<string> {
  await mkdir(join(home, 'tmp'), { recursive: true, mode: 0o700 });
  const settings = join(home, ...SETTINGS_PATH);
  await mkdir(dirname(settings), { recursive: true, mode: 0o700 });
  let current: Record<string, unknown> = {};
  try {
    const value = JSON.parse(await readFile(settings, 'utf8')) as unknown;
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      current = value as Record<string, unknown>;
    }
  } catch {
    // 無ければ作る
  }
  if (current['modelProvider'] !== 'gemini') {
    await writeFile(settings, JSON.stringify({ ...current, modelProvider: 'gemini' }));
  }
  return home;
}

/** symlinkをたどった実体で、`target`が`parent`の中にあるかを見る。無いパスは中に無いとみなす。 */
async function isInside(target: string, parent: string): Promise<boolean> {
  try {
    const path = relative(await realpath(parent), await realpath(target));
    return path !== '' && !path.startsWith('..') && !isAbsolute(path);
  } catch {
    return false;
  }
}

/** 会話を消したときに隔離HOMEを消す。保存領域の外は消さない。 */
export async function removeAgyHome(homesDir: string, home: string): Promise<void> {
  if (!(await isInside(home, homesDir))) return;
  await rm(home, { recursive: true, force: true });
}

/** 分岐した会話に、元の会話の履歴を持つ別の隔離HOMEを用意する。 */
export async function copyAgyHome(homesDir: string, from: string): Promise<string> {
  if (!(await isInside(from, homesDir))) {
    throw new Error('分岐元の隔離HOMEが拡張機能の保存領域の外を指しています');
  }
  const home = await mkdtemp(join(homesDir, 'h-'));
  try {
    await cp(from, home, { recursive: true });
  } catch (error) {
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return home;
}

export interface AgyLocalRuntime {
  readonly wrap: AcpWrap;
  readonly homeDir: string;
  readonly version: string;
  close(): Promise<void>;
}

export interface AgyLocalRuntimeInput {
  launch: LocalLaunch;
  /** 利用者のagy。確かめた版なら写す。 */
  userAgy: string;
  paths: AgyLocalPaths;
  /** 再開・分岐では、記録した隔離HOMEを渡す。 */
  homeDir?: string;
  /** 会話を止めるべき失敗（推論先の失敗・推論先以外への接続）。 */
  onFailure: (message: string) => void;
  baseEnv?: NodeJS.ProcessEnv;
  readVersion?: (file: string) => Promise<string | undefined>;
}

/** 変換・拒否用のプロキシ・隔離HOME・確かめた版の写しをそろえ、agyの起動の組み替えを返す。 */
export async function startAgyLocalRuntime(input: AgyLocalRuntimeInput): Promise<AgyLocalRuntime> {
  const { launch } = input;
  const proxy = await startDenyProxy((target) =>
    input.onFailure(`Antigravityが推論先以外への接続（${target}）を試みたため、会話を止めました`),
  );
  const apiKey = randomBytes(MIN_KEY_CHARS / 2).toString('hex');
  let bridge: Awaited<ReturnType<typeof startGeminiBridge>> | undefined;
  let created: string | undefined;
  try {
    bridge = await startGeminiBridge({
      baseUrl: launch.endpoint.baseUrl,
      target: {
        modelId: launch.modelId,
        contextTokens: launch.contextTokens,
        acceptsImages: launch.acceptsImages === true,
      },
      apiKey,
      onFailure: input.onFailure,
    });
    const home = await prepareAgyHome(input.paths.homesDir, input.homeDir);
    if (input.homeDir === undefined) created = home;
    const baseEnv = input.baseEnv ?? process.env;
    const to: Destination = { home, apiKey, bridgeUrl: bridge.url, proxyUrl: proxy.url };
    const env = agyLocalEnv(baseEnv, to);
    const pinned = await pinVerifiedAgy(input.userAgy, input.paths.binDir, {
      readVersion: input.readVersion ?? versionReader(env),
    });
    if (!pinned.ok) throw new Error(pinned.message);
    // 版を読む`agy --version`の間は、会話の側の受け手がまだいない。その間の試みもここで止める
    if (proxy.attempted !== undefined) {
      throw new Error(
        `Antigravityが推論先以外への接続（${proxy.attempted}）を試みたため、会話を止めました`,
      );
    }
    const opened = bridge;
    return {
      homeDir: home,
      version: pinned.version,
      wrap: (_file, args) => {
        // 渡されたファイルは利用者のagy。自動更新で版が変わりうるため、写しを起動する
        const command: AcpCommand = {
          file: pinned.file,
          args: [...args, '--disable-telemetry'],
          env,
        };
        const problem = findLocalCommandProblem(command, { ...to, userHome: homedir() });
        if (problem !== undefined) throw new Error(problem);
        return command;
      },
      close: async () => {
        await Promise.all([opened.close(), proxy.close()]);
      },
    };
  } catch (error) {
    // 作ったばかりのHOMEは会話の履歴を持たないので、起動できなければ残さない。
    // 片付けの失敗で、利用者に示す元の理由を置き換えない
    await Promise.allSettled([
      bridge?.close(),
      proxy.close(),
      created === undefined ? undefined : removeAgyHome(input.paths.homesDir, created),
    ]);
    throw error;
  }
}
