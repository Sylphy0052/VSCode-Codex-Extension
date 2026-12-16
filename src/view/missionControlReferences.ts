import { randomUUID } from 'node:crypto';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import {
  hasReservedLine,
  neutralizeReservedLine,
  referenceDenial,
  type ReferenceTarget,
  type UsedCitation,
} from '../provider/sharedReferences';
import type {
  McAllowedRef,
  McReferenceInput,
  McReferenceSource,
  McReferenceUse,
  McSharedReference,
} from '../webview/missionControl/protocol';
import { templateRepoKey, type TemplateMemento } from './missionControlTemplates';

/**
 * 複数の会話で使い回す参照資料（Issue #2416）の保存。globalStateの1キーに配列で持つ。
 *
 * 資料は利用者が明示して作ったものだけ。本文・出典・共有先（プロジェクトか会話）・期限を
 * 持ち、共有の取消は戻せない（作り直す）。保存のたびに版を1つ増やし、編集・取消・削除は
 * 始めた時の版と照合する。
 *
 * webviewから届いた値も、globalStateから読んだ値も信頼しない。どちらも形・長さを確かめる。
 * vscodeに依らない。
 */

export const REFERENCES_STATE_KEY = 'agent.missionControl.sharedReferences';
/** 読むときに捨てた要素を含む、書き換える前の値の退避先。 */
export const REFERENCES_DROPPED_KEY = `${REFERENCES_STATE_KEY}.dropped`;
const MAX_DROPPED_BACKUPS = 3;
export const MAX_REFERENCES = 200;
export const MAX_ALLOWED_REFS = 50;
export const MAX_REFERENCE_USES = 20;
export const REFERENCE_TITLE_MAX = 100;
export const REFERENCE_BODY_MAX = 20_000;
export const REFERENCE_SOURCE_MAX = 200;
/** 保存する文字数（タイトルと本文の合計）の上限。globalStateを毎回まるごと書き直すため。 */
export const MAX_REFERENCE_TOTAL_CHARS = 1_000_000;
/** 期限の上限（今から）。無期限の共有は作らない。 */
export const MAX_REFERENCE_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;
const THREAD_ID_MAX = 200;
const ID_PATTERN = /^[A-Za-z0-9-]{1,100}$/u;

export interface ReferenceState {
  references: McSharedReference[];
}

const BODY_STRIP_PATTERN = /[^\P{Cc}\n\t]|[‪-‮⁦-⁩]/gu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isProvider(value: unknown): value is McReferenceUse['provider'] {
  return value === 'claude' || value === 'codex' || value === 'antigravity';
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function validThreadId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== '' &&
    value.length <= THREAD_ID_MAX &&
    !/\p{Cc}/u.test(value)
  );
}

/** 1行にして長さを制限する。空なら`undefined`。 */
function cleanLine(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = sanitizeInlineText(value.replace(/\s+/gu, ' ').trim(), max)
    .replace(/\s+/gu, ' ')
    .trim();
  return cleaned === '' ? undefined : cleaned;
}

/** 本文の改行を`\n`へそろえ、制御文字を外す。空白だけ・長すぎ・境界行入りは`undefined`。 */
function cleanBody(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const body = value.replace(/\r\n?/gu, '\n').replace(BODY_STRIP_PATTERN, '');
  if (body.trim() === '' || body.length > REFERENCE_BODY_MAX) return undefined;
  return body;
}

function parseSource(raw: unknown): McReferenceSource | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.kind !== 'manual' && raw.kind !== 'handoff') return undefined;
  const label = cleanLine(raw.label, REFERENCE_SOURCE_MAX);
  return label === undefined ? undefined : { kind: raw.kind, label };
}

function parseAllowedRef(raw: unknown): McAllowedRef | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.kind === 'project') {
    const repoKey = templateRepoKey(raw.repoKey);
    return repoKey === undefined ? undefined : { kind: 'project', repoKey };
  }
  if (raw.kind === 'conversation' && isProvider(raw.provider) && validThreadId(raw.threadId)) {
    return { kind: 'conversation', provider: raw.provider, threadId: raw.threadId };
  }
  return undefined;
}

function allowedKey(a: McAllowedRef): string {
  return a.kind === 'project' ? `p\0${a.repoKey}` : `c\0${a.provider}\0${a.threadId}`;
}

/** 共有先の一覧。壊れた要素と重複は捨てる。`undefined`は配列でないとき。 */
function parseAllowed(raw: unknown): McAllowedRef[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const list: McAllowedRef[] = [];
  for (const item of raw) {
    const ref = parseAllowedRef(item);
    if (ref === undefined || seen.has(allowedKey(ref))) continue;
    seen.add(allowedKey(ref));
    list.push(ref);
  }
  return list;
}

