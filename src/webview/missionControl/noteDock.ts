/**
 * ブラウザー版Mission ControlのNoteDock欄（Issue #2519）の要求と応答。取り寄せはWebUIのサーバーが
 * NoteDockのAPIから行い、画面は`webapp/public/mc-shim.js`経由で結果だけを受け取る。
 * 応答は外部由来なので、ここで形を確かめてから画面へ渡す。
 */

export type NoteDockRequest =
  | { kind: 'config' }
  | { kind: 'list'; project: number | null; query: string }
  | { kind: 'item'; id: number };

/** `mc-shim.js`の`__missionControlNoteDock`が返す形。`data`はサーバーの応答そのまま */
export type NoteDockRaw = { ok: true; data: unknown } | { ok: false; error: string };

export interface NoteDockConfig {
  enabled: boolean;
  /** 表示名とプロジェクトID。表示名の順に並べる */
  projects: { name: string; id: number }[];
}

export interface NoteDockSummary {
  id: number;
  title: string;
  project: string;
  /** ISO 8601 */
  updated: string;
  /** NoteDockの画面でノートを開くURL（http/httpsだけ） */
  url: string | undefined;
}

export interface NoteDockListing {
  items: NoteDockSummary[];
  guest: boolean;
  limit: number;
}

export interface NoteDockNote extends NoteDockSummary {
  body: string;
  truncated: boolean;
}

/** 成功なら値、失敗なら画面に出す文言 */
export type NoteDockResult<T> = { ok: true; value: T } | { ok: false; error: string };

const FORMAT_ERROR = 'NoteDockの応答の形式を確認してください';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function webUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function summary(value: unknown): NoteDockSummary | undefined {
  if (
    !isRecord(value) ||
    !isId(value.id) ||
    typeof value.title !== 'string' ||
    typeof value.updated !== 'string'
  ) {
    return undefined;
  }
  return {
    id: value.id,
    title: value.title,
    project: typeof value.project === 'string' ? value.project : '',
    updated: value.updated,
    url: webUrl(value.url),
  };
}

/** サーバーが`{ error }`で返した失敗。無ければundefined */
function serverError(data: unknown): string | undefined {
  return isRecord(data) && typeof data.error === 'string' ? data.error : undefined;
}

function settle<T>(raw: NoteDockRaw, parse: (data: unknown) => T | undefined): NoteDockResult<T> {
  if (!raw.ok) {
    return { ok: false, error: raw.error };
  }
  const error = serverError(raw.data);
  if (error !== undefined) {
    return { ok: false, error };
  }
  const value = parse(raw.data);
  return value === undefined ? { ok: false, error: FORMAT_ERROR } : { ok: true, value };
}

export function parseNoteDockConfig(raw: NoteDockRaw): NoteDockResult<NoteDockConfig> {
  return settle(raw, (data) => {
    if (!isRecord(data) || typeof data.enabled !== 'boolean' || !isRecord(data.projects)) {
      return undefined;
    }
    const projects = Object.entries(data.projects)
      .filter((entry): entry is [string, number] => isId(entry[1]))
      .map(([name, id]) => ({ name, id }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { enabled: data.enabled, projects };
  });
}

export function parseNoteDockListing(raw: NoteDockRaw): NoteDockResult<NoteDockListing> {
  return settle(raw, (data) => {
    if (!isRecord(data) || !Array.isArray(data.items)) {
      return undefined;
    }
    const items = data.items.map(summary);
    if (items.some((item) => item === undefined)) {
      return undefined;
    }
    return {
      items: items as NoteDockSummary[],
      guest: data.guest === true,
      limit: isId(data.limit) ? data.limit : items.length,
    };
  });
}

export function parseNoteDockNote(raw: NoteDockRaw): NoteDockResult<NoteDockNote> {
  return settle(raw, (data) => {
    const head = summary(data);
    if (head === undefined || !isRecord(data) || typeof data.body !== 'string') {
      return undefined;
    }
    return { ...head, body: data.body, truncated: data.truncated === true };
  });
}
