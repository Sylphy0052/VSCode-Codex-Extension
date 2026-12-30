/** CLIへ渡す文。`/`コマンドと、届いたかを確かめる印の扱いを決める。 */

/** `/`コマンドか。`/home/me/a.ts`のようなパスは含めない。 */
export function isCommand(text: string): boolean {
  return /^\/[\w:.-]+(?:\s|$)/.test(text.trimStart());
}
/** コマンドの名前と引数。コマンドでなければundefined。 */
export function commandOf(text: string): { name: string; args: string } | undefined {
  const found = /^\/([\w:.-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return found === null ? undefined : { name: found[1] ?? '', args: found[2] ?? '' };
}

/** 会話を要約して縮めたことを、経過に出すときの名前。 */
export const COMPACTED = '会話を要約して縮めた';

/** CLIの記録から、この発言を探すための印。 */
export function requestMarker(id: string): string {
  return `［発言の番号 ${id}］`;
}
/** 記録から探す印。コマンドには付けられないので無く、届いたかは利用者に確かめる。 */
export function markerFor(text: string, id: string): string | undefined {
  return isCommand(text) ? undefined : requestMarker(id);
}
/** 印を付けて渡す文。コマンドに付けると、3つのCLIとも引数の一部として読む。 */
export function withMarker(text: string, id: string): string {
  const marker = markerFor(text, id);
  return marker === undefined ? text : `${text}\n\n${marker}`;
}

export const COMMAND_LATER =
  '`/`で始まるコマンドは、応答の途中へは伝えられない。待ち行列に入れると、応答の後に動く';
