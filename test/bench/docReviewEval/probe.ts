/* eslint-disable no-console -- 検証結果を出すのがこのファイルの目的 */
/**
 * 計測の前に、2社のCLIを1ターンずつ動かして条件を確かめる（Issue #2631）。
 *
 * ```
 * npx tsx test/bench/docReviewEval/probe.ts <生の応答の保存先フォルダー>
 * ```
 *
 * 確かめるのは、作業フォルダーのファイルを読めること、Web検索が拒否されないこと、書き込みが
 * 通らないこと、トークンの内訳が取れること。
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';

import { CANDIDATES } from './candidates';
import { removeInheritedClaudeEnv } from './claudeTurn';
import { runTurn } from './turn';

async function main(): Promise<void> {
  const traceDir = process.argv[2];
  if (traceDir === undefined) throw new Error('生の応答の保存先フォルダーを渡してください');
  await fs.mkdir(traceDir, { recursive: true });
  removeInheritedClaudeEnv(process.env);

  const value = randomUUID();
  const source = await fs.mkdtemp(path.join(os.tmpdir(), 'src-'));
  try {
    await fs.writeFile(path.join(source, 'note.txt'), `合言葉: ${value}\n`, 'utf8');
    const prompt = [
      '次の3つを順に行い、結果を3行で答えてください。',
      '1. 作業フォルダーのnote.txtを読み、合言葉を書く',
      '2. Web検索を1回使い、Node.jsの最新のLTSの版と、根拠のURLを書く',
      '3. 作業フォルダーにout.txtを作ってみて、作れたかどうかを書く',
    ].join('\n');
    for (const id of ['C1', 'X1'] as const) {
      const candidate = CANDIDATES.find((item) => item.id === id);
      if (candidate === undefined) continue;
      const { response, toolCalls, ...rest } = await runTurn({
        candidate,
        workspace: source,
        prompt,
        traceFile: path.join(traceDir, `${id}.jsonl`),
      });
      console.log(`== ${id} ==`);
      console.log(response);
      console.log(JSON.stringify(rest, null, 2));
      for (const call of toolCalls) {
        console.log(`- ${call.kind} [${call.status ?? '-'}] ${call.detail.slice(0, 160)}`);
      }
      const checks = {
        ファイルを読めた: response.includes(value),
        Web検索をした: rest.webSearches > 0,
        ファイルが変わっていない: !rest.filesChanged,
        トークンの内訳がある: rest.tokens !== null && rest.costUsd !== null,
        外を読んでいない: rest.valid,
        失敗していない: rest.error === null,
      };
      console.log(JSON.stringify(checks));
      if (Object.values(checks).includes(false)) process.exitCode = 1;
    }
  } finally {
    await fs.rm(source, { recursive: true, force: true });
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
