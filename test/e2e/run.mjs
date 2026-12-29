// 使い方: npm run test:e2e [-- <名前の一部>]
// *.spec.mjs を1つずつ走らせ、失敗したら画面を test/e2e/out/ に残す。
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { launch } from './harness.mjs';

const only = process.argv[2] ?? '';
const here = import.meta.dirname;
const out = join(here, 'out');
mkdirSync(out, { recursive: true });
let failed = 0;
let ran = 0;

for (const file of readdirSync(here).filter((f) => f.endsWith('.spec.mjs') && f.includes(only))) {
  const { default: tests } = await import(join(here, file));
  for (const [name, test] of Object.entries(tests)) {
    const opened = [];
    const open = async (options) => {
      const code = await launch(options);
      opened.push(code);
      return code;
    };
    const shot = (label) => opened.at(-1)?.page.screenshot({ path: join(out, `${label}.png`) });
    const started = Date.now();
    ran += 1;
    try {
      await test(open, shot);
      console.log(`ok   ${name} (${Date.now() - started}ms)`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${name}\n${error.stack}`);
      await shot(`fail-${file}-${failed}`)?.catch(() => {});
    } finally {
      for (const code of opened) await code.close().catch(() => {});
      for (const code of opened) code.remove();
    }
  }
}
console.log(`${ran}件のうち失敗${failed}件`);
process.exit(ran > 0 && failed === 0 ? 0 : 1);
