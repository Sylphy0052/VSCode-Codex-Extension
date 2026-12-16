/**
 * 会話ごとのプレビュー用ポートの台帳（Issue #2410）。
 *
 * 会話の出力に現れたループバックのURL（開発サーバーの「Local: http://localhost:5173/」など）を、
 * 会話の実行環境・作業ルート・起動世代ごとに登録する。開く前の確認（ポートが応答するか、
 * 拡張ホストと同じ実行環境か）は呼び出し側が行い、結果を`markProbe`で戻す。
 *
 * - 同じ実行環境の同じポートを別の会話・世代が出力したら、古い登録を失効させる
 *   （ポートの持ち主が替わったとみなし、以前のプレビューを開かない）
 * - 一度応答したポートが応答しなくなったら、出力にURLが出直すまで未確認へ戻す
 *   （同じポートを別のプロセスが使い直しても、以前の登録のままでは開かない）
 *
 * vscodeに依らない。出力の本文は持たず、URLと出現回数だけを覚える。
 */

import type { SessionProvider } from '../orchestrator/sessionBridge';

export interface PreviewScope {
  readonly provider: SessionProvider;
  readonly environmentId: string;
  readonly rootId: string;
  readonly generation: number;
  readonly sessionId: string;
}

export interface PreviewCandidate {
  readonly port: number;
  /** 正規化したURL（`http://localhost:<port>/<path>`）。 */
  readonly uri: string;
}

export interface PreviewEntry extends PreviewCandidate {
  readonly verified: boolean;
  /** 未確認の理由。確認済みなら無い。 */
  readonly reason?: string | undefined;
}

export interface PreviewList {
  readonly ports: number[];
  readonly verifiedUris: string[];
  readonly owner: { provider: SessionProvider; sessionId: string } | undefined;
  readonly entries: PreviewEntry[];
}

/** 1会話あたりに覚える候補の上限。出力に大量のURLがあっても台帳を膨らませない。 */
export const MAX_PREVIEW_CANDIDATES = 20;
/** 1回の取り出しで見るURLの上限。 */
const MAX_URL_MATCHES = 200;
const MAX_PATH_CHARS = 200;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '[::]']);

// 出力に現れたhttp(s)のURL。IPv6の`[::1]`を通すため角括弧は含め、末尾の句読点や括弧は後で落とす
const URL_PATTERN = /\bhttps?:\/\/[^\s"'`<>(){}]+/giu;

function trimTrailing(text: string): string {
  return text.replace(/[.,;:!?\]、。）」』]+$/u, '');
}

/**
 * 出力からループバックのURLを取り出す。ポートの無いURLやループバック以外のホストは捨てる。
 * 同じURLは1件にまとめ、最初に現れた順に返す。
 */
export function extractPreviewCandidates(output: string): PreviewCandidate[] {
  const found = new Map<string, PreviewCandidate>();
  let seen = 0;
  for (const match of output.matchAll(URL_PATTERN)) {
    if (++seen > MAX_URL_MATCHES) break;
    const candidate = normalizePreviewUrl(trimTrailing(match[0]));
    if (candidate && !found.has(candidate.uri)) found.set(candidate.uri, candidate);
  }
  return [...found.values()];
}

/** ループバックでポートを持つURLだけを`http://localhost:<port>/<path>`の形へ揃える。 */
export function normalizePreviewUrl(raw: string): PreviewCandidate | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return undefined;
  if (url.username !== '' || url.password !== '') return undefined;
  if (url.port === '') return undefined;
  const port = Number(url.port);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return undefined;
  const pathname = url.pathname.length > MAX_PATH_CHARS ? '/' : url.pathname;
  // クエリとフラグメントは落とす（トークンなどを一覧や開いたタブへ持ち越さない）
  return { port, uri: `${url.protocol}//localhost:${String(port)}${pathname}` };
}

interface Registered {
  candidate: PreviewCandidate;
  /** 出力に現れた回数。応答が途切れた後、これが増えたら出直したとみなす。 */
  occurrences: number;
  /** 最後に確かめた結果。未確認なら`undefined`。 */
  probe: 'ok' | 'down' | undefined;
  /** 応答が途切れた時点の出現回数。出現回数がこれを超えるまで未確認のまま。 */
  lostAt: number | undefined;
  /** 別の会話・世代に同じポートを取られた。 */
  superseded: boolean;
}

interface Slot {
  scope: PreviewScope;
  entries: Map<string, Registered>;
}

function scopeKey(s: Pick<PreviewScope, 'environmentId' | 'rootId' | 'generation'>): string {
  return JSON.stringify([s.environmentId, s.rootId, s.generation]);
}

function countOccurrences(output: string, uris: ReadonlySet<string>): Map<string, number> {
  const counts = new Map<string, number>();
  let seen = 0;
  for (const match of output.matchAll(URL_PATTERN)) {
    if (++seen > MAX_URL_MATCHES) break;
    const candidate = normalizePreviewUrl(trimTrailing(match[0]));
    if (candidate && uris.has(candidate.uri))
      counts.set(candidate.uri, (counts.get(candidate.uri) ?? 0) + 1);
  }
  return counts;
}

