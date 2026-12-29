import { readdirSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';

// 作業履歴（`work-history`）のディレクトリを読み、系列ごとに着手したIssue・引き継ぎの回数・Issueの間で
// 止まった回数をJSONで出す（Issue #2935）。会話の題名や本文は出さない。
const dir = process.argv[2];
if (dir === undefined || process.argv.length > 3) {
  console.error('Usage: node scripts/summarize-lineage-issues.mjs <work-historyのディレクトリ>');
  process.exit(1);
}

// ESMの構文を持つ共有TypeScriptだけ、Nodeの再判定が不要なよう形式を明示する。
const statsUrl = import.meta.resolve('../src/view/lineageIssueStats.ts');
const loader = registerHooks({
  load(url, context, nextLoad) {
    return nextLoad(url, url === statsUrl ? { ...context, format: 'module-typescript' } : context);
  },
});
const { summarizeLineageIssues } = await import(statsUrl);
loader.deregister();

let unreadable = 0;
const records = readdirSync(dir)
  .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/u.test(name))
  .sort()
  .flatMap((name) => readFileSync(join(dir, name), 'utf8').split('\n'))
  .filter((line) => line.trim() !== '')
  .flatMap((line) => {
    try {
      const record = JSON.parse(line);
      return record?.kind === 'session' && typeof record.at === 'number' ? [record] : [];
    } catch {
      unreadable += 1;
      return [];
    }
  });
if (unreadable > 0) {
  console.error(`読めない行を${unreadable}件飛ばしました`);
}

const lineages = summarizeLineageIssues(records);
console.log(
  JSON.stringify(
    {
      lineages: lineages.length,
      multiIssueLineages: lineages.filter(({ issues }) => issues.length > 1).length,
      laterStarts: lineages.reduce((sum, { issues }) => sum + issues.length - 1, 0),
      stopsBetweenIssues: lineages.reduce((sum, s) => sum + s.stopsBetweenIssues, 0),
      details: lineages,
    },
    null,
    2,
  ),
);
