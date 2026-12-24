import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { readTranscriptUtterances } from './handoffLineage';
import type { HistoryBody } from './historyBodySearch';

/** 会話記録から読んだ発話を、履歴の本文にする。`whole`なら引き継ぎの文なども含める。 */
export async function readRecordBody(
  provider: 'claude' | 'codex',
  file: string,
  source: 'history' | 'whole' = 'history',
): Promise<HistoryBody> {
  const { items, readError } = await readTranscriptUtterances(provider, file, source);
  return {
    text: items.map((i) => (i.role === 'user' ? '利用者' : '応答') + '\n' + i.text).join('\n\n'),
    recorded: true,
    file,
    complete: !readError,
  };
}

function isMissing(e: unknown): boolean {
  return (e as NodeJS.ErrnoException).code === 'ENOENT';
}

/**
 * 控えが切り詰められた会話の記録を全部読む（Issue #2801）。記録が残っていないとき（`recorded`が偽）と、
 * 有るか無いかを確かめられない・読めないとき（`unreadable`）を分けて返す。
 *
 * `listed`は履歴の一覧が持つ場所。一覧に無い・そこから移された会話は`resolve`で探し直す。
 * `resolve`は「無い」と言い切れないときに例外を投げる。
 */
export async function readWholeRecord(
  provider: 'claude' | 'codex',
  listed: string | undefined,
  resolve: () => Promise<string | undefined>,
  warn: (message: string) => void,
): Promise<HistoryBody> {
  const missing: HistoryBody = { text: '', recorded: false, complete: true };
  const unreadable = (reason: unknown): HistoryBody => {
    warn(`本文検索: 会話記録を読めませんでした: ${String(reason)}`);
    return { text: '', recorded: false, complete: false, unreadable: true };
  };
  try {
    let file = listed;
    if (file !== undefined) {
      await access(file, constants.R_OK).catch((e: unknown) => {
        if (!isMissing(e)) throw e;
        file = undefined;
      });
    }
    file ??= await resolve();
    if (file === undefined) return missing;
    await access(file, constants.R_OK);
    const body = await readRecordBody(provider, file, 'whole');
    // 途中まで読めたなら、その範囲を検索する
    if (body.text !== '') return body;
    // 発話が1件も無い記録（空のファイルなど）は、会話の記録が残っていないのと同じに扱う
    return body.complete ? missing : unreadable(file);
  } catch (e) {
    return isMissing(e) ? missing : unreadable(e);
  }
}
