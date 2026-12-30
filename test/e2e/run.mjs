// 使い方: npm run test:e2e [-- <名前の一部>]
// *.spec.mjs のテストを、別々のVS Codeで3つずつ並べて走らせる。画面は test/e2e/out/ に残す。
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { launch } from './harness.mjs';

const PARALLEL = 3;
/** 1件にかけてよい時間と、VS Codeを閉じるのを待つ時間。固まった1件が、全部を止めないようにする。 */
const LIMIT_MS = 120_000;
const CLOSE_MS = 15_000;
const only = process.argv[2] ?? '';
const here = import.meta.dirname;
const out = join(here, 'out');
mkdirSync(out, { recursive: true });

const queue = [];
for (const file of readdirSync(here).filter((f) => f.endsWith('.spec.mjs'))) {
  const { default: tests } = await import(join(here, file));
  for (const [name, test] of Object.entries(tests)) {
    if (`${file} ${name}`.includes(only)) queue.push({ name, test, label: `${file}-${name}` });
  }
}
const total = queue.length;
let failed = 0;

async function within(ms, what, promise) {
  let timer;
  const late = new Promise((_, fail) => {
    timer = setTimeout(() => fail(new Error(`${what}が${ms / 1_000}秒で終わらない`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function runOne({ name, test, label }) {
  const opened = [];
  const open = async (options) => {
    const code = await launch(options);
    opened.push(code);
    return code;
  };
  const shot = (title) => opened.at(-1)?.page.screenshot({ path: join(out, `${title}.png`) });
  const started = Date.now();
  try {
    await within(LIMIT_MS, 'テスト', test(open, shot));
    console.log(`ok   ${name} (${Date.now() - started}ms)`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}\n${error.stack}`);
    await within(CLOSE_MS, '撮影', shot(`fail-${label}`)).catch(() => {});
  } finally {
    for (const code of opened) {
      await within(CLOSE_MS, '終了', code.close()).catch((error) => {
        console.log(`閉じられないので止める: ${name}: ${error.message}`);
        code.app.process().kill('SIGKILL');
      });
    }
    for (const code of opened) code.remove();
  }
}
async function work() {
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) await runOne(next);
}
await Promise.all(Array.from({ length: PARALLEL }, work));
console.log(`${total}件のうち失敗${failed}件`);
process.exit(total > 0 && failed === 0 ? 0 : 1);
