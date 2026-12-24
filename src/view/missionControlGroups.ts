import { randomUUID } from 'node:crypto';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import type {
  McHistoryItem,
  McSessionGroup,
  McSessionGroupInput,
} from '../webview/missionControl/protocol';

/**
 * 会話のグループ（Issue #2398）の保存。globalStateの1キーに、版付きで「グループのid・名前・
 * 会話の参照の順序」だけを持つ。参照はピン留め（`pinKeyFor`）と同じ`<provider>:<会話ID>`で、
 * 題名などの写しは持たない。表示のたびにwebviewが履歴の一覧と突き合わせる。
 *
 * 保存のたびにグループの版（`revision`）を1つ増やし、編集・削除は始めた時の版と照合する。
 * 別の画面（VS Codeとブラウザー版など）で先に保存されていたら書かずに、保存されている方を返す。
 *
 * グループを消しても、保存したグループが消えるだけで、履歴やCLIの会話には触れない。
 * webviewから届いた値も、globalStateから読んだ値も信頼しない。どちらも形・長さを確かめる。
 * vscodeに依らない。
 */

export const GROUPS_STATE_KEY = 'agent.missionControl.sessionGroups';
/** 保存の形の版。これより新しい版の値は読めないので、書き換えずに断る。 */
export const GROUPS_FORMAT_VERSION = 1;
/** 読むときに捨てた要素を含む、書き換える前の値の退避先。 */
export const GROUPS_DROPPED_KEY = `${GROUPS_STATE_KEY}.dropped`;
const MAX_DROPPED_BACKUPS = 3;
/** 退避する1件の大きさ（JSONの文字数）の上限。超えたら中身を残さず、大きさだけを記録する。 */
const MAX_DROPPED_CHARS = 200_000;
export const MAX_GROUPS = 200;
export const MAX_GROUP_REFS = 500;
export const GROUP_NAME_MAX = 100;
export const GROUP_REF_MAX = 300;
const ID_MAX = 100;

// 履歴の一覧のproviderと同じ集合。型から外れると型チェックで気づける
const PROVIDER_KEYS: Record<McHistoryItem['provider'], true> = {
  claude: true,
  codex: true,
  antigravity: true,
};
const PROVIDERS: ReadonlySet<string> = new Set(Object.keys(PROVIDER_KEYS));

/** 履歴の一覧の行を指す参照（`<provider>:<会話ID>`）。webviewの`historyRef`と同じ形。 */
export function groupRefOf(item: Pick<McHistoryItem, 'provider' | 'threadId'>): string {
  return `${item.provider}:${item.threadId}`;
}

const ANTIGRAVITY_REF = 'antigravity:';
/** Antigravityの会話への参照なら、その会話ID。 */
export function antigravityIdOf(ref: string): string | undefined {
  return ref.startsWith(ANTIGRAVITY_REF) ? ref.slice(ANTIGRAVITY_REF.length) : undefined;
}

export interface GroupState {
  groups: McSessionGroup[];
  /** 新しい版の拡張が保存した値で、この版では読めない。書き換えない。 */
  newer?: true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= ID_MAX;
}

/** 会話の参照（`<provider>:<会話ID>`）として使えるか。 */
export function isGroupRef(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > GROUP_REF_MAX) return false;
  const colon = value.indexOf(':');
  if (colon <= 0 || colon === value.length - 1) return false;
  // 改行などの制御文字は受けない（キーなので置き換えずに断る）
  if (/\p{Cc}/u.test(value)) return false;
  return PROVIDERS.has(value.slice(0, colon));
}

/** 名前を1行にして長さを制限する。空なら`undefined`。 */
function cleanName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = sanitizeInlineText(value.replace(/\s+/gu, ' ').trim(), GROUP_NAME_MAX)
    .replace(/\s+/gu, ' ')
    .trim();
  return cleaned === '' ? undefined : cleaned;
}

/** 参照の配列を確かめる。重複は先に出た方を残す。不正な要素があれば`undefined`。 */
function cleanRefs(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_GROUP_REFS) return undefined;
  const refs: string[] = [];
  for (const ref of value) {
    if (!isGroupRef(ref)) return undefined;
    if (!refs.includes(ref)) refs.push(ref);
  }
  return refs;
}

