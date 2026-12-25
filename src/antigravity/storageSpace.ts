import { freeBytes } from '../localInference/modelStorage';
import { agyConversationsDir } from './forkParents';

/**
 * 会話の保存先の空きが少ないことの警告（Issue #2850）。
 *
 * 会話を保存するのはagyで、保存に失敗しても拡張機能へは成功として応答を返す（agy 1.6.1で確認）。
 * 拡張機能からは失敗を直接知れないため、保存先の空きから、保存されないおそれを知らせる。
 */

/**
 * これより空きが少なければ警告する。agyの保存先はSQLiteで、本体へ書き移す前の記録（WAL）が
 * 既定で約4MBまで増え、本体にも同じだけの空きが要る。添付の画像も入るので、その数倍を取る。
 */
export const LOW_STORAGE_BYTES = 32 * 1024 * 1024;

/** `home`の会話の保存先に空きがほとんど無ければ、警告の文を返す。測れなければ何も返さない。 */
export async function lowStorageWarning(home: string): Promise<string | undefined> {
  const dir = agyConversationsDir(home);
  // 最初の会話では保存先のフォルダーがまだ無いことがある
  const free = (await freeBytes(dir)) ?? (await freeBytes(home));
  if (free === undefined || free >= LOW_STORAGE_BYTES) return undefined;
  const rest = (free / (1024 * 1024)).toFixed(1);
  return `ディスクの空きがほとんどありません（残り${rest}MB）。このやり取りは保存されず、VS Codeを起動し直すと消えるおそれがあります。空きを増やしてください。会話の保存先: ${dir}`;
}
