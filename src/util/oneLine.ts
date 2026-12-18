/** 改行・制御文字・向きを変える文字を空白にする。外部由来の文で、確認の文面に偽の行を足させない。 */
export function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ');
}