/** webviewから届いた追加・編集の入力を確かめる。不正なら理由の文を返す。 */
export function parseReferenceInput(raw: unknown, now: number): McReferenceInput | string {
  if (!isRecord(raw)) return '参照資料の内容が不正です';
  const title = cleanLine(raw.title, REFERENCE_TITLE_MAX);
  if (title === undefined) return '名前を入れてください';
  const body = cleanBody(raw.body);
  if (body === undefined) {
    return `本文を入れてください（${String(REFERENCE_BODY_MAX)}文字まで）`;
  }
  if (hasReservedLine(body)) {
    return '本文に引用の境界・区切りの行（[[ref: や --- 参照資料 で始まる行）は入れられません';
  }
  const source = parseSource(raw.source);
  if (source === undefined) return '出典を入れてください';
  // 件数は解析の前に見る（大きな配列を回さない）
  if (Array.isArray(raw.allowed) && raw.allowed.length > MAX_ALLOWED_REFS) {
    return `共有先は${String(MAX_ALLOWED_REFS)}件までです`;
  }
  const allowed = parseAllowed(raw.allowed);
  if (allowed === undefined || allowed.length !== (raw.allowed as unknown[]).length) {
    return '共有先の指定が不正です';
  }
  const { expiresAt } = raw;
  if (!isTime(expiresAt) || expiresAt <= now) return '期限は今より後にしてください';
  if (expiresAt > now + MAX_REFERENCE_LIFETIME_MS) return '期限は1年以内にしてください';
  const { id, revision } = raw;
  if (id !== undefined && !validId(id)) return '参照資料のidが不正です';
  if (id !== undefined && !isRevision(revision)) return '参照資料の版が不正です';
  const fields = { title, body, source, allowed, expiresAt };
  return id === undefined ? fields : { ...fields, id, revision: revision as number };
}

function parseUses(raw: unknown): McReferenceUse[] {
  if (!Array.isArray(raw)) return [];
  const uses: McReferenceUse[] = [];
  for (const item of raw.slice(0, MAX_REFERENCE_USES)) {
    if (
      isRecord(item) &&
      isProvider(item.provider) &&
      validThreadId(item.threadId) &&
      isRevision(item.revision) &&
      isTime(item.at)
    ) {
      uses.push({
        provider: item.provider,
        threadId: item.threadId,
        revision: item.revision,
        at: item.at,
      });
    }
  }
  return uses;
}

/** 保存済みの1件を確かめる。壊れていれば`undefined`（捨てる）。 */
function normalizeReference(raw: unknown): McSharedReference | undefined {
  if (!isRecord(raw) || !validId(raw.id) || !isRevision(raw.revision)) return undefined;
  const title = cleanLine(raw.title, REFERENCE_TITLE_MAX);
  const body = cleanBody(raw.body);
  const source = parseSource(raw.source);
  const allowed = parseAllowed(raw.allowed);
  if (
    title === undefined ||
    body === undefined ||
    hasReservedLine(body) ||
    source === undefined ||
    allowed === undefined ||
    !isTime(raw.expiresAt)
  ) {
    return undefined;
  }
  const updatedAt = isTime(raw.updatedAt) ? raw.updatedAt : 0;
  return {
    id: raw.id,
    title,
    body,
    source,
    allowed: allowed.slice(0, MAX_ALLOWED_REFS),
    expiresAt: raw.expiresAt,
    ...(isTime(raw.revokedAt) ? { revokedAt: raw.revokedAt } : {}),
    revision: raw.revision,
    updatedAt,
    uses: parseUses(raw.uses),
  };
}

/** globalStateの値を読む。壊れた要素・idの重複は捨てる。 */
export function readReferenceState(raw: unknown): ReferenceState {
  if (!isRecord(raw) || !Array.isArray(raw.references)) return { references: [] };
  const seen = new Set<string>();
  const references: McSharedReference[] = [];
  for (const item of raw.references.slice(0, MAX_REFERENCES)) {
    const ref = normalizeReference(item);
    if (ref === undefined || seen.has(ref.id)) continue;
    seen.add(ref.id);
    references.push(ref);
  }
  return { references };
}

function sortReferences(list: readonly McSharedReference[]): McSharedReference[] {
  return [...list].sort((a, b) => b.updatedAt - a.updatedAt || a.title.localeCompare(b.title));
}

/** 管理画面の一覧（すべて。新しい順）。 */
export function listReferences(state: ReferenceState): McSharedReference[] {
  return sortReferences(state.references);
}

