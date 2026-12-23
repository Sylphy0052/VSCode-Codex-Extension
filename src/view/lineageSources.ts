/**
 * 系列の年表（Issue #2742）が読む記録の取得元。無い記録は`undefined`、あるのに読めない記録は、理由を
 * ログに残して例外にする。画面はこの違いで「記録なし」と「読み込めませんでした」を分ける。
 */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { readReportAnswer } from '../htmlReport';
import type { HandoffLedger } from './handoffLedger';
import {
  lineageSnapshotPath,
  loadAutoSentMatcher,
  readLineageSnapshot,
  readTranscriptUtterances,
} from './handoffLineage';
import type { LineageEntrySources } from './lineageEntries';

export interface LineageSourceDeps {
  /** 拡張機能の保存先。 */
  storage: string;
  ledger: Pick<HandoffLedger, 'refresh' | 'list' | 'unreadableSessions'>;
  readNote: LineageEntrySources['readNote'];
  /** CLIの会話記録の場所。無ければ`undefined`。 */
  transcriptPath: (provider: 'claude' | 'codex', sessionId: string) => Promise<string | undefined>;
  warn: (message: string) => void;
}

/** 読めなかったファイルが消えていれば`undefined`を返し、残っていれば`reason`の例外を投げる。 */
async function goneOrThrow(file: string, reason: string): Promise<undefined> {
  const gone = await stat(file).then(
    () => false,
    (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT',
  );
  if (!gone) throw new Error(reason);
}

export function lineageEntrySources(
  deps: LineageSourceDeps,
): Omit<LineageEntrySources, 'relations' | 'title'> {
  const { storage, ledger, warn } = deps;
  const logged = async <T>(what: string, read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (e) {
      warn(`系列の年表: ${what}を読めませんでした: ${String(e)}`);
      throw e;
    }
  };
  return {
    notes: () =>
      logged('申し送りの索引', async () => {
        await ledger.refresh();
        return { entries: ledger.list(), unreadable: ledger.unreadableSessions() };
      }),
    readNote: (name) => logged('申し送り', () => deps.readNote(name)),
    snapshot: (ref) =>
      logged(
        '系列ファイル',
        async () =>
          (await readLineageSnapshot(storage, ref)) ??
          goneOrThrow(lineageSnapshotPath(storage, ref), '読み取りに失敗'),
      ),
    transcript: (provider, sessionId) =>
      logged('会話記録', async () => {
        const file = await deps.transcriptPath(provider, sessionId);
        if (!file) return undefined;
        const sent = await loadAutoSentMatcher(storage, new Date(), sessionId).catch(
          (e: unknown) => {
            warn(`系列の年表: 自動送信の記録を読めませんでした: ${String(e)}`);
            return undefined;
          },
        );
        const isAutoSent = (text: string, at: string | undefined): boolean => {
          try {
            return sent?.(text, at) ?? false;
          } catch {
            // 送信元を確かめられない発話は、表示では人の発話として残す
            return false;
          }
        };
        const read = await readTranscriptUtterances(provider, file, isAutoSent, false, true);
        return read.readError === undefined ? read : goneOrThrow(file, read.readError);
      }),
    report: (provider, sessionId, fromMs, toMs) =>
      logged('HTML報告', () =>
        readReportAnswer(join(storage, 'html-reports'), provider, sessionId, fromMs, toMs),
      ),
  };
}
