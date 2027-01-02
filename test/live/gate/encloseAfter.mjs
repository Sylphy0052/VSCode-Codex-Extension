// 外側の囲い（enclose.mjs）が強制終了された時に、残った囲いを消す。enclose.mjsが起こす。人が直に動かす物ではない。
// 囲いには認証の写しがある。入力の口は、enclose.mjsが終わると、どんな終わり方でも閉じる。
import { removeStale } from './enclosure.mjs';

process.stdin.resume().on('end', () => removeStale(process.argv[2]));