/** `target`の会話で今使える資料だけ（挿入の一覧。共有されていない資料は本文ごと返さない）。 */
export function usableReferences(
  state: ReferenceState,
  target: ReferenceTarget,
  now: number,
): McSharedReference[] {
  return sortReferences(
    state.references.filter((r) => referenceDenial(r, target, now) === undefined),
  );
}

export type ReferenceChange =
  | { ok: true; state: ReferenceState }
  | { ok: false; error: string }
  | { ok: false; conflict: McSharedReference | null };

function totalChars(state: ReferenceState): number {
  return state.references.reduce((n, r) => n + r.title.length + r.body.length, 0);
}

function replace(state: ReferenceState, next: McSharedReference): ReferenceState {
  return { references: state.references.map((r) => (r.id === next.id ? next : r)) };
}

/** 版を照合して1件を取り出す。合わなければ`conflict`。 */
function current(
  state: ReferenceState,
  id: unknown,
  revision: unknown,
): McSharedReference | ReferenceChange {
  if (!validId(id) || !isRevision(revision)) {
    return { ok: false, error: '参照資料の指定が不正です' };
  }
  const found = state.references.find((r) => r.id === id);
  if (found === undefined) return { ok: false, conflict: null };
  if (found.revision !== revision) return { ok: false, conflict: found };
  return found;
}

function isChange(value: McSharedReference | ReferenceChange): value is ReferenceChange {
  return 'ok' in value;
}

/**
 * 追加（`input.id`が無い）か編集。編集は`input.revision`が保存中の版と同じときだけ書き、
 * 版を1つ増やす。共有を取り消した資料は編集できない（作り直す）。
 */
export function saveReference(
  state: ReferenceState,
  input: McReferenceInput,
  now: number,
  newId: () => string = randomUUID,
): ReferenceChange {
  const fields = {
    title: input.title,
    body: input.body,
    source: input.source,
    allowed: input.allowed,
    expiresAt: input.expiresAt,
    updatedAt: now,
  };
  let next: ReferenceState;
  if (input.id === undefined) {
    if (state.references.length >= MAX_REFERENCES) {
      return { ok: false, error: `参照資料は${String(MAX_REFERENCES)}件までです` };
    }
    next = {
      references: [...state.references, { ...fields, id: newId(), revision: 1, uses: [] }],
    };
  } else {
    const found = current(state, input.id, input.revision);
    if (isChange(found)) return found;
    if (found.revokedAt !== undefined) {
      return { ok: false, error: '共有を取り消した資料は編集できません。作り直してください' };
    }
    next = replace(state, { ...found, ...fields, revision: found.revision + 1 });
  }
  // 減らす編集は上限を超えていても通す（上限を下げた後でも直せるように）
  const limit = Math.max(MAX_REFERENCE_TOTAL_CHARS, totalChars(state));
  if (totalChars(next) > limit) {
    return {
      ok: false,
      error: `参照資料は合計${String(MAX_REFERENCE_TOTAL_CHARS)}文字までです。使わないものを消してください`,
    };
  }
  return { ok: true, state: next };
}

/** 共有の取消。以後は挿入も送信もできない（下書きに入っている引用も送信前に外れる）。 */
export function revokeReference(
  state: ReferenceState,
  id: unknown,
  revision: unknown,
  now: number,
): ReferenceChange {
  const found = current(state, id, revision);
  if (isChange(found)) return found;
  if (found.revokedAt !== undefined) return { ok: true, state };
  return {
    ok: true,
    state: replace(state, {
      ...found,
      revokedAt: now,
      revision: found.revision + 1,
      updatedAt: now,
    }),
  };
}

/** 削除。始めた時の版と保存中の版が違えば消さない。 */
export function deleteReference(
  state: ReferenceState,
  id: unknown,
  revision: unknown,
): ReferenceChange {
  const found = current(state, id, revision);
  if (isChange(found)) return found;
  return { ok: true, state: { references: state.references.filter((r) => r.id !== found.id) } };
}

/** 送信に使った引用を記録する（版は上げない。下書きの引用が古くならないように）。 */
export function recordReferenceUse(
  state: ReferenceState,
  used: readonly UsedCitation[],
  target: ReferenceTarget,
  now: number,
): ReferenceChange {
  const byId = new Map(used.map((u) => [u.id, u.revision]));
  if (byId.size === 0) return { ok: true, state };
  return {
    ok: true,
    state: {
      references: state.references.map((r) => {
        const revision = byId.get(r.id);
        if (revision === undefined) return r;
        const use: McReferenceUse = {
          provider: target.provider,
          threadId: target.threadId,
          revision,
          at: now,
        };
        return { ...r, uses: [use, ...r.uses].slice(0, MAX_REFERENCE_USES) };
      }),
    },
  };
}

