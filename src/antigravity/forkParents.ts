/**
 * 拡張機能の外で作られたAntigravityの分岐の親（Issue #2721）。
 *
 * agyは会話ごとのDB（`<HOME>/.gemini/antigravity-cli/conversations/<会話ID>.db`、SQLite）の
 * `parent_references`表に、分岐元の会話IDを残す。`data`列はprotobufで、6番目の項目が親の
 * 会話ID、5番目の項目が関係の種類（分岐は`2`）。分岐を重ねた会話には先祖の分も並び、`idx`が
 * 最大の行が直接の親（agy 1.6.3で確認）。
 *
 * ローカルのモデルの会話は隔離HOMEで動くので、DBの置き場所が会話ごとに違う。
 *
 * 公開された形式ではないので、読むだけにし、想定と違う行からは親を決めない。「親が無い」と
 * 「読めなかった」は分けて返す。
 */
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { isValidSessionId } from '../view/sessionLinks';

/** `parent_references`の5番目の項目で、分岐を表す値。 */
const FORK_RELATION = 2;
const RELATION_FIELD = 5;
const PARENT_FIELD = 6;

export type ForkParentRead =
  | { kind: 'parent'; parent: string }
  /** 親の行が無い。 */
  | { kind: 'none' }
  /** 残っているのに読めないか、形が想定と違う。 */
  | { kind: 'unread' };

export interface ForkParents {
  /** 会話ID → 分岐元の会話ID。 */
  readonly parentOf: ReadonlyMap<string, string>;
  /** 1件でも読めなかったか。真なら、分岐が無いと言い切れない。 */
  readonly unread: boolean;
  /** 読む手段（`node:sqlite`）が無いVS Codeか。待っても読めるようにならない（Issue #2859）。 */
  readonly unsupported?: true;
}

interface SqliteModule {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean },
  ) => {
    prepare(sql: string): { all(...params: unknown[]): unknown[] };
    close(): void;
  };
}

export function agyConversationsDir(home = homedir()): string {
  return join(home, '.gemini', 'antigravity-cli', 'conversations');
}

/** 可変長整数を読む。途中で切れているか、安全な整数を超えれば`undefined`。 */
function readVarint(bytes: Uint8Array, start: number): { value: number; next: number } | undefined {
  let value = 0;
  let scale = 1;
  for (let at = start; at < bytes.length; at++) {
    const byte = bytes[at] ?? 0;
    value += (byte & 0x7f) * scale;
    if (!Number.isSafeInteger(value)) return undefined;
    if (byte < 0x80) return { value, next: at + 1 };
    scale *= 0x80;
  }
  return undefined;
}

/** `parent_references.data`から分岐元の会話IDを取る。分岐の行でないか、形が違えば`undefined`。 */
export function parseForkParent(data: Uint8Array): string | undefined {
  let relation: number | undefined;
  let parent: string | undefined;
  let at = 0;
  while (at < data.length) {
    const tag = readVarint(data, at);
    if (tag === undefined) return undefined;
    const field = Math.floor(tag.value / 8);
    const wire = tag.value % 8;
    if (wire === 1 || wire === 5) {
      at = tag.next + (wire === 1 ? 8 : 4);
      if (at > data.length) return undefined;
      continue;
    }
    if (wire !== 0 && wire !== 2) return undefined;
    const head = readVarint(data, tag.next);
    if (head === undefined) return undefined;
    if (wire === 0) {
      if (field === RELATION_FIELD) relation = head.value;
      at = head.next;
      continue;
    }
    const end = head.next + head.value;
    if (end > data.length) return undefined;
    if (field === PARENT_FIELD) parent = Buffer.from(data.subarray(head.next, end)).toString();
    at = end;
  }
  return relation === FORK_RELATION && parent !== undefined && isValidSessionId(parent)
    ? parent
    : undefined;
}

function readParentRow(sqlite: SqliteModule, path: string, id: string): ForkParentRead {
  let db: InstanceType<SqliteModule['DatabaseSync']> | undefined;
  try {
    db = new sqlite.DatabaseSync(path, { readOnly: true });
    const [row] = db
      .prepare('SELECT data FROM parent_references ORDER BY idx DESC LIMIT 1')
      .all() as { data?: unknown }[];
    if (row === undefined) return { kind: 'none' };
    const parent = row.data instanceof Uint8Array ? parseForkParent(row.data) : undefined;
    // 自分自身を親とする行は壊れている
    return parent === undefined || parent === id ? { kind: 'unread' } : { kind: 'parent', parent };
  } catch {
    return { kind: 'unread' };
  } finally {
    try {
      db?.close();
    } catch {
      // 閉じる失敗は結果に関係しない
    }
  }
}

/** 在るか。確かめられなければ`undefined`。 */
async function exists(path: string): Promise<boolean | undefined> {
  try {
    await access(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? false : undefined;
  }
}

/**
 * 会話の分岐元を、会話のDBから読む。`parentOf`は会話ID → 分岐元の会話ID。1件でも読めなければ
 * `unread`を立てる（分岐が無いと言い切れない）。見つけた分岐元も続けて読むので、渡した会話の
 * 先祖は、渡していないものも`parentOf`に入る。`dirOf`は会話のDBの置き場所で、分からなければ
 * `undefined`を返す。`node:sqlite`が無ければ、`unread`に加えて`unsupported`を立てる。
 */
export async function readForkParents(
  sessionIds: readonly string[],
  dirOf: (sessionId: string) => string | undefined = () => agyConversationsDir(),
): Promise<ForkParents> {
  const parentOf = new Map<string, string>();
  let unread = false;
  let sqlite: SqliteModule | undefined;
  const ids = new Set(sessionIds);
  // 見つけた分岐元を足しながら回る。同じIDは1回しか読まないので、循環していても終わる
  for (const id of ids) {
    if (!isValidSessionId(id)) continue;
    const dir = dirOf(id);
    if (dir === undefined) {
      unread = true;
      continue;
    }
    const path = join(dir, `${id}.db`);
    const found = await exists(path);
    if (found !== true) {
      // 会話だけが無いなら削除済み。置き場所ごと無いなら、場所が変わったかもしれない
      if (found === undefined || (await exists(dir)) !== true) unread = true;
      continue;
    }
    try {
      sqlite ??= (await import('node:sqlite')) as unknown as SqliteModule;
    } catch {
      // 古いNodeには無い（22.5で加わり、22.13より前は起動時の指定が要る）
      return { parentOf, unread: true, unsupported: true };
    }
    const read = readParentRow(sqlite, path, id);
    if (read.kind === 'parent') {
      parentOf.set(id, read.parent);
      ids.add(read.parent);
    }
    if (read.kind === 'unread') unread = true;
  }
  return { parentOf, unread };
}
