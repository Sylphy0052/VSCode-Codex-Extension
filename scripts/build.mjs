// 拡張機能の本体と、画面ごとのスクリプトを dist/ へまとめる。
import { rmSync } from 'node:fs';
import { build, context } from 'esbuild';

const watch = process.argv.includes('--watch');
const common = { bundle: true, sourcemap: watch, minify: !watch, logLevel: 'info' };

const targets = [
  {
    ...common,
    // 見張りは、CLIが別のプロセスとして起動する
    entryPoints: {
      extension: 'src/extension.ts',
      antigravityHook: 'src/core/adapters/antigravityHook.ts',
      codexHook: 'src/core/adapters/codexHook.ts',
    },
    outdir: 'dist',
    external: ['vscode'],
    format: 'cjs',
    platform: 'node',
    target: 'node20',
  },
  {
    ...common,
    entryPoints: {
      chat: 'src/webview/chat/main.tsx',
      plan: 'src/webview/plan/main.tsx',
      plans: 'src/webview/plans/main.tsx',
      clis: 'src/webview/clis/main.tsx',
      now: 'src/webview/now/main.tsx',
      timeline: 'src/webview/timeline/main.tsx',
      viewer: 'src/webview/viewer/main.tsx',
      sidebar: 'src/webview/sidebar/main.tsx',
    },
    outdir: 'dist/webview',
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    jsxImportSource: 'preact',
  },
];

rmSync('dist', { recursive: true, force: true });
for (const target of targets) {
  if (watch) await (await context(target)).watch();
  else await build(target);
}
