/**
 * 文書レビュー（Issue #2623）の対象の渡し方の決定。`vscode`に依存しない。
 *
 * 作業フォルダーの中にある保存済みのファイルはパスで渡して読ませる。それ以外（未保存の変更、
 * 無題の文書、作業フォルダーの外、直近の応答）は本文を依頼文に入れる。
 */

import { realpathSync } from 'node:fs';
import * as path from 'node:path';

/** 本文を依頼文に入れるときの上限（文字数）。 */
export const DOC_REVIEW_INLINE_MAX_CHARS = 100_000;

/** 利用者が選んだ対象。 */
export type DocReviewTargetInput =
  | {
      kind: 'file';
      /** 保存先のパス。無題の文書は`undefined`。 */
      path: string | undefined;
      /** 画面に出ている本文。 */
      text: string;
      /** 保存していない変更があるか。 */
      dirty: boolean;
    }
  | { kind: 'response'; text: string };

/** 依頼文へどう渡すか。 */
export type DocReviewTarget =
  | { delivery: 'path'; label: string; path: string }
  | { delivery: 'inline'; label: string; text: string };

function realPathOf(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

function isInside(folder: string, target: string): boolean {
  const relative = path.relative(folder, target);
  return relative !== '' && relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative);
}

/** 囲いの外に書く名前。改行で指示の行を足せないよう、制御文字と行の区切りを空白にする。 */
function oneLine(name: string): string {
  return name.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ');
}

export function decideTarget(
  input: DocReviewTargetInput,
  cwd: string,
  mask: (text: string) => string,
): { ok: true; value: DocReviewTarget } | { ok: false; reason: string } {
  if (input.kind === 'file' && input.path !== undefined && !input.dirty) {
    const relative = path.relative(cwd, input.path);
    // 作業フォルダーの中のリンクが外を指すときは、読む会話から開けないことがあるので本文で渡す
    const inside = isInside(cwd, input.path) && isInside(realPathOf(cwd), realPathOf(input.path));
    // パスは依頼文へそのまま書くため、行や引用を壊す文字を含むものは本文で渡す
    const plain = !/[\p{Cc}\u2028\u2029`]/u.test(relative);
    if (inside && plain) {
      return {
        ok: true,
        value: { delivery: 'path', label: relative.split(path.sep).join('/'), path: relative },
      };
    }
  }
  const text = input.text;
  if (text.trim() === '') return { ok: false, reason: '対象の文書が空です' };
  if (text.length > DOC_REVIEW_INLINE_MAX_CHARS) {
    return {
      ok: false,
      reason: `対象が長すぎます（${text.length}文字）。本文を依頼文に入れる場合は${DOC_REVIEW_INLINE_MAX_CHARS}文字以内です。作業フォルダーの中に保存したファイルなら、パスで渡せます`,
    };
  }
  const label =
    input.kind === 'response'
      ? 'この会話の直近の応答'
      : input.path === undefined
        ? '無題の文書'
        : mask(oneLine(path.basename(input.path)));
  return { ok: true, value: { delivery: 'inline', label, text: mask(text) } };
}
