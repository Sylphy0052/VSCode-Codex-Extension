/** Codexが知らせる、画像の生成の項目（0.180.0で確かめた形）。 */
import type { PictureSource } from '../image/box';
import { redact } from '../redact';
import { record, text, type Raw } from './raw';

export const NO_PICTURE = 'Codexは終わったと知らせたが、画像が無い';

/** できた画像。中身が届いていなければ、Codexが置いたファイルを使う。 */
export function pictureOf(item: Raw): PictureSource | undefined {
  const [data, path] = [text(item['result']), text(item['savedPath'])];
  if (data !== '') return { data: Buffer.from(data, 'base64') };
  return path === '' ? undefined : { path };
}

/** 作れなかった理由。失敗の知らせが無ければundefined。 */
export function pictureFailure(item: Raw): string | undefined {
  const failure = record(item['failure']);
  const type = text(failure['type']);
  if (type === '') {
    return item['status'] === 'failed' ? 'Codexが画像を作れなかった。理由は不明' : undefined;
  }
  if (type !== 'usageLimitExceeded') return `Codexが画像を作れなかった: ${redact(type)}`;
  return noAllowance(failure['resetsAt']);
}

/** resetsAt: 1970年からの秒数。 */
export function noAllowance(resetsAt?: unknown): string {
  const head = 'Codexの利用枠が残っていない';
  if (typeof resetsAt !== 'number') return head;
  const at = new Date(resetsAt * 1_000);
  if (Number.isNaN(at.getTime())) return head;
  const shown = at.toLocaleString('ja-JP', {
    ...{ month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' },
  });
  return `${head}。${shown}に戻る`;
}
