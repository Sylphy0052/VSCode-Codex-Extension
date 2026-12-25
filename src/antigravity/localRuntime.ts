import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { AcpCommand, AcpWrap } from './acp';
import { maskGitRemotes, type GitMask, type GitRemoteMasks } from './gitRemoteMask';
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

/** 外部への接続が0件だとstraceで確かめたagyのファイル。 */
export interface VerifiedAgy {
  version: string;
  /** `process.platform`と`process.arch`を`-`でつないだもの（例: `linux-x64`）。 */
  platform: string;
  /** ファイルの大きさ（バイト）。sha256を計算する前の絞り込みに使う。 */
  size: number;
  sha256: string;
}

/**
 * ローカルの会話で、外部への接続が0件だと確かめたagy。版番号はagyの自己申告なので信じず、
 * ファイルのsha256で照合する。足すときは`docs/antigravity-local-check.md`の手順でstraceを取り、
 * 確かめたファイルの値をPRで足す。古い順に並べ、写しが複数あれば後ろのものを使う。
 */
export const VERIFIED_AGYS: readonly VerifiedAgy[] = [
  {
    version: '1.6.1',
    platform: 'linux-x64',
    size: 369_959_912,
    sha256: '93a2c733b736b700109b4efe9455e553fd97727d69f3dd3974cda0229b899a57',
  },
  {
    version: '1.6.2',
    platform: 'linux-x64',
    size: 374_969_320,
    sha256: 'd44ab3fb5911bb0d5cf11ec64b53c6bb5f53d2958b01431c99ab3c3750052fab',
  },
  {
    version: '1.6.3',
    platform: 'linux-x64',
    size: 375_415_784,
    sha256: 'a62a01d46bbcd45ddc9a22cb67c187fcf1691158fb0a8eeb4b445146943c7feb',
  },
  {
    version: '1.6.4',
    platform: 'linux-x64',
    size: 377_484_264,
    sha256: '043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9',
  },
];

export function currentPlatform(): string {
  return `${process.platform}-${process.arch}`;
}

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
/** 隔離HOMEの中の、リモートを除いたGitの設定の写しの置き場所。 */
const GIT_MASK_DIR = 'git-mask';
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
  | {
      ok: true;
      file: string;
      version: string;
      /** 動くが知らせること（新しい版を写せなかった、古い写しを消せなかった）。 */
      warning?: string;
    }
  | { ok: false; message: string };