/** webviewから届いた作成・編集の入力を確かめる。不正なら理由の文を返す。 */
export function parseGroupInput(raw: unknown): McSessionGroupInput | string {
  if (!isRecord(raw)) return 'グループの内容が不正です';
  const name = cleanName(raw.name);
  if (name === undefined) return 'グループの名前を入れてください';
  const refs = cleanRefs(raw.refs);
  if (refs === undefined) {
    return `会話の参照が不正です（1グループ${String(MAX_GROUP_REFS)}件まで）`;
  }
  const { id, revision } = raw;
  if (id !== undefined && !validId(id)) return 'グループのidが不正です';
  if (id !== undefined && !isRevision(revision)) return 'グループの版が不正です';
  return id === undefined ? { name, refs } : { id, revision: revision as number, name, refs };
}

/** 保存済みの1件を確かめる。壊れていれば`undefined`（捨てる）。不正な参照だけは外す。 */
function normalizeGroup(raw: unknown): McSessionGroup | undefined {
  if (!isRecord(raw) || !validId(raw.id) || !isRevision(raw.revision)) return undefined;
  const name = cleanName(raw.name);
  if (name === undefined || !Array.isArray(raw.refs)) return undefined;
  const refs: string[] = [];
  for (const ref of raw.refs.slice(0, MAX_GROUP_REFS)) {
    if (isGroupRef(ref) && !refs.includes(ref)) refs.push(ref);
  }
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;
  return { id: raw.id, name, refs, revision: raw.revision, updatedAt };
}

/** globalStateの値を読む。壊れた要素・idの重複は捨てる。 */
export function readGroupState(raw: unknown): GroupState {
  if (!isRecord(raw)) return { groups: [] };
  if (typeof raw.version === 'number' && raw.version > GROUPS_FORMAT_VERSION) {
    return { groups: [], newer: true };
  }
  if (!Array.isArray(raw.groups)) return { groups: [] };
  const seen = new Set<string>();
  const groups: McSessionGroup[] = [];
  for (const item of raw.groups.slice(0, MAX_GROUPS)) {
    const group = normalizeGroup(item);
    if (group === undefined || seen.has(group.id)) continue;
    seen.add(group.id);
    groups.push(group);
  }
  return { groups };
}

/** `readGroupState`が`raw`の一部を捨てたか（壊れた要素・idの重複・不正な参照・上限超え）。 */
function dropsOnRead(raw: unknown, state: GroupState): boolean {
  if (raw === undefined) return false;
  if (!isRecord(raw) || !Array.isArray(raw.groups)) return true;
  if (raw.groups.length !== state.groups.length) return true;
  return raw.groups.some((item, i) => {
    const refs = isRecord(item) && Array.isArray(item.refs) ? item.refs : [];
    return refs.length !== state.groups[i]?.refs.length;
  });
}

/**
 * 保存・削除の結果。版が合わなかったときは`conflict`に保存されている方（消えていれば
 * `null`）を入れる。
 */
export type GroupChange =
  | { ok: true; state: GroupState; saved?: McSessionGroup }
  | { ok: false; error: string }
  | { ok: false; conflict: McSessionGroup | null };

/**
 * グループを作る・編集する（`editGroup`）。新しく足す参照（編集前のグループに無いもの）は
 * `canAdd`が認めたものだけを受ける。編集前からある参照は、履歴の一覧から消えていても残せる
 * （利用不可として残す）。
 */
