// 外側の囲い（enclose.mjs）が強制終了された時に、残った囲いを消す。enclose.mjsが起こす。人が直に動かす物ではない。
// 囲いには認証の写しがある。入力の口は、enclose.mjsが終わると、どんな終わり方でも閉じる。
import { setTimeout as sleep } from 'node:timers/promises';
import { lifeOf, removeStale } from './enclosure.mjs';

const [cache, owner] = process.argv.slice(2);
const pid = Number(owner.split(' ')[0]);
process.stdin.resume().on('end', async () => {
  // 口が閉じた時は、まだ片付けの途中で、生きて見えることがある
  for (let i = 0; i < 100 && lifeOf(pid) === owner; i += 1) await sleep(100);
  removeStale(cache);
});
