// test/live/run.ts をまとめて実行する。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';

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
