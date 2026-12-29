/** 資料への返事を、会話へ送る文にする。 */
export function viewerMessage(file: string, isApproved: boolean, comment: string): string {
  const text = comment.trim();
  const head = isApproved
    ? `HTML「${file}」の内容を承認する。この内容で進めて。`
    : `HTML「${file}」への指摘。直して、同じファイルへ書き直して。`;
  return text === '' ? head : `${head}\n\n${text}`;
}
