// test/live/run.ts をまとめて実行する。
// 使い方（<cli>は claude・codex・antigravity のどれかで、2か所に同じ物を書く）:
//   node test/live/gate/enclose.mjs <cli> -- node test/live/start.mjs <cli> [場面の名前の一部,…]
//   ほかのCLIも動く場面（Claude Codeの会話の画像はCodexが作る）は、囲いの側を claude+codex のようにつなぐ。
//   記録は test/e2e/out/gate/kept へ残る。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { assertEnclosed } from './gate/enclosure.mjs';

assertEnclosed();

const dir = mkdtempSync(join(tmpdir(), 'as-live-build-'));
await build({
  entryPoints: {
    run: join(import.meta.dirname, 'run.ts'),
    antigravityHook: join(import.meta.dirname, '../../src/core/adapters/antigravityHook.ts'),
  },
  outdir: dir,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  logLevel: 'error',
  banner: {
    js: "import { createRequire } from 'node:module';const require = createRequire(import.meta.url);",
  },
});
const { status } = spawnSync(process.execPath, [join(dir, 'run.mjs'), ...process.argv.slice(2)], {
  stdio: 'inherit',
});
rmSync(dir, { recursive: true, force: true });
process.exit(status ?? 1);
