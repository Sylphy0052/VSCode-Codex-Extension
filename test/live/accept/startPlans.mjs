// test/live/accept/plans.ts をまとめて実行する。
// 使い方: node test/live/accept/startPlans.mjs <claude|codex|antigravity> [番号の一部。カンマで区切って並べられる]
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';

const dir = mkdtempSync(join(tmpdir(), 'as-accept-build-'));
await build({
  entryPoints: {
    plans: join(import.meta.dirname, 'plans.ts'),
    antigravityHook: join(import.meta.dirname, '../../../src/core/adapters/antigravityHook.ts'),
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
const out = join(import.meta.dirname, '../../e2e/out/accept');
const { status } = spawnSync(
  process.execPath,
  [join(dir, 'plans.mjs'), out, ...process.argv.slice(2)],
  { stdio: 'inherit' },
);
rmSync(dir, { recursive: true, force: true });
process.exit(status ?? 1);
