/** 会話のタブで、文に付ける物を受け取る。 */
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import * as vscode from 'vscode';
import type { ImageBox } from '../core/images';
import { MAX_IMAGE, TOO_LARGE } from '../shared/images';
import type { ToChat } from '../shared/model';
import { canMention, mentionOf, mentionsIn, selectionText } from '../shared/typing';

/** 入力欄に入れる物と、付けられなかった理由。 */
export type Insert = Omit<Extract<ToChat, { type: 'insert' }>, 'type' | 'isPasted'>;

/** 長い範囲は入力欄を埋めるので、ファイルを指してもらう。 */
const MAX_SELECTION = 50_000;
const IMAGE_NAME = /\.(?:png|jpe?g|gif|webp)$/i;

/** 会話のフォルダーの中は、そこからのパスで書く。 */
function near(path: string, folder: string | undefined): string {
  const from = folder === undefined ? path : relative(folder, path);
  const isInside = from !== '' && !from.startsWith('..') && !isAbsolute(from);
  return (isInside ? from : path).replaceAll('\\', '/');
}

export function pasteImage(images: ImageBox, data: string): Insert {
  try {
    return { text: images.add(Buffer.from(data, 'base64')) };
  } catch (error) {
    return { problem: reasonOf(error) };
  }
}

/** ファイルを選んでもらう。画像は預かり、ほかは`@`で指す。選ばなければundefined。 */
export async function pickFiles(
  images: ImageBox,
  folder: string | undefined,
): Promise<Insert | undefined> {
  const picked = await vscode.window.showOpenDialog({
    canSelectMany: true,
    openLabel: '付ける',
    ...(folder === undefined ? {} : { defaultUri: vscode.Uri.file(folder) }),
  });
  if (picked === undefined || picked.length === 0) return undefined;
  const parts: string[] = [];
  const problems: string[] = [];
  for (const { fsPath } of picked) {
    try {
      parts.push(
        IMAGE_NAME.test(fsPath)
          ? images.add(await readImage(fsPath))
          : mentionTo(near(fsPath, folder)),
      );
    } catch (error) {
      problems.push(`${near(fsPath, folder)}: ${reasonOf(error)}`);
    }
  }
  return {
    ...(parts.length === 0 ? {} : { text: parts.join(' ') }),
    ...(problems.length === 0 ? {} : { problem: `付けられなかった。${problems.join('。')}` }),
  };
}

function mentionTo(path: string): string {
  if (!canMention(path)) throw new Error('名前に「"」や改行などがあり、`@`で指せない');
  return mentionOf(path);
}

/** 範囲の中の`@`のうち、本当にあるファイルを指す物。知らないうちに、別のファイルまでAIに渡る。 */
function filesMentioned(text: string, folder: string | undefined): string[] {
  return mentionsIn(text).filter((name) => {
    const path = name.replace(/^~(?=\/)/, homedir()).replace(/#.*$/, '');
    return path !== '' && existsSync(resolve(folder ?? '/', path));
  });
}

/** 大きすぎる物は、全部を読む前に断る。 */
async function readImage(path: string): Promise<Uint8Array> {
  const { size } = await stat(path);
  if (size > MAX_IMAGE) throw new Error(TOO_LARGE);
  return readFile(path);
}

/** エディターで選んでいる範囲。保存していない変更も、見えているとおりに入れる。 */
export function readSelection(
  editor: vscode.TextEditor | undefined,
  folder: string | undefined,
): Insert {
  if (editor === undefined || editor.selection.isEmpty) {
    return { problem: 'エディターで、付ける範囲を選んでから実行する' };
  }
  const { document, selection } = editor;
  const text = document.getText(selection);
  if (text.length > MAX_SELECTION) {
    const limit = MAX_SELECTION.toLocaleString('ja-JP');
    return { problem: `選んだ範囲が長すぎる。${limit}字までにするか、\`@\`でファイルを付ける` };
  }
  const { start, end } = selection;
  // 行の頭で終わる範囲は、その行を含まない
  const last = end.character === 0 && end.line > start.line ? end.line - 1 : end.line;
  const path = document.isUntitled ? document.fileName : near(document.uri.fsPath, folder);
  const place = { path, from: start.line + 1, to: last + 1 };
  const mentioned = filesMentioned(text, folder);
  const names = mentioned.map((name) => `「@${name}」`).join('');
  return {
    text: selectionText({ ...place, text, language: document.languageId }),
    ...(mentioned.length === 0
      ? {}
      : { problem: `範囲の中の${names}は、送るとそのファイルの中身も読まれる。要らなければ消す` }),
  };
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
