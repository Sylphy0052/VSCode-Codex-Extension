/**
 * 開発サーバーの起動に使うコマンドの決定（Issue #2430）。
 *
 * 起動できるのは作業フォルダー直下の`package.json`の`scripts`だけ。画面からはスクリプト名と
 * ポートだけを受け取り、実行内容はここで読み直す。
 */

import { readFile, stat } from 'node:fs/promises';
import * as path from 'node:path';

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

export interface DevScript {
  readonly name: string;
  /** `package.json`に書かれた中身。 */
  readonly command: string;
  /** 前後に実行されうる`pre`・`post`のスクリプト（`名前: 中身`）。 */
  readonly hooks: readonly string[];
}

export interface DevScripts {
  readonly manager: PackageManager;
  readonly scripts: readonly DevScript[];
}

export interface DevCommand {
  readonly executable: PackageManager;
  readonly args: readonly string[];
  readonly port: number;
}

const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;

const MANAGERS: readonly PackageManager[] = ['npm', 'pnpm', 'yarn', 'bun'];

const LOCK_FILES: readonly (readonly [string, PackageManager])[] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
];

/** 先頭に並べるスクリプト名。開発サーバーによく使われる名前を選びやすくする。 */
const PREFERRED = ['dev', 'start', 'serve', 'preview'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function detectManager(cwd: string, declared: unknown): Promise<PackageManager> {
  if (typeof declared === 'string') {
    const found = MANAGERS.find((m) => declared.startsWith(`${m}@`));
    if (found) return found;
  }
  for (const [file, manager] of LOCK_FILES) {
    const exists = await stat(path.join(cwd, file)).then(
      (s) => s.isFile(),
      () => false,
    );
    if (exists) return manager;
  }
  return 'npm';
}

function rank(name: string): number {
  const index = PREFERRED.indexOf(name);
  return index === -1 ? PREFERRED.length : index;
}

/** 作業フォルダー直下の`package.json`から、起動できるスクリプトを読む。 */
export async function readDevScripts(cwd: string): Promise<DevScripts> {
  const file = path.join(cwd, 'package.json');
  let text: string;
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_PACKAGE_JSON_BYTES) throw new Error('unsupported');
    text = await readFile(file, 'utf8');
  } catch {
    throw new Error('作業フォルダーの直下にあるpackage.jsonを読めません。');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('package.jsonをJSONとして読めません。');
  }
  const root = isRecord(parsed) ? parsed : {};
  const all = new Map(
    Object.entries(isRecord(root.scripts) ? root.scripts : {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
  const scripts = [...all]
    // `-`で始まる名前は、パッケージマネージャーのオプションとして読まれるため外す
    .filter(([name]) => name !== '' && !name.startsWith('-'))
    .map(([name, command]) => ({
      name,
      command,
      hooks: [`pre${name}`, `post${name}`].flatMap((hook) => {
        const body = all.get(hook);
        return body === undefined ? [] : [`${hook}: ${body}`];
      }),
    }))
    .sort((a, b) => rank(a.name) - rank(b.name));
  return { manager: await detectManager(cwd, root.packageManager), scripts };
}

/**
 * 公式資料に`PORT`環境変数の記載が無く、`--port`を受けるツール。
 * Next.jsとAngularは`PORT`を読むので含めない。
 */
const NEEDS_PORT_FLAG =
  /^(?:cross-env\s+)?(?:\w+=\S*\s+)*(?:npx\s+)?(?:vite(?:\s+(?:dev|serve|preview))?|astro\s+(?:dev|preview)|webpack\s+serve)(?:\s+-|\s*$)/u;

/** スクリプトが自分でポートを決めている。 */
const SETS_PORT = /(?:^|\s)(?:--port|-p)(?:[\s=]|$)|\bPORT=/u;

function needsPortFlag(command: string): boolean {
  if (SETS_PORT.test(command)) return false;
  // 追加の引数は、つないだ最後のコマンドに付く
  const last =
    command
      .split(/&&|\|\||;/u)
      .at(-1)
      ?.trim() ?? '';
  return !/[|&<>]/u.test(last) && NEEDS_PORT_FLAG.test(last);
}

export function buildDevCommand(
  manager: PackageManager,
  script: DevScript,
  port: number,
): DevCommand {
  const flag = needsPortFlag(script.command) ? ['--port', String(port)] : [];
  // `--`が要るのはnpmだけ。pnpmに付けると`--`がそのままスクリプトへ渡る
  const separator = manager === 'npm' && flag.length > 0 ? ['--'] : [];
  return { executable: manager, args: ['run', script.name, ...separator, ...flag], port };
}

/** 確認と一覧に出す、実際に実行する形。 */
export function describeDevCommand(command: DevCommand): string {
  return [`PORT=${String(command.port)}`, command.executable, ...command.args].join(' ');
}