export class PreviewRegistry {
  private readonly slots = new Map<string, Slot>();

  /** 会話の出力から候補を登録する。出力は会話の最初からの全文を想定する。 */
  register(scope: PreviewScope, output: string): void {
    const key = scopeKey(scope);
    let slot = this.slots.get(key);
    if (
      slot &&
      (slot.scope.sessionId !== scope.sessionId || slot.scope.provider !== scope.provider)
    ) {
      // 同じ作業ルート・世代を別の会話が使い始めた。前の会話の登録は持ち越さない
      this.slots.delete(key);
      slot = undefined;
    }
    if (!slot) {
      slot = { scope: { ...scope }, entries: new Map() };
      this.slots.set(key, slot);
    }
    const candidates = extractPreviewCandidates(output);
    const counts = countOccurrences(output, new Set(candidates.map((c) => c.uri)));
    for (const candidate of candidates) {
      let entry = slot.entries.get(candidate.uri);
      if (!entry) {
        if (slot.entries.size >= MAX_PREVIEW_CANDIDATES) continue;
        entry = {
          candidate,
          occurrences: 0,
          probe: undefined,
          lostAt: undefined,
          superseded: false,
        };
        slot.entries.set(candidate.uri, entry);
        this.supersede(slot, candidate.port);
      }
      const next = counts.get(candidate.uri) ?? 0;
      if (next > entry.occurrences) {
        if (entry.occurrences > 0) this.supersede(slot, candidate.port);
        // 自分の出力に出直したので、他へ移った持ち主を取り戻す
        entry.superseded = false;
      }
      entry.occurrences = Math.max(entry.occurrences, next);
    }
  }

  /** 同じ実行環境で同じポートを持つ、別の会話・世代の登録を失効させる。 */
  private supersede(owner: Slot, port: number): void {
    for (const slot of this.slots.values()) {
      if (slot === owner || slot.scope.environmentId !== owner.scope.environmentId) continue;
      for (const entry of slot.entries.values())
        if (entry.candidate.port === port) entry.superseded = true;
    }
  }

  /** ポートの応答を確かめた結果を戻す。 */
  markProbe(
    scope: Pick<PreviewScope, 'environmentId' | 'rootId' | 'generation'>,
    uri: string,
    ok: boolean,
  ): void {
    const entry = this.slots.get(scopeKey(scope))?.entries.get(uri);
    if (!entry) return;
    if (ok) {
      if (entry.lostAt !== undefined && entry.occurrences <= entry.lostAt) return;
      entry.lostAt = undefined;
      entry.probe = 'ok';
      return;
    }
    if (entry.probe === 'ok') entry.lostAt = entry.occurrences;
    entry.probe = 'down';
  }

  /** 確かめる対象（失効していない候補）。 */
  probeTargets(
    scope: Pick<PreviewScope, 'environmentId' | 'rootId' | 'generation'>,
  ): PreviewCandidate[] {
    const slot = this.slots.get(scopeKey(scope));
    if (!slot) return [];
    return [...slot.entries.values()]
      .filter((e) => !e.superseded && !(e.lostAt !== undefined && e.occurrences <= e.lostAt))
      .map((e) => e.candidate);
  }

  listPreviews(environmentId: string, rootId: string, generation: number): PreviewList {
    const slot = this.slots.get(scopeKey({ environmentId, rootId, generation }));
    if (!slot) return { ports: [], verifiedUris: [], owner: undefined, entries: [] };
    const entries: PreviewEntry[] = [...slot.entries.values()].map((e) => {
      const reason = e.superseded
        ? '同じポートを別の会話が使っています'
        : e.lostAt !== undefined && e.occurrences <= e.lostAt
          ? '一度応答が途切れました。会話の出力にURLが出直すまで開きません'
          : e.probe === 'down'
            ? 'ポートが応答しません'
            : e.probe === undefined
              ? '未確認です'
              : undefined;
      return { ...e.candidate, verified: reason === undefined, ...(reason ? { reason } : {}) };
    });
    return {
      ports: [...new Set(entries.map((e) => e.port))],
      verifiedUris: entries.filter((e) => e.verified).map((e) => e.uri),
      owner: { provider: slot.scope.provider, sessionId: slot.scope.sessionId },
      entries,
    };
  }

  /** 終了した会話・切り替わった接続の登録を消す。`live`に無い会話の登録を残さない。 */
  retain(live: readonly PreviewScope[]): void {
    const keep = new Set(live.map((s) => JSON.stringify([scopeKey(s), s.provider, s.sessionId])));
    for (const [key, slot] of this.slots)
      if (!keep.has(JSON.stringify([key, slot.scope.provider, slot.scope.sessionId])))
        this.slots.delete(key);
  }
}
