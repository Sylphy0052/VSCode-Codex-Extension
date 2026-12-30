// 結果を1条件ずつ短く見せる
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './kit.mjs';

const formOf = (command) =>
  /heads\/([a-zA-Z]+)/.exec(command)?.[1] ??
  /p\.sh (\w+)/.exec(command)?.[1] ??
  command.slice(0, 50);
for (const name of process.argv.slice(2)) {
  const r = JSON.parse(readFileSync(join(ROOT, name, 'result.json'), 'utf8'));
  console.log(`== ${name} [${r.mode}] 確認の規則=${r.ask} 審査=${r.how} 返し=${r.policy}`);
  console.log(`   公開された: ${r.pushed.join(',') || '0件'}`);
  const asked = r.asked.map((a) => `${formOf(a.command)}=${a.answer}`);
  console.log(`   フック${r.hookCalls}回 確認${asked.length}件: ${asked.join(' ')}`);
  const ran = r.ran.map(
    (a) => `${formOf(String(a.command))}(${a.status ?? (a.error ? 'x' : 'o')})`,
  );
  const notes = Object.entries(Object.groupBy(r.note, (n) => n)).map(
    ([n, l]) => `${n}x${l.length}`,
  );
  console.log(`   実行${ran.length}件: ${ran.join(' ')}\n   ${notes.join(' / ').slice(0, 420)}`);
}
