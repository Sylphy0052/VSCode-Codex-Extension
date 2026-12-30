// 計画と通知の試験で共に使う部品。CLIの包み、入出力の控え、結果の保存。
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export const COMMANDS = {
  claude: 'claude',
  codex: 'codex',
  antigravity: 'agy',
};
const out = join(import.meta.dirname, '../../e2e/out/accept');

export function cliOf(name = '') {
  if (!(name in COMMANDS)) throw new Error('CLIの名前を渡す: claude, codex, antigravity');
  return name;
}

/** 結果を1件1行で残す。やり直した物は、前の行と置き換える。 */
export function createResults(owner, cli) {
  const version = execFileSync(COMMANDS[cli], ['--version'], {
    encoding: 'utf8',
  }).trim();
  const path = join(out, `${owner}-${cli}.jsonl`);
  const counts = { ok: 0, fail: 0, none: 0 };
  mkdirSync(out, { recursive: true });
  return {
    save(test, result, note) {
      counts[result] += 1;
      const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
      const kept = lines.filter((line) => JSON.parse(line).test !== test);
      const entry = {
        test,
        cli,
        result,
        note,
        version,
        at: new Date().toISOString(),
      };
      writeFileSync(path, `${[...kept, JSON.stringify(entry)].sort().join('\n')}\n`);
      console.log(`${result.padEnd(4)} ${test} ${note}`);
    },
    finish() {
      console.log(`${cli} ${version}: 合格 ${counts.ok} / 不合格 ${counts.fail}`);
      return counts.fail === 0 && counts.ok > 0;
    },
    shotPath: (name) => join(out, `${owner}-${cli}-${name}.png`),
  };
}

/**
 * CLIを包む。VS CodeのHOMEは専用の物を使い、ログインの情報が要るCLIだけを元のHOMEで動かす。
 * 入出力の控えを、起動したプロセスの番号を名前にして残す。
 */
export function wrapCli(cli) {
  const dir = mkdtempSync(join(tmpdir(), `as-accept-ui-${cli}-`));
  const io = join(dir, 'io');
  mkdirSync(io);
  const path = join(dir, 'cli.sh');
  writeFileSync(
    path,
    [
      '#!/bin/bash',
      `export HOME='${homedir()}' PATH="${homedir()}/.local/bin:$PATH" DISABLE_AUTOUPDATER=1`,
      `exec ${COMMANDS[cli]} "$@" < <(exec tee '${io}'/$$.in) > >(exec tee '${io}'/$$.out)`,
      '',
    ].join('\n'),
  );
  chmodSync(path, 0o755);
  const read = (name) => (existsSync(join(io, name)) ? readFileSync(join(io, name), 'utf8') : '');
  return {
    path,
    /** この語を受け取ったCLIの、プロセスの番号。 */
    pidOf: (word) =>
      readdirSync(io)
        .filter((name) => name.endsWith('.in') && read(name).includes(word))
        .map((name) => Number(name.replace('.in', '')))
        .at(-1),
    /** CLIが受け取った物と、出した物の控え。 */
    input: (pid) => read(`${pid}.in`),
    output: (pid) => read(`${pid}.out`),
    remove: () =>
      rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      }),
  };
}

/** 作業フォルダーの用意。Claude Codeは、利用者の設定で許してあると聞かないので、作業場所の設定で聞かせる。 */
export function prepareWork(folder) {
  mkdirSync(join(folder, '.claude'), { recursive: true });
  writeFileSync(join(folder, 'greeting.txt'), 'hello\n');
  // 利用者の個人の規約（変更は必ずworktreeで行う、など）に従って、頼んだ変更をせずに止まるのを防ぐ
  for (const name of ['CLAUDE.md', 'AGENTS.md']) {
    writeFileSync(
      join(folder, name),
      '試験用のフォルダー。Gitの管理外なので、worktreeを作らず、ファイルを直接編集する。\n',
    );
  }
  writeFileSync(
    join(folder, '.claude/settings.json'),
    JSON.stringify({ permissions: { ask: ['Bash(echo:*)'] } }),
  );
}

/** 会話の記録の置き場。 */
export const conversationsOf = (dir) =>
  join(dir, 'user/User/globalStorage/sylphy0052.vscode-codex-extension/v2/conversations');

/** checkが値を返すまで待つ。 */
export async function until(what, check, limit = 60_000) {
  const end = Date.now() + limit;
  for (;;) {
    const found = await check();
    if (found) return found;
    if (Date.now() > end) throw new Error(`${what}が来ない`);
    await new Promise((done) => setTimeout(done, 300));
  }
}
