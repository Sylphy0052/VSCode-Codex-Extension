/**
 * 会話の上部の帯（Issue #2742）に出す、前のセッションと世代番号。つながり記録だけで判定する。
 */
import { cleanReportText } from '../htmlReportRedact';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import {
  type LineageRecord,
  type LineageRef,
  readLineageSnapshot,
  safeLineageRef,
} from './handoffLineage';
import { isValidSessionId, readRelationLinks, type SessionLinkProvider } from './sessionLinks';

const MAX_GENERATIONS = 500;

const PARENT_TITLE_MAX = 200;

/** 帯に出す題名。資格情報らしい文字列を伏せ、1行に均す。 */
export function cleanLineageTitle(title: string | undefined): string | undefined {
  const masked = cleanReportText(title ?? '').replace(/\s+/gu, ' ');
  return sanitizeInlineText(masked, PARENT_TITLE_MAX).trim() || undefined;
}

export interface LineageOrigin {
  /** 前のセッションとの関係。 */
  kind: 'handoff' | 'fork';
  /** 最初の会話を1とした番号。最初の会話まで確かにたどれたときだけ持つ。 */
  generation?: number | undefined;
  /** 前のセッションの題名。分からなければ持たない。 */
  parentTitle?: string | undefined;
}

export interface LineageOriginSources {
  relations: (sessionId: string) => ReturnType<typeof readRelationLinks>;
  snapshot: (ref: LineageRef) => Promise<LineageRecord[] | undefined>;
  /** 会話の題名（Issue #2810）。過去の会話から取った文なので、画面では文字列として出す。 */
  title?: (provider: SessionLinkProvider, sessionId: string) => Promise<string | undefined>;
}

export function lineageOriginSources(baseDir: string): LineageOriginSources {
  return {
    relations: (sessionId) => readRelationLinks(baseDir, sessionId),
    snapshot: (ref) => readLineageSnapshot(baseDir, ref),
  };
}

/**
 * 親のある会話なら、前のセッションと世代番号を返す。親が無ければ`undefined`。
 *
 * 記録ファイルが無い会話も「親なし」に見えるため、親が見つからないだけでは最初の会話とみなさない。
 * 先頭の会話に子への記録があり（＝ファイルを読めている）、系列ファイルに親の欠けの印が無いときだけ
 * 番号を付ける。
 */
export async function readLineageOrigin(
  provider: SessionLinkProvider,
  sessionId: string,
  sources: LineageOriginSources,
  onOrigin?: (origin: LineageOrigin, parent: string) => void,
): Promise<LineageOrigin | undefined> {
  const found = await traceOrigin(provider, sessionId, sources);
  if (found === undefined) return undefined;
  onOrigin?.(found.origin, found.parent);
  const parentTitle = await sources.title?.(provider, found.parent);
  return parentTitle === undefined ? found.origin : { ...found.origin, parentTitle };
}

async function traceOrigin(
  provider: SessionLinkProvider,
  sessionId: string,
  sources: LineageOriginSources,
): Promise<{ origin: LineageOrigin; parent: string } | undefined> {
  const seen = new Set([sessionId]);
  let found: { origin: LineageOrigin; parent: string } | undefined;
  let lineage: LineageRef | undefined;
  let handedOff = false;
  for (let id = sessionId; ;) {
    const { parents, children, partial } = await sources.relations(id);
    const own = parents.filter((l) => l.provider === provider && isValidSessionId(l.peer));
    const via = own.find((l) => l.kind === 'handoff') ?? own[0];
    if (via === undefined) {
      if (found === undefined) return undefined;
      const known = !partial && children.some((l) => l.provider === provider && seen.has(l.peer));
      if (!known) return found;
      const records = lineage && (await sources.snapshot(lineage));
      // 引き継ぎがあるのに系列ファイルの参照が無い（過去の作業履歴から書き写した記録）か、ファイルを
      // 読めないときは、欠けが無いとは確かめられない。分岐だけの系列は、系列ファイルを持たない
      const broken =
        records === undefined
          ? handedOff
          : records.some((r) => r.kind === 'handoff' && r.parentMissing === true);
      return broken ? found : { ...found, origin: { ...found.origin, generation: seen.size } };
    }
    found ??= { origin: { kind: via.kind }, parent: via.peer };
    handedOff ||= via.kind === 'handoff';
    if (partial || seen.has(via.peer) || seen.size >= MAX_GENERATIONS) return found;
    // 系列ファイルは累積なので、いちばん新しい1枚だけを見る
    lineage ??= safeLineageRef(via);
    seen.add(via.peer);
    id = via.peer;
  }
}
