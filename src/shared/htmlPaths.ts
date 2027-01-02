/** 応答の文から、HTMLファイルの場所を取り出す。 */

/** `\\wsl.localhost\<名前>\home\…` を `/home/…` にする。同じ場所を2つに数えないため。 */
export function fromWslPath(path: string): string {
  const match = /^\\\\wsl(?:\.localhost|\$)\\[^\\]+(\\.*)$/i.exec(path);
  return match?.[1]?.replaceAll('\\', '/') ?? path;
}

const QUOTED = /[`「"]([^`「」"*\n]{1,500}\.html?)[`」"]/gi;
const BARE = /[^\s`"'<>()[\]（）「」『』、。|*]{1,500}\.html?(?![\w.-])/gi;

/** 絵文字をつなぐ字と、アラビア文字の綴りに要る字。見た目に表れるので、隠れた字に数えない。 */
const JOINER =
  /(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f])\u200d(?=\p{Extended_Pictographic})|(?<=\p{Script=Arabic})\u200c(?=\p{Script=Arabic})/gu;

/** 画面に出した場所と、開く物や写す文を違って見せられる字を含むか。改行、見えない字、字の並ぶ向きを変える字。 */
export const hasHidden = (path: string): boolean =>
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path.replace(JOINER, ''));

export function htmlPaths(text: string): string[] {
  const quoted = [...text.matchAll(QUOTED)].map((m) => m[1] ?? '');
  // 空白を含む名前を、区切りの所で割らないよう、囲まれた物を先に取り除く
  const bare = [...text.replace(QUOTED, ' ').matchAll(BARE)].map((m) =>
    // 「詳しくはreport.html」のように、助詞の直後から英数字の名前が始まるときだけ、前の文を切り離す
    m[0].replace(/^[^\x20-\x7e]*[はをにでがとも](?=[\w.~-][\x21-\x7e]*$)/, ''),
  );
  const links = [...text.matchAll(/\]\(([^)\s]{1,500}\.html?)(?:#[^)]{0,500})?\)/gi)].map(
    (m) => m[1] ?? '',
  );
  const all = [...quoted, ...links, ...bare].filter(
    (p) => !/^[a-z][a-z0-9+.-]+:\/\//i.test(p) && !hasHidden(p),
  );
  const paths = [...new Set(all.map(fromWslPath))];
  // 同じ物を短くも長くも書いてあれば、長い方だけを残す
  return paths.filter((p) => !paths.some((q) => q !== p && q.endsWith(`/${p}`)));
}
