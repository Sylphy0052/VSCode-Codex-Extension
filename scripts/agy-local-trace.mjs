#!/usr/bin/env node
/**
 * Antigravityのローカルの会話の実機確認（docs/antigravity-local-check.md）で、
 * `strace -ff`の出力から、確かめた版のagyの写しが起動したプロセスとその子孫（スレッドを含む）
 * だけを抜き出し、接続先とテスト用HOMEの`.gemini/`を開いた回数を数える。
 *
 * usage: node scripts/agy-local-trace.mjs <straceの出力ディレクトリ> <テスト用HOME>
 *
 * 外部への接続か`.gemini/`を開いた記録があるか、数え落としがあれば、終了コード1で終わる。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const [stDir, testHome] = process.argv.slice(2);
if (stDir === undefined || testHome === undefined) {
  console.error(
    'usage: node scripts/agy-local-trace.mjs <straceの出力ディレクトリ> <テスト用HOME>',
  );
  process.exit(2);
}

/** 拡張機能が写した確かめた版のagyの置き場所（`localRuntime.ts`の`agyLocalPaths`）。 */
const PINNED = 'antigravity-local/bin/';
/**
 * Gitのリモートのあるリポジトリでは、agyはPIDの番号空間を分けた隔離（bwrap）の中で動き、戻り値は
 * 隔離の中の番号になる。`--decode-pids=pidns`を付けると、出力のファイル名と同じ番号が後ろに付く。
 */
const CLONE = /^(?:clone3?|v?fork)\(.*\)\s*=\s*(\d+)(?: \/\* (\d+) in strace's PID NS \*\/)?/;
const CONNECT =
  /sa_family=(AF_\w+), (?:sun_path="([^"]*)"|sin6?_port=htons\((\d+)\).*?(?:inet_addr\("([^"]+)"\)|inet_pton\(AF_INET6, "([^"]+)"))/;

/** `st.<pid>`のファイルを、pidごとの行の配列にする。 */
const files = new Map();
for (const name of readdirSync(stDir)) {
  const match = /^st\.(\d+)$/.exec(name);
  if (match) {
    files.set(Number(match[1]), readFileSync(join(stDir, name), 'utf8').split('\n'));
  }
}

const children = new Map();
/** 写しをexecveしたpidと、その行の位置。それより前の行は起動したプロセスの分なので数えない。 */
const roots = new Map();
for (const [pid, lines] of files) {
  lines.forEach((line, index) => {
    const clone = CLONE.exec(line);
    if (clone) {
      children.set(pid, [...(children.get(pid) ?? []), Number(clone[2] ?? clone[1])]);
    }
    if (
      line.startsWith('execve(') &&
      line.split(',')[0].includes(PINNED) &&
      line.trimEnd().endsWith('= 0') &&
      !roots.has(pid)
    ) {
      roots.set(pid, index);
    }
  });
}

const targets = new Map();
const missing = [];
const stack = [...roots];
while (stack.length > 0) {
  const [pid, start] = stack.pop();
  if (targets.has(pid)) continue;
  targets.set(pid, start);
  if (!files.has(pid)) missing.push(pid);
  for (const child of children.get(pid) ?? []) stack.push([child, 0]);
}

const connects = new Map();
const geminiOpens = [];
const execs = new Map();
const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
for (const [pid, start] of targets) {
  const lines = files.get(pid) ?? [];
  for (const line of lines.slice(start)) {
    if (line.startsWith('connect(')) {
      const match = CONNECT.exec(line);
      if (match) {
        const [, family, path, port, v4, v6] = match;
        count(connects, `${family} ${path ?? `${v4 ?? v6}:${port}`}`);
      } else {
        count(connects, `? ${line.slice(0, 80)}`);
      }
    } else if (
      (line.startsWith('openat(') || line.startsWith('open(')) &&
      line.includes(`${testHome}/.gemini`)
    ) {
      geminiOpens.push(line.trim().slice(0, 200));
    } else if (line.startsWith('execve(')) {
      count(execs, line.split('"')[1]);
    }
  }
}

const external = [...connects.keys()].filter((key) => {
  const [family, destination] = key.split(' ');
  return (
    (family === 'AF_INET' || family === 'AF_INET6') &&
    !destination.startsWith('127.') &&
    !destination.startsWith('::1:') &&
    !destination.startsWith('::ffff:127.')
  );
});

console.log('写しのagyをexecveしたpid:', [...roots.keys()].sort((a, b) => a - b).join(' '));
console.log('たどったpid:', targets.size);
console.log('execve:', Object.fromEntries(execs));
console.log('接続先:');
for (const [key, n] of [...connects].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${String(n).padStart(4)} ${key}`);
}
console.log('外部への接続:', external.length, external);
console.log('テスト用HOMEの.gemini/を開いた回数:', geminiOpens.length);
for (const line of geminiOpens.slice(0, 10)) console.log('  ', line);
if (roots.size === 0) {
  console.error('写しのagyの起動が見つかりません。straceの対象と出力先を確かめてください');
  process.exit(1);
}
// 子の記録が無ければ、その子の接続を数えていない。0件でも確かめたことにならない
if (missing.length > 0) {
  console.error(
    `記録の無い子プロセス・スレッドが${missing.length}個あります。straceに --decode-pids=pidns を付けたかを確かめてください`,
  );
  process.exit(1);
}
// 変換への接続も見えないなら、agyのスレッドを取り逃している（`clone`を数えていないなど）
if (![...connects.keys()].some((key) => / (127\.|::1:|::ffff:127\.)/.test(key))) {
  console.error(
    '変換への接続が見つかりません。straceに clone・clone3 を含めたかを確かめてください',
  );
  process.exit(1);
}
process.exit(external.length > 0 || geminiOpens.length > 0 ? 1 : 0);
