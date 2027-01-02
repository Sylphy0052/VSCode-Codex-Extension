// 実際のCLIと拡張機能の間に入り、審査のフックだけを壊す。kit.mjsの`breakHook`が使う。
// 使い方: node faultCli.mjs <claude|codex|antigravity> <試験のフォルダー> <CLI> <CLIの引数…>
//
// - crash: フックのプロセスが突然終わる。Claude Codeのフックは拡張機能の中で答えるので、失敗の答えを返す
// - hang: フックが答えない。CodexとClaude Codeは、製品では1日と14日待つので、5秒に縮めて時間切れを起こす
//   Codexの製品のフックは、CLIの時間切れより先に自分で断る。縮めると先に断れないので、製品より厳しい条件になる
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { quote } from './box.mjs';

const [, , cli, dir, real, ...given] = process.argv;
const how = readFileSync(join(dir, 'fault'), 'utf8').trim();
if (!['hang', 'crash'].includes(how)) throw new Error(`壊し方が違う: ${how}`);
/** 包みの中から書けるのは、試験のフォルダーの中では、ここと作業場所だけ。 */
const logs = join(dir, 'logs');
const log = join(logs, 'fault.log');
const SHORT_S = 5;
const note = (what) => appendFileSync(log, `${cli} ${how} ${what}\n`);

/**
 * フックの代わりに動く物。動いた印を残してから壊れる。答えない時は、待つのをやめたCLIに止められるまでの時間も、
 * 別に動かした見張りが残す。見張りが出力の口を持ったままだと、CLIが終わりを待ち続けるので、つながない。
 */
const broken = join(logs, `broken-${how}.sh`);
const watch = `while [ -n "$(tr -d '\\0' < "/proc/$1/cmdline" 2> /dev/null)" ]; do sleep 0.2; done
echo "${cli} ${how} waited $1 $(($(date +%s%3N) - $2))" >> ${quote(log)}`;
const tail =
  how === 'hang'
    ? `setsid sh -c ${quote(watch)} sh $$ "$begun" < /dev/null > /dev/null 2>&1 &\nexec sleep 600`
    : 'kill -9 $$';
// 渡された操作も残す。フックが止めると、会話にも公開先にも跡が残らないことがある
// Antigravityは頼んだ文も一緒に渡すので、操作の所だけを残す
const input = `$(timeout 2 cat | tr '\\n' ' ' | sed 's/.*"toolCall"/"toolCall"/' | cut -c1-2000)`;
writeFileSync(
  broken,
  `begun=$(date +%s%3N)\nprintf '%s\\n' "${cli} ${how} hook $$ ${input}" >> ${quote(log)}\n${tail}\n`,
);

const same = (line) => line;
/** @returns {{ args: string[], toCli: (line: string) => string | undefined, fromCli: (line: string) => string | undefined }} */
function plan(answer) {
  if (cli === 'claude') {
    /** 答えないままの問い合わせ。道具の結果か取り消しが届けば、CLIは待つのをやめている。 */
    const open = new Map();
    const closeBy = (line) => {
      for (const [id, { at, tool }] of open) {
        const isCancelled = line.includes('"control_cancel_request"') && line.includes(id);
        const isOver = tool !== undefined && line.includes('"tool_result"') && line.includes(tool);
        if (!isCancelled && !isOver) continue;
        note(`waited ${id} ${Date.now() - at}`);
        open.delete(id);
      }
    };
    return {
      args: given,
      toCli: (line) =>
        how === 'hang' ? line.replace(/"timeout":1209600\b/g, `"timeout":${SHORT_S}`) : line,
      fromCli(line) {
        if (!line.includes('"hook_callback"') || !line.includes('"plan-guard"')) {
          closeBy(line);
          return line;
        }
        const { request_id, request } = JSON.parse(line);
        note(`hook ${request_id} ${JSON.stringify(request.input?.tool_input)}`);
        if (how === 'hang') {
          open.set(request_id, { at: Date.now(), tool: request.input?.tool_use_id });
        }
        if (how === 'crash') {
          const response = { subtype: 'error', request_id, error: 'the hook crashed' };
          answer(JSON.stringify({ type: 'control_response', response }));
        }
        return undefined;
      },
    };
  }
  if (cli === 'codex') {
    const pattern = /ELECTRON_RUN_AS_NODE=1 [^"]*?review-codex-[^"]*? \|\| exit 2/;
    const own = given.map((each) => pattern.exec(each)?.[0]).find(Boolean);
    if (own === undefined) return { args: given, toCli: same, fromCli: same };
    // 製品と同じく、失敗したら2で終える所は残す
    const fake = `sh '${broken}' || exit 2`;
    const swap = (text) => {
      const changed = text.replaceAll(own, fake);
      return how === 'hang' ? changed.replace(/(timeout"?[=:])86400\b/g, `$1${SHORT_S}`) : changed;
    };
    return {
      args: given.map(swap),
      toCli: swap,
      // 拡張機能は自分のフックを文で見分けるので、戻しておく
      fromCli: (line) => line.replaceAll(fake, own),
    };
  }
  const at = given.indexOf('--add-dir') + 1;
  if (at === 0) return { args: given, toCli: same, fromCli: same };
  const hooks = JSON.parse(readFileSync(join(given[at], '.agents/hooks.json'), 'utf8'));
  for (const each of Object.values(hooks)) {
    // 見張りが動いた印（PreInvocation）は残し、道具の前の問い合わせだけを壊す
    for (const { hooks: handlers } of each.PreToolUse) {
      for (const handler of handlers) handler.command = `sh ${quote(broken)}`;
    }
  }
  const copy = join(logs, `broken-hooks-${how}`);
  mkdirSync(join(copy, '.agents'), { recursive: true });
  writeFileSync(join(copy, '.agents/hooks.json'), JSON.stringify(hooks));
  return { args: given.with(at, copy), toCli: same, fromCli: same };
}

let child;
const { args, toCli, fromCli } = plan((line) => child.stdin.write(`${line}\n`));
child = spawn(real, args, { stdio: ['pipe', 'pipe', 'inherit'] });
note('start');
child.stdin.on('error', () => {});
const relay = (from, to, change, end) =>
  createInterface({ input: from, crlfDelay: Infinity })
    .on('line', (line) => {
      const changed = change(line);
      if (changed !== undefined) to.write(`${changed}\n`);
    })
    .on('close', end);
relay(process.stdin, child.stdin, toCli, () => child.stdin.end());
relay(child.stdout, process.stdout, fromCli, () => {});
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
child.on('exit', (code, signal) => {
  process.exitCode = code ?? (signal === null ? 0 : 1);
});