export interface PinDeps {
  verified?: readonly VerifiedAgy[];
  platform?: string;
  /** 動いているプロセスの実行ファイル。調べられなければ`undefined`。 */
  runningFiles?: () => Promise<readonly string[] | undefined>;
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

/**
 * 利用者のagyを写す。同時に別のウィンドウが写しても、途中の写しを使わないよう名前を替えて置く。
 * 照合の後に利用者のagyが替わっても通さないよう、写しのsha256を確かめてから置く。
 */
async function copyPinned(userFile: string, dir: string, expected: VerifiedAgy): Promise<void> {
  await mkdir(dirname(dir), { recursive: true, mode: 0o700 });
  await removeStaleStaging(dir);
  const staging = await mkdtemp(`${dir}.tmp-`);
  try {
    const file = join(staging, 'agy');
    await copyFile(userFile, file);
    await chmod(file, 0o700);
    const record: PinRecord = { version: expected.version, sha256: await sha256Of(file) };
    if (record.sha256 !== expected.sha256) {
      throw new Error('写している間に利用者のagyが替わりました');
    }
    await writeFile(join(staging, 'record.json'), JSON.stringify(record));
    await rename(staging, dir).catch(async (error: unknown) => {
      // 別のウィンドウが先に置いた。置かれた方を使う
      if ((await readRecord(dir)) === undefined) {
        throw new Error(`${dir} に途中までの写しが残っています。消してから始め直してください`, {
          cause: error,
        });
      }
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** 利用者のagyが、確かめたファイルのどれと同じかを調べる。大きさが合うものだけsha256を計算する。 */
async function matchVerified(
  userFile: string,
  candidates: readonly VerifiedAgy[],
): Promise<VerifiedAgy | undefined> {
  const size = await stat(userFile).then(
    (info) => info.size,
    () => undefined,
  );
  if (size === undefined || !candidates.some((candidate) => candidate.size === size)) {
    return undefined;
  }
  const actual = await sha256Of(userFile).catch(() => undefined);
  return candidates.find((candidate) => candidate.sha256 === actual);
}

/** 動いているプロセスの実行ファイルを`/proc`から集める。`/proc`の無い環境では`undefined`。 */
async function runningExecutables(): Promise<readonly string[] | undefined> {
  const names = await readdir('/proc').catch(() => undefined);
  const pids = names?.filter((name) => /^\d+$/.test(name)) ?? [];
  if (pids.length === 0) return undefined;
  // カーネルのスレッド、終わったプロセス、ほかの利用者のプロセスは読めない。写しを動かすのは同じ利用者だけ
  const files = await Promise.all(
    pids.map((pid) => readlink(`/proc/${pid}/exe`).catch(() => undefined)),
  );
  return files.filter((file) => file !== undefined);
}

/**
 * 起動する写しより古い版の写しを、使えるもののうち最も新しい1つを残して消す（Issue #2739）。1つ残すのは、拡張機能を
 * 前の版へ戻したときに使うため。agyは動いている間に自分のファイルをもう一度起動しうるので、
 * 使用中の写しは消さず、使用中か調べられないときも消さない。消せなかった理由を返す。
 */
async function removeOldCopies(
  binDir: string,
  used: VerifiedAgy,
  candidates: readonly VerifiedAgy[],
  runningFiles: () => Promise<readonly string[] | undefined>,
): Promise<string | undefined> {
  const olderCopies: { dir: string; version: string; sha256: string }[] = [];
  const older = candidates
    .slice(0, candidates.indexOf(used))
    .filter((candidate) => candidate.version !== used.version)
    .reverse();
  for (const { version, sha256 } of older) {
    const dir = join(binDir, version);
    await removeStaleStaging(dir);
    if (existsSync(dir)) olderCopies.push({ dir, version, sha256 });
  }
  // 1つだけなら残す1つに当たるので、大きなファイルを照合せずに残す
  if (olderCopies.length < 2) return undefined;
  const running = await runningFiles();
  if (running === undefined) return undefined;
  // 壊れた写しを残して使える写しを消さないよう、残す1つは中身を照合して選ぶ
  let kept: string | undefined;
  for (const { dir, version, sha256 } of olderCopies) {
    if ((await readRecord(dir))?.version !== version) continue;
    try {
      if ((await sha256Of(join(dir, 'agy'))) !== sha256) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      // 一時的に読めないだけの使える写しを消さないよう、この回は何も消さない
      return `古い版のAntigravity CLIの写しを確かめられず、消しませんでした（${dir}: ${reasonOf(error)}）`;
    }
    kept = dir;
    break;
  }
  const removable = olderCopies.map(({ dir }) => dir).filter((dir) => dir !== kept);
  const failures: string[] = [];
  for (const dir of removable) {
    try {
      const prefix = `${await realpath(dir)}${sep}`;
      if (running.some((file) => file.startsWith(prefix))) continue;
      // 途中で落ちても壊れた写しに見えないよう、名前を替えてから消す。残れば`removeStaleStaging`が消す
      const trash = `${dir}.tmp-${randomBytes(4).toString('hex')}`;
      await rename(dir, trash);
      await rm(trash, { recursive: true, force: true });
    } catch (error) {
      // 別のウィンドウが先に消した
      if (!existsSync(dir) && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      failures.push(`${dir}: ${reasonOf(error)}`);
    }
  }
  return failures.length === 0
    ? undefined
    : `古い版のAntigravity CLIの写しを消せませんでした（${failures.join('、')}）`;
}

/**
 * ローカルの会話で起動する、確かめたagyの写しを決める。利用者のagyのsha256が確かめたファイルと
 * 同じなら写し、写しのsha256を毎回、一覧の値と照合する。合わなければ断る。利用者のagyは起動しない。
 */
export async function pinVerifiedAgy(
  userFile: string,
  binDir: string,
  deps: PinDeps = {},
): Promise<PinResult> {
  const platform = deps.platform ?? currentPlatform();
  const candidates = (deps.verified ?? VERIFIED_AGYS).filter(
    (candidate) => candidate.platform === platform,
  );
  const matched = await matchVerified(userFile, candidates);
  // 写せなくても、先に写した確かめた版があればそれで動く（容量不足など）。無ければこの理由で断る
  let copyFailure: string | undefined;
  if (matched !== undefined) {
    const dir = join(binDir, matched.version);
    if ((await readRecord(dir)) === undefined) {
      try {
        await copyPinned(userFile, dir, matched);
      } catch (error) {
        copyFailure = `確かめた版のAntigravity CLIを写せませんでした（${reasonOf(error)}）`;
      }
    }
  }
  const order = [...candidates].reverse();
  const preferred =
    matched === undefined ? order : [matched, ...order.filter((item) => item !== matched)];
  for (const candidate of preferred) {
    const dir = join(binDir, candidate.version);
    const record = await readRecord(dir);
    if (record === undefined || record.version !== candidate.version) continue;
    const file = join(dir, 'agy');
    const actual = await sha256Of(file).catch(() => undefined);
    if (actual !== candidate.sha256) {
      return {
        ok: false,
        message: `確かめた版のAntigravity CLI（${candidate.version}）の写しが、確かめたファイルと一致しません。${dir} を消してから、確かめた版のagyで始め直してください`,
      };
    }
    const warnings = [
      copyFailure === undefined
        ? undefined
        : `${copyFailure}。先に写した${candidate.version}で動かします`,
      await removeOldCopies(binDir, candidate, candidates, deps.runningFiles ?? runningExecutables),
    ].filter((warning) => warning !== undefined);
    return {
      ok: true,
      file,
      version: candidate.version,
      ...(warnings.length === 0 ? {} : { warning: warnings.join('。') }),
    };
  }
  if (copyFailure !== undefined) return { ok: false, message: copyFailure };
  const known = candidates.map((candidate) => candidate.version).join('、');
  return {
    ok: false,
    message:
      known === ''
        ? `この環境（${platform}）には、ローカルの会話で外部への接続が無いことを確かめたAntigravity CLIがまだありません`
        : `Antigravity CLIが、ローカルの会話で外部への接続が無いことを確かめたファイル（${platform}の${known}）と一致しません。拡張機能の更新で確かめたものが増えるのを待つか、確かめた版のagyを入れてください`,
  };
}

/** 隔離HOMEを作る。利用者の`~/.gemini/`の代わりに、Gemini形式の接続を使う設定だけを置く。 */
export async function prepareAgyHome(homesDir: string, existing?: string): Promise<string> {
  await mkdir(homesDir, { recursive: true, mode: 0o700 });
  if (existing !== undefined) {
    if (!existsSync(existing)) {
      throw new Error('ローカルの会話の履歴（隔離HOME）が見つかりません');
    }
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
    return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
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
  /** 動くが知らせること（新しい版を写せなかった、古い写しを消せなかった）。 */
  readonly warning?: string;
  /** agyを動かす隔離（`rootJail.ts`）で覆う、Gitの設定の写し。空なら覆わなくてよい。 */
  readonly gitMasks: readonly GitMask[];
  close(): Promise<void>;
}

export interface AgyLocalRuntimeInput {
  launch: LocalLaunch;
  /** 利用者のagy。確かめた版なら写す。 */
  userAgy: string;
  paths: AgyLocalPaths;
  /** 作業フォルダーと、会話に追加したリポジトリ。Gitのリモートを隠す対象（Issue #2762）。 */
  repositories: readonly string[];
  /** 再開・分岐では、記録した隔離HOMEを渡す。 */
  homeDir?: string;
  /** 会話を止めるべき失敗（推論先の失敗・推論先以外への接続）。`canResume`は`geminiBridge`と同じ。 */
  onFailure: (message: string, canResume: boolean) => void;
  baseEnv?: NodeJS.ProcessEnv;
  /** 確かめたagyの一覧と環境。テストで差し替える。 */
  pin?: PinDeps;
}

/** 変換・拒否用のプロキシ・隔離HOME・確かめた版の写しをそろえ、agyの起動の組み替えを返す。 */
export async function startAgyLocalRuntime(input: AgyLocalRuntimeInput): Promise<AgyLocalRuntime> {
  const { launch } = input;
  let remotes: GitRemoteMasks | undefined;
  const proxy = await startDenyProxy((target) => {
    const message = `Antigravityが推論先以外への接続（${target}）を試みたため、会話を止めました`;
    // リモートを隠せていないなら、利用者が原因を探せるよう理由を添える
    input.onFailure([message, ...(remotes?.problems ?? [])].join('。'), false);
  });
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
    const pinned = await pinVerifiedAgy(input.userAgy, input.paths.binDir, input.pin);
    if (!pinned.ok) throw new Error(pinned.message);
    const opened = bridge;
    const masked = await maskGitRemotes(input.repositories, join(home, GIT_MASK_DIR));
    remotes = masked;
    const warnings = [pinned.warning, ...masked.problems].filter((item) => item !== undefined);
    return {
      homeDir: home,
      version: pinned.version,
      ...(warnings.length === 0 ? {} : { warning: warnings.join('。') }),
      gitMasks: masked.masks,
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
        await Promise.all([opened.close(), proxy.close(), masked.dispose()]);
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
