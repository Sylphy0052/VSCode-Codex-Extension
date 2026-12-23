/**
 * 会話の上部の帯（Issue #2742）に出す、前のセッションと世代番号。つながり記録だけで判定する。
 */
import { type LineageRecord, readLineageSnapshot } from './handoffLineage';
import { isValidSessionId, readRelationLinks, type SessionLinkProvider } from './sessionLinks';

const MAX_GENERATIONS = 500;
const SAFE_PART = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

export interface LineageOrigin {
  /** 前のセッションの会話ID。 */
  parent: string;
  /** 前のセッションとの関係。 */
  kind: 'handoff' | 'fork';
  /** 最初の会話を1とした番号。最初の会話まで確かにたどれたときだけ持つ。 */
  generation?: number | undefined;
}

export interface LineageOriginSources {
  relations: (sessionId: string) => ReturnType<typeof readRelationLinks>;
  snapshot: (ref: { lineageId: string; snapshot: string }) => Promise<LineageRecord[] | undefined>;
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
): Promise<LineageOrigin | undefined> {
  const seen = new Set([sessionId]);
  let origin: LineageOrigin | undefined;
  let lineage: { lineageId: string; snapshot: string } | undefined;
  for (let id = sessionId; ;) {
    const { parents, children, partial } = await sources.relations(id);
    const own = parents.filter((l) => l.provider === provider && isValidSessionId(l.peer));
    const via = own.find((l) => l.kind === 'handoff') ?? own[0];
    if (via === undefined) {
      if (origin === undefined) return undefined;
      const known = !partial && children.some((l) => l.provider === provider && seen.has(l.peer));
      if (!known) return origin;
      const records = lineage === undefined ? [] : await sources.snapshot(lineage);
      // 参照のある系列ファイルを読めないときも、欠けが無いとは確かめられない
      const broken =
        records === undefined ||
        records.some((r) => r.kind === 'handoff' && r.parentMissing === true);
      return broken ? origin : { ...origin, generation: seen.size };
    }
    origin ??= { parent: via.peer, kind: via.kind };
    if (partial || seen.has(via.peer) || seen.size >= MAX_GENERATIONS) return origin;
    // 系列ファイルは累積なので、いちばん新しい1枚だけを見る
    if (
      lineage === undefined &&
      via.lineageId !== undefined &&
      via.snapshot !== undefined &&
      SAFE_PART.test(via.lineageId) &&
      SAFE_PART.test(via.snapshot)
    ) {
      lineage = { lineageId: via.lineageId, snapshot: via.snapshot };
    }
    seen.add(via.peer);
    id = via.peer;
  }
}
