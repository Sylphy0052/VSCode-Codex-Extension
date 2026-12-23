import type { McRemovedCitation, McSharedReference } from '../webview/missionControl/protocol';

/**
 * 参照資料の共有（Issue #2416）の判定と引用の組み立て。ホストとwebviewの両方から使う。
 *
 * 引用は下書きの中に境界行で囲んで入れる。利用者は送る前に引用の中身を読める。
 *
 * ```
 * [[ref:<id>@<版>]] <題名>
 * <本文>
 * [[/ref:<id>]]
 * ```
 *
 * 送信の直前にホストが境界行を読み、資料ごとに共有先・期限・取消を照合する。すべて使えれば
 * 境界行を見出しと区切りの行へ置き換えて送る。1件でも使えなければ送らず、その引用を
 * 境界ごと除いた下書きを返す（ほかの本文は残す）。境界行が崩れていて引用の範囲を
 * 切り分けられなければ、送らずに確かめてもらう。
 *
 * 送信時に資料の本文をIDから展開はしない（下書きに見えている文だけを送る）。境界行を
 * 書き足しても、共有されていない資料の本文は手に入らない。
 *
 * vscodeに依らない。
 */

export type ReferenceProvider = 'claude' | 'codex' | 'antigravity';

/** 引用を使おうとしている会話。`repoKey`はホストが会話の作業ディレクトリから求めた値。 */
export interface ReferenceTarget {
  provider: ReferenceProvider;
  threadId: string;
  repoKey?: string | undefined;
}

export type ReferenceDenial = McRemovedCitation['reason'];

/** 資料を`target`の会話で今使えるか。使えなければ理由。 */
export function referenceDenial(
  ref: Pick<McSharedReference, 'allowed' | 'expiresAt' | 'revokedAt'>,
  target: ReferenceTarget,
  now: number,
): ReferenceDenial | undefined {
  if (ref.revokedAt !== undefined) return 'revoked';
  if (!(now < ref.expiresAt)) return 'expired';
  const allowed = ref.allowed.some((a) =>
    a.kind === 'project'
      ? target.repoKey !== undefined && a.repoKey === target.repoKey
      : a.provider === target.provider && a.threadId === target.threadId,
  );
  return allowed ? undefined : 'notAllowed';
}

