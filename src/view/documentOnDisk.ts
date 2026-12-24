import * as vscode from 'vscode';

/** VS CodeはBOMを外し、改行をそろえて文書を開く。同じ内容かを比べるためにその違いを消す。 */
function normalize(text: string): string {
  return text.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
}

/**
 * ファイルの中身を、文書と同じ文字コードで読む。
 *
 * `workspace.decode`と`TextDocument.encoding`はVS Code 1.100からで、対応する下限（1.90）には
 * 無い。無いときはUTF-8として読み、UTF-8でなければ比べられないので`undefined`を返す。
 */
async function decodeLike(
  document: vscode.TextDocument,
  bytes: Uint8Array,
): Promise<string | undefined> {
  const decode = vscode.workspace.decode as typeof vscode.workspace.decode | undefined;
  const encoding = document.encoding as string | undefined;
  if (decode !== undefined && encoding !== undefined) {
    return decode(bytes, { encoding });
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * 開いている文書の内容が、今ディスクにあるファイルと同じか（Issue #2786）。
 *
 * VS Codeの外からの変更は、少し遅れて文書へ反映される。その間に文書だけを見ると、変わる前の
 * 内容のまま一致したと判断してしまう。ファイルを読めないときは同じとみなさない。
 */
export async function isSameOnDisk(document: vscode.TextDocument): Promise<boolean> {
  try {
    const bytes = await vscode.workspace.fs.readFile(document.uri);
    const text = await decodeLike(document, bytes);
    // 古いVS CodeのUTF-8以外のファイルは比べられない。文書だけの照合に任せる
    return text === undefined || normalize(text) === normalize(document.getText());
  } catch {
    return false;
  }
}
