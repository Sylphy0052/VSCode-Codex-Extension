/**
 * 別ウィンドウ・webviewから届いた`CapabilitiesView`の読み取りと、表示前の無害化（Issue #2404）。
 *
 * `orchestrator/sanitize`が`os`を使うため、画面側（webview）が型を読み込む
 * `provider/capabilities.ts`とは分けて置く。拡張ホスト側だけが使う。
 */

import { maskForLog, stripControlChars } from '../orchestrator/sanitize';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import type {
  CapabilitiesView,
  CapabilityItem,
  CapabilityKind,
  CapabilityList,
  CapabilityPhase,
  CapabilityState,
} from './capabilities';

const KINDS: ReadonlySet<string> = new Set<CapabilityKind>([
  'skill',
  'mcpServer',
  'tool',
  'plugin',
]);
const STATES: ReadonlySet<string> = new Set<CapabilityState>([
  'available',
  'disabled',
  'pending',
  'failed',
  'unsupported',
]);

function readItem(raw: unknown): CapabilityItem | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const v = raw as Record<string, unknown>;
  if (
    typeof v['name'] !== 'string' ||
    typeof v['origin'] !== 'string' ||
    typeof v['kind'] !== 'string' ||
    !KINDS.has(v['kind']) ||
    typeof v['state'] !== 'string' ||
    !STATES.has(v['state'])
  ) {
    return undefined;
  }
  const base = {
    name: v['name'],
    origin: v['origin'],
    kind: v['kind'] as CapabilityKind,
    state: v['state'] as CapabilityState,
  };
  return typeof v['reason'] === 'string' ? { ...base, reason: v['reason'] } : base;
}

function readList(raw: unknown, phase: CapabilityPhase): CapabilityList | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const v = raw as Record<string, unknown>;
  if (v['ok'] === false) {
    return typeof v['reason'] === 'string' ? { ok: false, phase, reason: v['reason'] } : undefined;
  }
  if (v['ok'] !== true || !Array.isArray(v['items'])) return undefined;
  const items: CapabilityItem[] = [];
  let dropped = 0;
  for (const entry of v['items']) {
    const parsed = readItem(entry);
    if (parsed !== undefined) items.push(parsed);
    else dropped += 1;
  }
  const warnings = Array.isArray(v['warnings'])
    ? v['warnings'].filter((w): w is string => typeof w === 'string')
    : [];
  if (dropped > 0) {
    warnings.push(`形式が不正な項目を${dropped}件省きました`);
  }
  return { ok: true, phase, items, warnings };
}

/**
 * 別ウィンドウ・webviewから届いた値を`CapabilitiesView`として読む。壊れた項目は落として件数を
 * 警告へ足す。`capturedAt`が有限の正数でなければ全体を不正とする。読んだ値は表示前の無害化を通す。
 */
export function readCapabilitiesView(raw: unknown): CapabilitiesView | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const v = raw as Record<string, unknown>;
  const capturedAt = v['capturedAt'];
  if (typeof capturedAt !== 'number' || !Number.isFinite(capturedAt) || capturedAt <= 0) {
    return undefined;
  }
  const launch = readList(v['launch'], 'launch');
  const runtime = readList(v['runtime'], 'runtime');
  if (launch === undefined || runtime === undefined) return undefined;
  return sanitizeCapabilitiesView({ launch, runtime, capturedAt });
}

/** 名前・提供元の最大長。 */
const NAME_MAX_LENGTH = 200;
/** 理由・警告の最大長。 */
const REASON_MAX_LENGTH = 500;
/** 1つの一覧で表示する項目数の上限。 */
export const CAPABILITIES_MAX_ITEMS = 500;
const TRUNCATED_WARNING = `表示件数の上限（${CAPABILITIES_MAX_ITEMS}件）を超えたため、一部を省きました`;

/** 名前が空になった項目の表示名。 */
export const EMPTY_NAME_LABEL = '（名前なし）';

/**
 * 不可視文字・制御文字を先に落としてからマスクする。逆順だと、トークンの途中に挟んだ
 * 不可視文字でマスクをすり抜け、除去後に平文がつながってしまう。
 */
function cleanText(text: string, maxLength: number): string {
  return sanitizeInlineText(maskForLog(stripControlChars(text)), maxLength);
}

function cleanName(text: string): string {
  const cleaned = cleanText(text, NAME_MAX_LENGTH);
  return cleaned.trim() === '' ? EMPTY_NAME_LABEL : cleaned;
}

/** 失敗の理由など、1つの文字列を表示用に無害化する（トークン状の文字列を伏せ、1行にして切り詰める）。 */
export function sanitizeCapabilityReason(text: string): string {
  return cleanText(text, REASON_MAX_LENGTH);
}

function sanitizeList(list: CapabilityList): CapabilityList {
  if (!list.ok) {
    return { ...list, reason: cleanText(list.reason, REASON_MAX_LENGTH) };
  }
  const truncated =
    list.items.length > CAPABILITIES_MAX_ITEMS || list.warnings.length > CAPABILITIES_MAX_ITEMS;
  const items = list.items.slice(0, CAPABILITIES_MAX_ITEMS).map((i): CapabilityItem => {
    const base = {
      name: cleanName(i.name),
      origin: cleanText(i.origin, NAME_MAX_LENGTH),
      kind: i.kind,
      state: i.state,
    };
    return i.reason === undefined
      ? base
      : { ...base, reason: cleanText(i.reason, REASON_MAX_LENGTH) };
  });
  const warnings = list.warnings
    .slice(0, CAPABILITIES_MAX_ITEMS)
    .map((w) => cleanText(w, REASON_MAX_LENGTH));
  if (truncated) warnings.push(TRUNCATED_WARNING);
  return { ok: true, phase: list.phase, items, warnings };
}

/**
 * 画面へ渡す前の無害化。名前・提供元・理由・警告にトークン状の文字列のマスクと1行化を掛け、
 * 項目数に上限を設ける。外部のCLI・MCPサーバーが返す文字列をそのまま表示しないための最後の砦。
 */
export function sanitizeCapabilitiesView(view: CapabilitiesView): CapabilitiesView {
  return {
    launch: sanitizeList(view.launch),
    runtime: sanitizeList(view.runtime),
    capturedAt: view.capturedAt,
  };
}
