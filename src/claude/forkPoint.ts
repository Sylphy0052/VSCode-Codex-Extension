import { isSessionId } from '../codex/argvBuilder';

/**
 * 途中の発言から分岐するときに、分岐先の会話をどこで切るか（Issue #2210、design.md §14.61）。
 *
 * - `cut`: `--resume-session-at <resumeAt>`で起動する。`resumeAt`は対象の発言の`parentUuid`
 * - `first`: 対象が会話の最初の発言（親が`null`）。切る位置が無いので、新しい会話として開く
 * - `beforeCompact`: 最後の`compact_boundary`より前の発言。CLIはその位置を見つけられない
 *   （`No message found with message.uuid of: ...`で起動に失敗する。実測、CLI 2.1.332）
 * - `notFound`: transcriptに対象のuser行が無い
 */
export type ForkPoint =
  | { kind: 'cut'; resumeAt: string }
  | { kind: 'first' }
  | { kind: 'beforeCompact' }
  | { kind: 'notFound' };

/** 1行ずつ流し込んで結果を返す（全文を持たずに読める形）。 */
export interface ForkPointFinder {
  push(line: string): void;
  result(): ForkPoint;
}

/**
 * 元のtranscript（生のjsonl）から、対象の発言の切る位置を探す。
 *
 * 親はsystem行やhookのattachmentであることが多く、表示用の解析（`transcript.ts`）はsystem行を
 * 捨てるので使えない。復元したタブにはcompactの項目が出ないため、compactより前かもここで決める。
 * 同じuuidの行が複数あれば最後の行を採る。
 */
export function createForkPointFinder(targetUuid: string): ForkPointFinder {
  let index = 0;
  let lastCompact = -1;
  let target: { index: number; parent: unknown } | undefined;
  return {
    push(line: string): void {
      const trimmed = line.trim();
      if (trimmed === '') {
        return;
      }
      let entry: unknown;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (typeof entry !== 'object' || entry === null) {
        return;
      }
      const record = entry as Record<string, unknown>;
      const current = index++;
      if (record['type'] === 'system' && record['subtype'] === 'compact_boundary') {
        lastCompact = current;
        return;
      }
      if (record['type'] === 'user' && record['uuid'] === targetUuid) {
        target = { index: current, parent: record['parentUuid'] };
      }
    },
    result(): ForkPoint {
      if (target === undefined) {
        return { kind: 'notFound' };
      }
      if (target.index < lastCompact) {
        return { kind: 'beforeCompact' };
      }
      if (target.parent === null || target.parent === undefined) {
        return { kind: 'first' };
      }
      // 起動引数になる値なので、uuidの形でなければ切らない（フラグの注入を防ぐ）
      if (typeof target.parent !== 'string' || !isSessionId(target.parent)) {
        return { kind: 'notFound' };
      }
      return { kind: 'cut', resumeAt: target.parent };
    },
  };
}

/** 全文から探す（テスト・`forEachLine`を持たない読み出し口向け）。 */
export function findForkPoint(content: string, targetUuid: string): ForkPoint {
  const finder = createForkPointFinder(targetUuid);
  for (const line of content.split('\n')) {
    finder.push(line);
  }
  return finder.result();
}

/** 分岐先の起動に失敗した理由を、人に見せる文にする。 */
export function describeForkLaunchFailure(reason: string): string {
  if (/unknown option/i.test(reason) && reason.includes('--resume-session-at')) {
    return `使っているClaude Code CLIが途中からの分岐（--resume-session-at）に対応していません。CLIを更新してください（${reason}）`;
  }
  return reason;
}
