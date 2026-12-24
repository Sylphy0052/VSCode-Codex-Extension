/**
 * 会話ごとのプレビュー用ポートの台帳（Issue #2410）。
 *
 * 会話の出力に現れたループバックのURL（開発サーバーの「Local: http://localhost:5173/」など）を、
 * 会話（provider・実行環境・作業ルート・起動世代・セッション）ごとに登録する。開く前の確認
 * （ポートが応答するか、拡張ホストと同じ実行環境か）は呼び出し側が行い、結果を`markProbe`で戻す。
 *
 * - 同じ実行環境の同じポートを別の会話・世代が出力したら、古い登録を失効させる
 *   （ポートの持ち主が替わったとみなし、以前のプレビューを開かない）
 * - 応答しない結果を一度でも見たら、出力にURLが出直すまで開かない
 *   （同じポートを別のプロセスが使い直しても、以前の登録のままでは開かない）
 *
 * vscodeに依らない。出力の本文は持たず、URLと出現回数だけを覚える。
 */

import type { SessionProvider } from '../orchestrator/sessionBridge';
import { oneLine } from '../util/oneLine';

export interface PreviewScope {
  readonly provider: SessionProvider;
  readonly environmentId: string;
  readonly rootId: string;
  readonly generation: number;
  readonly sessionId: string;
}

export interface PreviewOwner {
  readonly provider: SessionProvider;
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
  readonly owner: PreviewOwner | undefined;
  readonly entries: PreviewEntry[];
}

/** 1会話あたりに覚える候補の上限。出力に大量のURLがあっても台帳を膨らませない。 */
export const MAX_PREVIEW_CANDIDATES = 20;
/** 1回の取り出しで候補にするURLの上限。出力の末尾（新しい方）から数える。 */
const MAX_URL_MATCHES = 200;
const MAX_PATH_CHARS = 200;

/**
 * HTTPでない既知のサービスのポート。会話の出力に出ても一覧に出さない
 * （外部由来の文から、ローカルのDBやDocker APIなどへブラウザを向けさせない）。
 */
const NON_HTTP_PORTS = new Set([
  21, 22, 23, 25, 53, 110, 143, 445, 465, 587, 993, 995, 1433, 1521, 2375, 2376, 2379, 3306, 5432,
  5672, 6379, 6443, 9042, 9092, 9200, 9300, 11211, 27017,
]);

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '[::]']);

