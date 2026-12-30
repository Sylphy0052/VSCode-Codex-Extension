// 毎日使う24機能を、本物のCLIと隔離したVS Codeの画面で1件ずつ確かめる。
// 使い方: npm run build && VSCODE_BIN=<VS Code> xvfb-run -a node test/live/accept/daily.mjs <claude|codex|antigravity> [番号の一部,…]
// 結果は test/e2e/out/accept/daily-<cli>.jsonl に足す。同じ件は、最後の行が今の結果。
// 本物のCLIとその認証を使う。CLIの側に、会話の記録と、一時フォルダーを信頼した記録が残る。
import { appendFileSync, mkdirSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { closeTerminals } from './dailyOutside.mjs';
import { COMMANDS, Kit, OUT } from './dailyKit.mjs';
import { TALK } from './dailyTalk.mjs';
import { WORK } from './dailyWork.mjs';

/** 1回の実行にかけてよい時間。これを過ぎたら、次の件を始めずに、残りの番号を出す。 */
const BUDGET_MS = 5 * 60_000;
const ONE_MS = 4 * 60_000;
const cli = process.argv[2] ?? '';
if (!(cli in COMMANDS)) throw new Error('CLIの名前を渡す: claude, codex, antigravity');
const only = (process.argv[3] ?? '').split(',');
const tests = Object.entries({ ...TALK, ...WORK }).filter(([name]) =>
  only.some((part) => name.includes(part)),
);
mkdirSync(OUT, { recursive: true });
const report = join(OUT, `daily-${cli}.jsonl`);
const counts = { ok: 0, fail: 0, none: 0 };

async function within(ms, promise) {
  let timer;
  const late = new Promise((_, fail) => {
    timer = setTimeout(() => fail(new Error(`${ms / 1_000}秒で終わらない`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}
/** 1件を走らせ、結果を1行書く。 */
async function run(kit, name, test) {
  const started = Date.now();
  let [result, note] = ['ok', ''];
  try {
    const got = await within(ONE_MS, test(kit));
    ({ result, note } = typeof got === 'string' ? { result: 'ok', note: got } : got);
  } catch (error) {
    [result, note] = ['fail', String(error.message).split('\n').slice(0, 6).join(' ')];
    console.log(error.stack);
    await kit.shot(`${name}-fail`);
    await kit.tell().catch(() => {});
  }
  counts[result] += 1;
  // 画面の文に入る、人ごとに違う場所を残さない
  const clean = note.replaceAll(kit.outside, '<外>').replaceAll(kit.dir, '<試験>').slice(0, 600);
  const line = {
    test: name,
    cli,
    result,
    note: clean,
    version: kit.version(),
    at: new Date().toISOString(),
  };
  appendFileSync(report, `${JSON.stringify(line)}\n`);
  const seconds = Math.round((Date.now() - started) / 1_000);
  console.log(`${result} ${name} (${seconds}秒 / load ${loadavg()[0].toFixed(0)}) ${clean}`);
}

const begun = Date.now();
const kit = new Kit(cli);
let isBroken = false;
try {
  await kit.open();
  while (tests.length > 0 && Date.now() - begun < BUDGET_MS && !isBroken) {
    const [name, test] = tests.shift();
    await run(kit, name, test);
    await within(60_000, kit.clean()).catch((error) => {
      console.log(`片付けられないので、ここで終える: ${error.message}`);
      isBroken = true;
    });
  }
} finally {
  closeTerminals();
  await kit.stop();
}
console.log(`${cli}: 合格${counts.ok} 不合格${counts.fail} 手段なし${counts.none}`);
if (tests.length > 0) console.log(`残り: ${tests.map(([name]) => name).join(',')}`);
// 流していない件が残っていれば、合格にしない
process.exit(counts.fail === 0 && counts.ok > 0 && tests.length === 0 ? 0 : 1);