export function saveGroup(
  state: GroupState,
  input: McSessionGroupInput,
  canAdd: (ref: string) => boolean,
  now: number,
): GroupChange {
  const current = input.id === undefined ? undefined : state.groups.find((g) => g.id === input.id);
  if (input.id !== undefined && (current === undefined || current.revision !== input.revision)) {
    return { ok: false, conflict: current ?? null };
  }
  const added = input.refs.filter((ref) => !(current?.refs.includes(ref) ?? false));
  if (added.some((ref) => !canAdd(ref))) {
    return {
      ok: false,
      error: '履歴の一覧に無い会話はグループへ足せません。履歴を開き直してください',
    };
  }
  if (current === undefined && state.groups.length >= MAX_GROUPS) {
    return { ok: false, error: `グループは${String(MAX_GROUPS)}件までです` };
  }
  const saved: McSessionGroup = {
    id: current?.id ?? randomUUID(),
    name: input.name,
    refs: [...input.refs],
    revision: (current?.revision ?? 0) + 1,
    updatedAt: now,
  };
  const groups =
    current === undefined
      ? [...state.groups, saved]
      : state.groups.map((g) => (g.id === saved.id ? saved : g));
  return { ok: true, state: { groups }, saved };
}

/** グループを消す。履歴やCLIの会話には触れない。 */
export function deleteGroup(state: GroupState, id: unknown, revision: unknown): GroupChange {
  if (!validId(id) || !isRevision(revision))
    return { ok: false, error: 'グループの指定が不正です' };
  const current = state.groups.find((g) => g.id === id);
  if (current === undefined || current.revision !== revision) {
    return { ok: false, conflict: current ?? null };
  }
  return { ok: true, state: { groups: state.groups.filter((g) => g.id !== id) } };
}

export interface GroupMemento {
  get(key: string): unknown;
  update(key: string, value: unknown): Thenable<void>;
}

export class SessionGroupStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly memento: GroupMemento,
    private readonly now: () => number = Date.now,
  ) {}

  list(): McSessionGroup[] {
    return readGroupState(this.memento.get(GROUPS_STATE_KEY)).groups;
  }

  /** 新しい版の拡張が保存した値で、この版では読めないか。一覧が空に見えるのを断るのに使う。 */
  isNewer(): boolean {
    return readGroupState(this.memento.get(GROUPS_STATE_KEY)).newer === true;
  }

  save(input: McSessionGroupInput, canAdd: (ref: string) => boolean): Promise<GroupChange> {
    return this.change((state) => saveGroup(state, input, canAdd, this.now()));
  }

  remove(id: unknown, revision: unknown): Promise<GroupChange> {
    return this.change((state) => deleteGroup(state, id, revision));
  }

  private change(apply: (state: GroupState) => GroupChange): Promise<GroupChange> {
    const next = this.queue.then(async (): Promise<GroupChange> => {
      const raw = this.memento.get(GROUPS_STATE_KEY);
      const state = readGroupState(raw);
      if (state.newer === true) {
        return {
          ok: false,
          error: '新しい版の拡張で保存されたグループのため、この版では変更できません',
        };
      }
      const result = apply(state);
      if (!result.ok) return result;
      try {
        // 読むときに捨てた要素は、書き戻すと戻せなくなるので元の値を別のキーへ残してから書く
        if (dropsOnRead(raw, state)) {
          const previous = this.memento.get(GROUPS_DROPPED_KEY);
          const backups: unknown[] = Array.isArray(previous) ? previous : [];
          const text = JSON.stringify(raw) ?? '';
          const entry =
            text.length > MAX_DROPPED_CHARS ? { tooLarge: true, chars: text.length } : raw;
          // 本体の書き込みに失敗して再試行したとき、同じ値で古い退避を押し出さない。大きすぎる
          // 値は文字数だけで比べるので、同じ長さの別の値は1件にまとまる（中身は残せないため許す）
          const last = backups.at(-1);
          if (last === undefined || JSON.stringify(last) !== JSON.stringify(entry)) {
            await this.memento.update(
              GROUPS_DROPPED_KEY,
              [...backups, entry].slice(-MAX_DROPPED_BACKUPS),
            );
          }
        }
        await this.memento.update(GROUPS_STATE_KEY, {
          version: GROUPS_FORMAT_VERSION,
          groups: result.state.groups,
        });
      } catch {
        return { ok: false, error: 'グループを保存できませんでした' };
      }
      return result;
    });
    this.queue = next.catch(() => undefined);
    return next;
  }
}