// 出力に現れたhttp(s)のURL。IPv6の`[::1]`を通すため角括弧は含め、末尾の句読点や括弧は後で落とす。
// 長さに上限を付け、外部由来の長い文字列で照合が重くならないようにする
const URL_PATTERN = /\bhttps?:\/\/[^\s"'`<>(){}]{1,2048}/giu;
const TRAILING = new Set([...'.,;:!?]、。）」』']);

/** 末尾の句読点を落とす。正規表現の後方一致は長い句読点の並びで重くなるため、末尾から線形に見る。 */
function trimTrailing(text: string): string {
  let end = text.length;
  while (end > 0 && TRAILING.has(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

/** 出力に現れた順のループバックURL（重複を含む）。 */
function matchCandidates(output: string): PreviewCandidate[] {
  const all: PreviewCandidate[] = [];
  for (const match of output.matchAll(URL_PATTERN)) {
    const candidate = normalizePreviewUrl(trimTrailing(match[0]));
    if (candidate) all.push(candidate);
  }
  return all;
}

function uniqueRecent(all: readonly PreviewCandidate[]): PreviewCandidate[] {
  const found = new Map<string, PreviewCandidate>();
  for (const candidate of all.slice(-MAX_URL_MATCHES))
    if (!found.has(candidate.uri)) found.set(candidate.uri, candidate);
  return [...found.values()];
}

/**
 * 出力からループバックのURLを取り出す。ポートの無いURLやループバック以外のホストは捨てる。
 * 新しい方から上限まで見て同じURLを1件にまとめ、最初に現れた順に返す。
 */
export function extractPreviewCandidates(output: string): PreviewCandidate[] {
  return uniqueRecent(matchCandidates(output));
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
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || NON_HTTP_PORTS.has(port))
    return undefined;
  const pathname = url.pathname.length > MAX_PATH_CHARS ? '/' : url.pathname;
  // クエリとフラグメントは落とす（トークンなどを一覧や開いたタブへ持ち越さない）
  return { port, uri: `${url.protocol}//localhost:${String(port)}${pathname}` };
}

interface Registered {
  candidate: PreviewCandidate;
  /** 出力に現れた回数。応答しない結果を見た後、これが増えたら出直したとみなす。 */
  occurrences: number;
  /** 最後に確かめた結果。未確認なら`undefined`。 */
  probe: 'ok' | 'down' | undefined;
  /** 応答しない結果を見た時点の出現回数。出現回数がこれを超えるまで開かない。 */
  lostAt: number | undefined;
  /** 別の会話・世代に同じポートを取られた。 */
  superseded: boolean;
  /** 最後に確かめたとき、ポートを使っていた別の作業場所のフォルダー（Issue #2756）。 */
  elsewhere: string | undefined;
}

interface Slot {
  scope: PreviewScope;
  entries: Map<string, Registered>;
}

/** 会話（起動世代まで）を1つに決めるキー。 */
export function scopeKey(s: PreviewScope): string {
  return JSON.stringify([s.provider, s.environmentId, s.rootId, s.generation, s.sessionId]);
}

function isLost(e: Registered): boolean {
  return e.lostAt !== undefined && e.occurrences <= e.lostAt;
}

/** 別の作業場所のプログラムがポートを使っていて開けない理由。 */
export function elsewhereReason(port: number, folder: string): string {
  return `ポート${String(port)}は、別の作業場所（${oneLine(folder)}）のプログラムが使っています`;
}

function reasonOf(e: Registered): string | undefined {
  if (e.superseded) return '同じポートを別の会話が使っています';
  if (isLost(e)) return '応答しない時がありました。会話の出力にURLが出直すまで開きません';
  if (e.elsewhere !== undefined) return elsewhereReason(e.candidate.port, e.elsewhere);
  if (e.probe === undefined) return '未確認です';
  return undefined;
}

export class PreviewRegistry {
  private readonly slots = new Map<string, Slot>();

  /** 会話の出力から候補を登録する。出力は会話の最初からの全文を想定する。 */
  register(scope: PreviewScope, output: string): void {
    const key = scopeKey(scope);
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { scope: { ...scope }, entries: new Map() };
      this.slots.set(key, slot);
    }
    const all = matchCandidates(output);
    const counts = new Map<string, number>();
    for (const c of all) counts.set(c.uri, (counts.get(c.uri) ?? 0) + 1);
    for (const candidate of uniqueRecent(all)) {
      let entry = slot.entries.get(candidate.uri);
      if (!entry) {
        if (slot.entries.size >= MAX_PREVIEW_CANDIDATES) continue;
        entry = {
          candidate,
          occurrences: 0,
          probe: undefined,
          lostAt: undefined,
          superseded: false,
          elsewhere: undefined,
        };
        slot.entries.set(candidate.uri, entry);
      }
      this.observe(slot, entry, counts.get(candidate.uri) ?? 0);
    }
  }

  private observe(slot: Slot, entry: Registered, next: number): void {
    if (next < entry.occurrences) {
      // 出力が切り詰められて数え直しになった。出直しを見分けられないので、
      // 応答しなかった登録は今の回数から改めて出直しを待つ（安全側）
      if (entry.lostAt !== undefined) entry.lostAt = next;
      entry.occurrences = next;
      return;
    }
    if (next > entry.occurrences) {
      // 自分の出力に出た（出直した）ので、他へ移った持ち主を取り戻す
      this.supersede(slot, entry.candidate.port);
      entry.superseded = false;
      entry.occurrences = next;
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

  /**
   * ポートの応答を確かめた結果を戻す。応答しなければ、出力にURLが出直すまで開かない。
   * 応答しても、別の作業場所（`elsewhere`）のプログラムなら、次に確かめるまで開かない。
   */
  markProbe(scope: PreviewScope, uri: string, ok: boolean, elsewhere?: string): void {
    const entry = this.slots.get(scopeKey(scope))?.entries.get(uri);
    if (!entry) return;
    entry.elsewhere = ok ? elsewhere : undefined;
    if (ok) {
      if (!isLost(entry)) {
        entry.lostAt = undefined;
        entry.probe = 'ok';
      }
      return;
    }
    entry.lostAt = entry.occurrences;
    entry.probe = 'down';
  }

  /** 確かめる対象（失効していない候補）。 */
  probeTargets(scope: PreviewScope): PreviewCandidate[] {
    const slot = this.slots.get(scopeKey(scope));
    if (!slot) return [];
    return [...slot.entries.values()]
      .filter((e) => !e.superseded && !isLost(e))
      .map((e) => e.candidate);
  }

  /**
   * 実行環境・作業ルート・起動世代の候補を返す。`owner`を渡せばその会話だけに絞る。
   * 同じ作業ルート・世代に会話が複数あり`owner`が無いときは、全会話の候補を並べ、`owner`は返さない。
   */
  listPreviews(
    environmentId: string,
    rootId: string,
    generation: number,
    owner?: PreviewOwner,
  ): PreviewList {
    const slots = [...this.slots.values()].filter(
      ({ scope: s }) =>
        s.environmentId === environmentId &&
        s.rootId === rootId &&
        s.generation === generation &&
        (owner === undefined || (s.provider === owner.provider && s.sessionId === owner.sessionId)),
    );
    const entries: PreviewEntry[] = slots.flatMap((slot) =>
      [...slot.entries.values()].map((e) => {
        const reason = reasonOf(e);
        return { ...e.candidate, verified: reason === undefined, ...(reason ? { reason } : {}) };
      }),
    );
    const only = slots.length === 1 ? slots[0]?.scope : undefined;
    return {
      ports: [...new Set(entries.map((e) => e.port))],
      verifiedUris: entries.filter((e) => e.verified).map((e) => e.uri),
      owner: only && { provider: only.provider, sessionId: only.sessionId },
      entries,
    };
  }

  /** 終了した会話・切り替わった接続の登録を消す。`live`に無い会話の登録を残さない。 */
  retain(live: readonly PreviewScope[]): void {
    const keep = new Set(live.map(scopeKey));
    for (const key of this.slots.keys()) if (!keep.has(key)) this.slots.delete(key);
  }
}
