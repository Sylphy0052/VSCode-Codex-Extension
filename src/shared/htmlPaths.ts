/** 応答の文から、HTMLファイルの場所を取り出す。 */

/** `\\wsl.localhost\<名前>\home\…` を `/home/…` にする。同じ場所を2つに数えないため。 */
export function fromWslPath(path: string): string {
  const match = /^\\\\wsl(?:\.localhost|\$)\\[^\\]+(\\.*)$/i.exec(path);
  return match?.[1]?.replaceAll('\\', '/') ?? path;
}

const QUOTED = /[`「"]([^`「」"*\n]{1,500}\.html?)[`」"]/gi;
const BARE = /[^\s`"'<>()[\]（）「」『』、。|*]{1,500}\.html?(?![\w.-])/gi;

export function htmlPaths(text: string): string[] {
  const quoted = [...text.matchAll(QUOTED)].map((m) => m[1] ?? '');
  // 空白を含む名前を、区切りの所で割らないよう、囲まれた物を先に取り除く
  const bare = [...text.replace(QUOTED, ' ').matchAll(BARE)].map((m) => {
    // 「詳しくはreport.html」のように、前の文と続いている。フォルダーを含まないときだけ切り離す
    const [path] = m;
    return path.includes('/') ? path : path.replace(/^[^\x20-\x7e]+(?=[\x21-\x7e]+$)/, '');
  });
  const links = [...text.matchAll(/\]\(([^)\s]{1,500}\.html?)(?:#[^)]{0,500})?\)/gi)].map(
    (m) => m[1] ?? '',
  );
  const all = [...quoted, ...links, ...bare].filter((p) => !/^[a-z][a-z0-9+.-]+:\/\//i.test(p));
  const paths = [...new Set(all.map(fromWslPath))];
  // 同じ物を短くも長くも書いてあれば、長い方だけを残す
  return paths.filter((p) => !paths.some((q) => q !== p && q.endsWith(`/${p}`)));
}