/** 引用の境界行（開き）。 */
const OPEN_LINE = /^\[\[ref:([A-Za-z0-9-]{1,100})@([1-9][0-9]{0,8})\]\](?: (.*))?$/u;
/** 引用の境界行（閉じ）。 */
const CLOSE_LINE = /^\[\[\/ref:([A-Za-z0-9-]{1,100})\]\]$/u;
/** 境界行に見える行（崩れた境界行を見つけるため、前後の空白も許す）。 */
const MARKER_LIKE = /^\s*\[\[\/?ref:/u;

/**
 * 境界行に見える行（崩れたものも含めて）があるか。下書きに無ければ送信前の照合を省ける。
 * 資料の本文には入れさせない（引用の範囲が崩れるため）。
 */
export function hasCitationMarker(text: string): boolean {
  return text
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .some((line) => MARKER_LIKE.test(line));
}

/**
 * 値の中の文字列（入れ子の配列・オブジェクトも見る）に境界行があるか。質問への回答など、
 * 指示欄を通らずに自由記述を運ぶ操作で引用を断るのに使う。
 */
export function containsCitationMarker(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return hasCitationMarker(value);
  if (depth > 8 || typeof value !== 'object' || value === null) return false;
  const items: unknown[] = Array.isArray(value) ? value : Object.values(value);
  return items.some((v) => containsCitationMarker(v, depth + 1));
}

/** 送信時に境界行を置き換えた見出し・区切りの行に見える行（資料の本文での偽装を防ぐ）。 */
const DELIMITER_LIKE = /^\s*---\s*参照資料/u;

/**
 * 資料の本文に入れさせない行（境界行と、送信時の見出し・区切りの行に見えるもの）があるか。
 * 本文の中で引用を閉じたように見せ、後ろの文を利用者の指示に見せかけるのを防ぐ。
 */
export function hasReservedLine(text: string): boolean {
  return text
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .some((line) => MARKER_LIKE.test(line) || DELIMITER_LIKE.test(line));
}

/** 本文に入れさせない行を、意味を変えずに無害な形へ崩す（handoffの取り込み用）。 */
export function neutralizeReservedLine(line: string): string {
  if (MARKER_LIKE.test(line)) return line.replace('[[', '[ [');
  if (DELIMITER_LIKE.test(line)) return line.replace('---', '- --');
  return line;
}

export type ShareResult =
  | { ok: true; citation: string; source: string; revoked: false }
  | { ok: false; reason: 'stale' }
  | { ok: false; reason: ReferenceDenial; revoked: boolean };

/**
 * 挿入する引用を組み立てる（成果物`shareReference`）。資料を一覧で見た時の版と今の版が
 * 違えば挿入しない。共有先・期限・取消をここでも照合する。
 */
export function shareReference(
  ref: McSharedReference,
  revision: number,
  target: ReferenceTarget,
  now: number,
): ShareResult {
  if (ref.revision !== revision) return { ok: false, reason: 'stale' };
  const denial = referenceDenial(ref, target, now);
  if (denial !== undefined) return { ok: false, reason: denial, revoked: denial === 'revoked' };
  const title = ref.title.replace(/\s+/gu, ' ');
  const body = ref.body.endsWith('\n') ? ref.body : `${ref.body}\n`;
  return {
    ok: true,
    citation: `[[ref:${ref.id}@${String(ref.revision)}]] ${title}\n${body}[[/ref:${ref.id}]]\n`,
    source: ref.source.label,
    revoked: false,
  };
}

/** 下書きの中の引用1件。行番号は0始まりで、`close`は閉じの行。 */
interface CitationSpan {
  id: string;
  revision: number;
  open: number;
  close: number;
}

/** 境界行を読む。崩れていれば理由の文。 */
function parseSpans(lines: readonly string[]): CitationSpan[] | string {
  const spans: CitationSpan[] = [];
  let current: { id: string; revision: number; open: number } | undefined;
  for (const [i, line] of lines.entries()) {
    if (!MARKER_LIKE.test(line)) continue;
    const open = OPEN_LINE.exec(line);
    if (open) {
      if (current) return '引用の中に別の引用の始まりがあります';
      current = { id: open[1] ?? '', revision: Number(open[2]), open: i };
      continue;
    }
    const close = CLOSE_LINE.exec(line);
    if (!close) return `引用の境界の行が崩れています（${String(i + 1)}行目）`;
    if (!current) return '始まりの無い引用の終わりがあります';
    if (close[1] !== current.id) return '引用の始まりと終わりのidが合いません';
    spans.push({ ...current, close: i });
    current = undefined;
  }
  if (current) return '終わりの無い引用があります';
  return spans;
}

/** 送信に使った引用（資料のidと、引用に入っていた版）。 */
export interface UsedCitation {
  id: string;
  revision: number;
}

export type CitationCheck =
  | { kind: 'none' }
  | { kind: 'ok'; text: string; used: UsedCitation[] }
  | { kind: 'stripped'; draft: string; removed: McRemovedCitation[] }
  | { kind: 'broken'; error: string };

/**
 * 送信直前の照合。`lookup`は保存中の資料をidで引く（無ければ削除済み）。
 * - 境界行が無い: `none`（そのまま送る）
 * - 境界行が崩れている: `broken`（送らない）
 * - 使えない引用がある: `stripped`（送らない。その引用を境界ごと除いた下書きを返す）
 * - すべて使える: `ok`（境界行を見出しと区切りの行に置き換えた本文を送る）
 */
export function applyCitations(
  text: string,
  lookup: (id: string) => McSharedReference | undefined,
  target: ReferenceTarget,
  now: number,
): CitationCheck {
  if (!hasCitationMarker(text)) return { kind: 'none' };
  const lines = text.replace(/\r\n?/gu, '\n').split('\n');
  const spans = parseSpans(lines);
  if (typeof spans === 'string') return { kind: 'broken', error: spans };
  const removed: McRemovedCitation[] = [];
  const drop = new Set<number>();
  for (const span of spans) {
    const ref = lookup(span.id);
    const reason: ReferenceDenial | undefined =
      ref === undefined
        ? 'missing'
        : (referenceDenial(ref, target, now) ??
          (ref.revision !== span.revision ? 'stale' : undefined));
    if (reason === undefined) continue;
    const marker = OPEN_LINE.exec(lines[span.open] ?? '');
    removed.push({ id: span.id, title: ref?.title ?? marker?.[3] ?? span.id, reason });
    for (let i = span.open; i <= span.close; i++) drop.add(i);
  }
  if (removed.length > 0) {
    return { kind: 'stripped', draft: lines.filter((_, i) => !drop.has(i)).join('\n'), removed };
  }
  const out = [...lines];
  for (const span of spans) {
    // 使える引用だけが残っているので必ず引ける
    const ref = lookup(span.id);
    if (ref === undefined) continue;
    out[span.open] =
      `--- 参照資料「${ref.title}」（出典: ${ref.source.label}、版${String(span.revision)}） ---`;
    out[span.close] = '--- 参照資料ここまで ---';
  }
  return {
    kind: 'ok',
    text: out.join('\n'),
    used: spans.map(({ id, revision }) => ({ id, revision })),
  };
}

/** 外した引用の説明（1行）。 */
export function describeRemoved(removed: readonly McRemovedCitation[]): string {
  const reasonText: Record<ReferenceDenial, string> = {
    revoked: '共有が取り消された',
    expired: '期限が切れた',
    notAllowed: 'この会話に共有されていない',
    missing: '削除された',
    stale: '挿入した後に保存し直された',
  };
  const items = removed.map((r) => `「${r.title}」（${reasonText[r.reason]}）`).join('、');
  return `送信を止め、使えない引用を下書きから外しました: ${items}。残りを確かめてから送ってください`;
}

/** 照合先の会話か参照資料の保存先が見つからず、断るときの文。 */
export const CITATION_UNCHECKED_ERROR = '引用を確かめられないため送りませんでした';

/** 引用を照合できない送信口で断るときの文。 */
export const CITATION_ELSEWHERE_ERROR =
  '参照資料の引用を含む本文は、Mission Controlの指示欄から送ってください（共有先と期限をそこで確かめます）';