function dropsOnRead(raw: unknown, state: ReferenceState): boolean {
  if (raw === undefined) return false;
  if (!isRecord(raw) || !Array.isArray(raw.references)) return true;
  return raw.references.length > state.references.length;
}

/**
 * 保存先。変更は直列にする（続けて届いた2つの変更が、同じ古い値を元に書いて片方を
 * 消さないため）。
 */
export class ReferenceStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly memento: TemplateMemento,
    readonly now: () => number = Date.now,
  ) {}

  private state(): ReferenceState {
    return readReferenceState(this.memento.get(REFERENCES_STATE_KEY));
  }

  list(): McSharedReference[] {
    return listReferences(this.state());
  }

  usable(target: ReferenceTarget): McSharedReference[] {
    return usableReferences(this.state(), target, this.now());
  }

  get(id: string): McSharedReference | undefined {
    return this.state().references.find((r) => r.id === id);
  }

  save(input: McReferenceInput): Promise<ReferenceChange> {
    return this.change((state) => saveReference(state, input, this.now()));
  }

  revoke(id: unknown, revision: unknown): Promise<ReferenceChange> {
    return this.change((state) => revokeReference(state, id, revision, this.now()));
  }

  remove(id: unknown, revision: unknown): Promise<ReferenceChange> {
    return this.change((state) => deleteReference(state, id, revision));
  }

  recordUse(used: readonly UsedCitation[], target: ReferenceTarget): Promise<ReferenceChange> {
    return this.change((state) => recordReferenceUse(state, used, target, this.now()));
  }

  private change(apply: (state: ReferenceState) => ReferenceChange): Promise<ReferenceChange> {
    const next = this.queue.then(async (): Promise<ReferenceChange> => {
      const raw = this.memento.get(REFERENCES_STATE_KEY);
      const state = readReferenceState(raw);
      const result = apply(state);
      if (!result.ok) return result;
      try {
        if (dropsOnRead(raw, state)) {
          const previous = this.memento.get(REFERENCES_DROPPED_KEY);
          const backups = Array.isArray(previous) ? previous : [];
          await this.memento.update(
            REFERENCES_DROPPED_KEY,
            [...backups, raw].slice(-MAX_DROPPED_BACKUPS),
          );
        }
        await this.memento.update(REFERENCES_STATE_KEY, result.state);
      } catch {
        return { ok: false, error: '参照資料を保存できませんでした' };
      }
      return result;
    });
    this.queue = next.catch(() => undefined);
    return next;
  }
}

/** handoff台帳の1件の項目のうち、参照資料の下書きに使うもの。 */
export interface HandoffReferenceSource {
  name: string;
  provider: 'claude' | 'codex' | undefined;
  createdAt: number;
  request: string;
}

/**
 * handoffの本文から参照資料の下書きを作る（Issue #2416）。本文は外部由来なので、制御文字を
 * 外し、上限で切り、引用の境界に見える行は崩す（`[[`を`[ [`にする）。保存は利用者が
 * 内容と共有先を確かめてから行う。
 */
export function handoffReferenceDraft(
  entry: HandoffReferenceSource,
  text: string,
): { title: string; body: string; sourceLabel: string } {
  const cleaned = text.replace(/\r\n?/gu, '\n').replace(BODY_STRIP_PATTERN, '');
  // 境界行を崩すと1字増えるので、崩してから上限で切る
  const neutralized = cleaned.split('\n').map(neutralizeReservedLine).join('\n');
  const truncated = neutralized.length > REFERENCE_BODY_MAX;
  // サロゲートペアの途中で切らない
  const cut = neutralized.slice(0, REFERENCE_BODY_MAX);
  const body = /[\uD800-\uDBFF]$/u.test(cut) ? cut.slice(0, -1) : cut;
  const date =
    entry.createdAt > 0
      ? new Date(entry.createdAt).toISOString().slice(0, 16).replace('T', ' ')
      : '';
  const who =
    entry.provider === 'codex' ? 'Codex' : entry.provider === 'claude' ? 'Claude Code' : '';
  const title =
    cleanLine(entry.request, REFERENCE_TITLE_MAX) ??
    cleanLine(`handoff ${date}`, REFERENCE_TITLE_MAX);
  const label = [
    `handoff ${entry.name}`,
    who,
    truncated ? `先頭${String(REFERENCE_BODY_MAX)}字` : '',
  ]
    .filter((s) => s !== '')
    .join('・');
  return {
    title: title ?? 'handoff',
    body,
    sourceLabel: cleanLine(label, REFERENCE_SOURCE_MAX) ?? 'handoff',
  };
}
