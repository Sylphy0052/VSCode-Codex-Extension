import type { McChildRef, McTurn } from './protocol';

/**
 * 親の会話から、子（subagent）ごとの活動履歴をまとめる純関数（Issue #2424）。
 *
 * 読み込み済みのやり取りだけを材料にし、子ごとの取得操作は足さない。読み込んでいない範囲は
 * `missing`で示し、状態や中身を推測で補わない。外部由来の子IDは、CLI（`provider`）と
 * 会話のkeyと組にして扱い、別の会話・別のCLIの同じIDと混ざらないようにする。
 */

export type ChildStatus = NonNullable<McChildRef['status']>;

/** 1つの会話から読み込んだやり取り。`start`は`turns[0]`が会話の何件目か。 */
export interface ChildSource {
  provider: string;
  /** 会話のkey。別の会話の同じ子IDと混ぜないための区切り。 */
  key: string;
  turns: readonly McTurn[];
  start?: number | undefined;
}

/** 子の参照。CLI・会話key・子IDの3つで一意に決まる。 */
export interface ChildRef {
  provider: string;
  key: string;
  id: string;
}

export interface ChildEvent {
  eventId: string;
  /** `source.turns`の中の位置。会話画面で該当のやり取りへ移るのに使う。 */
  index: number;
  title: string;
  /** 子を起動した親側の項目か。 */
  root: boolean;
  status: ChildStatus | undefined;
}

export interface ChildSummary {
  ref: ChildRef;
  status: ChildStatus;
  /** 最新の操作の見出し（1行）。 */
  latest: string;
  eventCount: number;
  /** 古いやり取りを読み込んでおらず、子の履歴が欠けているかもしれない。 */
  missing: boolean;
}

export interface ChildActivity {
  status: ChildStatus;
  events: ChildEvent[];
  /** 子を起動した親側の項目の位置。読み込んだ範囲に無ければ`undefined`。 */
  sourceTurn: number | undefined;
  missing: boolean;
}

const TITLE_MAX = 200;

/** 外部由来の見出しを1行にする。改行・制御文字を空白へ寄せ、長さを切る。 */
function oneLine(text: string | undefined): string {
  const flat = (text ?? '').replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim();
  return flat.length > TITLE_MAX ? `${flat.slice(0, TITLE_MAX)}…` : flat;
}

function isTerminal(status: ChildStatus | undefined): boolean {
  return status === 'completed' || status === 'stopped';
}

/**
 * 会話の先頭まで読めていないか。同じウィンドウの経路は範囲を必ず付けるので、先頭まで読めていれば`start`は0。
 * 範囲が捨てられて`start`が無いときは位置が分からず、先頭まで読めた保証が無いので未取得とみなす。
 */
function isMissing(source: ChildSource): boolean {
  return source.start === undefined || source.start > 0;
}

/** 1つの会話の中で、指定した子に属するイベントを時系列に集める。eventIdで重複を除く。 */
function collect(source: ChildSource, childId: string): ChildEvent[] {
  const events: ChildEvent[] = [];
  const position = new Map<string, number>();
  source.turns.forEach((turn, index) => {
    for (const child of turn.children ?? []) {
      if (child.id !== childId) {
        continue;
      }
      const event: ChildEvent = {
        eventId: child.eventId,
        index,
        title: oneLine(turn.title),
        root: child.root === true,
        status: child.status,
      };
      const seen = position.get(child.eventId);
      if (seen === undefined) {
        position.set(child.eventId, events.length);
        events.push(event);
        continue;
      }
      // 再送で同じイベントが重なったら二重にせず、終了状態を持つ方を残す
      const prior = events[seen];
      if (prior !== undefined && isTerminal(event.status) && !isTerminal(prior.status)) {
        events[seen] = { ...event, index: prior.index };
      }
    }
  });
  return events;
}

function statusOf(events: readonly ChildEvent[]): ChildStatus {
  const roots = events.filter((e) => e.root && e.status !== undefined);
  return roots[roots.length - 1]?.status ?? 'unknown';
}

/** 読み込み済みのやり取りに現れる子を、現れた順に一覧にする。 */
export function listChildren(sources: readonly ChildSource[]): ChildSummary[] {
  const refs: ChildRef[] = [];
  // 重複判定はprovider・key・idを連結せず、入れ子のMapで行う（区切り文字の衝突を避ける）
  const seen = new Map<string, Map<string, Set<string>>>();
  for (const source of sources) {
    for (const turn of source.turns) {
      for (const child of turn.children ?? []) {
        const byKey = seen.get(source.provider) ?? new Map<string, Set<string>>();
        seen.set(source.provider, byKey);
        const ids = byKey.get(source.key) ?? new Set<string>();
        byKey.set(source.key, ids);
        if (!ids.has(child.id)) {
          ids.add(child.id);
          refs.push({ provider: source.provider, key: source.key, id: child.id });
        }
      }
    }
  }
  return refs.flatMap((ref) => {
    const source = sources.find((s) => s.provider === ref.provider && s.key === ref.key);
    if (source === undefined) {
      return [];
    }
    const events = collect(source, ref.id);
    return [
      {
        ref,
        status: statusOf(events),
        latest: events[events.length - 1]?.title ?? '',
        eventCount: events.length,
        missing: isMissing(source),
      },
    ];
  });
}

/**
 * 子1つの活動を時系列で返す。`afterEventId`を渡すと、そのイベントより後だけを返す。
 * その`eventId`が読み込んだ範囲に無いときは全件を返し、`missing`を立てる。
 */
export function childActivity(
  sources: readonly ChildSource[],
  ref: ChildRef,
  afterEventId?: string,
): ChildActivity {
  const source = sources.find((s) => s.provider === ref.provider && s.key === ref.key);
  if (source === undefined) {
    return { status: 'unknown', events: [], sourceTurn: undefined, missing: true };
  }
  const all = collect(source, ref.id);
  let missing = isMissing(source);
  let events = all;
  if (afterEventId !== undefined) {
    const at = all.findIndex((e) => e.eventId === afterEventId);
    if (at === -1) {
      missing = true;
    } else {
      events = all.slice(at + 1);
    }
  }
  return {
    status: statusOf(all),
    events,
    sourceTurn: all.find((e) => e.root)?.index,
    missing,
  };
}
