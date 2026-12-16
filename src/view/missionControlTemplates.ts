import { randomUUID } from 'node:crypto';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import type {
  McPromptTemplate,
  McPromptTemplateInput,
  McTemplateScope,
} from '../webview/missionControl/protocol';

/**
 * 会話の入力欄へ挿入する定型文（Issue #2415）の保存。globalStateの1キーに、個人用の配列と
 * repoKeyごとのプロジェクト用の配列を持つ。repoKeyはMission Controlが会話の作業ディレクトリ
 * からたどったリポジトリのルート（見つからなければ作業ディレクトリ）。
 *
 * 保存のたびに版（`revision`）を1つ増やし、編集・削除は始めた時の版と照合する。別の画面
 * （VS Codeとブラウザー版など）で先に保存されていたら書かずに、保存されている方を返す。
 *
 * webviewから届いた値も、globalStateから読んだ値も信頼しない。どちらも形・長さを確かめる。
 * vscodeに依らない。
 */

export const TEMPLATES_STATE_KEY = 'agent.missionControl.promptTemplates';
/** 読むときに捨てた要素を含む、書き換える前の値の退避先。 */
export const TEMPLATES_DROPPED_KEY = `${TEMPLATES_STATE_KEY}.dropped`;
/** 退避を何回分残すか（新しい方から）。 */
const MAX_DROPPED_BACKUPS = 3;
/** repoKeyが分からない会話に付くキー。プロジェクト用には使わない。 */
export const UNKNOWN_REPO_KEY = '(unknown)';
/** 1つの範囲（個人用、または1つのプロジェクト）の件数の上限。 */
export const MAX_TEMPLATES_PER_SCOPE = 200;
/** プロジェクト用を持てるrepoKeyの数の上限。 */
export const MAX_TEMPLATE_PROJECTS = 200;
export const TEMPLATE_TITLE_MAX = 100;
export const TEMPLATE_BODY_MAX = 20_000;
export const TEMPLATE_REPO_KEY_MAX = 1024;
/**
 * 保存する文字数（全範囲のタイトルと本文の合計）の上限。件数・本文長の上限だけでは
 * 合計が数億文字まで許され、毎回まるごと書き直すglobalStateが肥大するため。
 */
export const MAX_TEMPLATE_TOTAL_CHARS = 1_000_000;
const ID_MAX = 100;

export interface TemplateState {
  personal: McPromptTemplate[];
  projects: Record<string, McPromptTemplate[]>;
}

const emptyState = (): TemplateState => ({ personal: [], projects: {} });

/** 改行・タブ以外の制御文字と、表示の向きを変える文字（見た目と中身をずらせる）。 */
const BODY_STRIP_PATTERN = /[^\P{Cc}\n\t]|[\u202a-\u202e\u2066-\u2069]/gu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isScope(value: unknown): value is McTemplateScope {
  return value === 'personal' || value === 'project';
}

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** プロジェクト用に使えるrepoKeyか。使えなければ`undefined`。 */
export function templateRepoKey(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '' || value === UNKNOWN_REPO_KEY) return undefined;
  // 制御文字は改行も含めて受けない（キーなので置き換えずに断る）
  if (value.length > TEMPLATE_REPO_KEY_MAX || /\p{Cc}/u.test(value)) return undefined;
  return value;
}

/** タイトルを1行にして長さを制限する。空なら`undefined`。 */
function cleanTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = sanitizeInlineText(value.replace(/\s+/gu, ' ').trim(), TEMPLATE_TITLE_MAX)
    .replace(/\s+/gu, ' ')
    .trim();
  return cleaned === '' ? undefined : cleaned;
}

/** 本文の改行を`\n`へそろえ、制御文字を外す。空白だけ・長すぎれば`undefined`。 */
function cleanBody(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const body = value.replace(/\r\n?/gu, '\n').replace(BODY_STRIP_PATTERN, '');
  if (body.trim() === '' || body.length > TEMPLATE_BODY_MAX) return undefined;
  return body;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= ID_MAX;
}

/** webviewから届いた追加・編集の入力を確かめる。不正なら理由の文を返す。 */
export function parseTemplateInput(raw: unknown): McPromptTemplateInput | string {
  if (!isRecord(raw)) return '定型文の内容が不正です';
  const title = cleanTitle(raw.title);
  if (title === undefined) return '名前を入れてください';
  const body = cleanBody(raw.body);
  if (body === undefined) {
    return `本文を入れてください（${String(TEMPLATE_BODY_MAX)}文字まで）`;
  }
  if (!isScope(raw.scope)) return '個人用かプロジェクト用を選んでください';
  const { id, revision } = raw;
  if (id !== undefined && !validId(id)) return '定型文のidが不正です';
  if (id !== undefined && !isRevision(revision)) return '定型文の版が不正です';
  return id === undefined
    ? { title, body, scope: raw.scope }
    : { id, revision: revision as number, title, body, scope: raw.scope };
}

/** 保存済みの1件を確かめる。壊れていれば`undefined`（捨てる）。範囲は置き場所で決める。 */
function normalizeTemplate(raw: unknown, scope: McTemplateScope): McPromptTemplate | undefined {
  if (!isRecord(raw) || !validId(raw.id) || !isRevision(raw.revision)) return undefined;
  const title = cleanTitle(raw.title);
  const body = cleanBody(raw.body);
  if (title === undefined || body === undefined) return undefined;
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;
  return { id: raw.id, title, body, scope, revision: raw.revision, updatedAt };
}

function readList(raw: unknown, scope: McTemplateScope): McPromptTemplate[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const list: McPromptTemplate[] = [];
  for (const item of raw.slice(0, MAX_TEMPLATES_PER_SCOPE)) {
    const template = normalizeTemplate(item, scope);
    if (template === undefined || seen.has(template.id)) continue;
    seen.add(template.id);
    list.push(template);
  }
  return list;
}

/** globalStateの値を読む。壊れた要素・idの重複・使えないrepoKeyは捨てる。 */
export function readTemplateState(raw: unknown): TemplateState {
  if (!isRecord(raw)) return emptyState();
  const projects: Record<string, McPromptTemplate[]> = {};
  if (isRecord(raw.projects)) {
    for (const [key, value] of Object.entries(raw.projects)) {
      if (Object.keys(projects).length >= MAX_TEMPLATE_PROJECTS) break;
      if (templateRepoKey(key) === undefined) continue;
      const list = readList(value, 'project');
      // `__proto__`などのキーでも原型を書き換えないよう、代入でなく定義する
      if (list.length > 0)
        Object.defineProperty(projects, key, {
          value: list,
          enumerable: true,
          writable: true,
          configurable: true,
        });
    }
  }
  return { personal: readList(raw.personal, 'personal'), projects };
}

/** 名前の順（同じ名前は個人用を先に）。 */
function sortTemplates(list: readonly McPromptTemplate[]): McPromptTemplate[] {
  return [...list].sort(
    (a, b) =>
      a.title.localeCompare(b.title, 'ja') ||
      (a.scope === b.scope ? 0 : a.scope === 'personal' ? -1 : 1),
  );
}

/** repoKeyのプロジェクト用。原型の値（`__proto__`など）は読まない。 */
function projectList(state: TemplateState, key: string): McPromptTemplate[] {
  return Object.hasOwn(state.projects, key) ? (state.projects[key] ?? []) : [];
}

/** 個人用と、`repoKey`のプロジェクト用（repoKeyが使えなければ個人用だけ）。 */
export function listTemplates(state: TemplateState, repoKey: unknown): McPromptTemplate[] {
  const key = templateRepoKey(repoKey);
  const project = key === undefined ? [] : projectList(state, key);
  return sortTemplates([...state.personal, ...project]);
}

/**
 * 保存・削除の結果。版が合わなかったときは`conflict`に保存されている方（消えていれば
 * `null`）を入れる。
 */
export type TemplateChange =
  | { ok: true; state: TemplateState }
  | { ok: false; error: string }
  | { ok: false; conflict: McPromptTemplate | null };

/** 範囲の一覧を取り出す。プロジェクト用でrepoKeyが使えなければ理由の文。 */
function scopeList(
  state: TemplateState,
  scope: McTemplateScope,
  repoKey: unknown,
): { list: McPromptTemplate[]; key?: string } | string {
  if (scope === 'personal') return { list: state.personal };
  const key = templateRepoKey(repoKey);
  if (key === undefined) return 'この会話ではプロジェクト用の定型文を使えません';
  return { list: projectList(state, key), key };
}

function withList(
  state: TemplateState,
  key: string | undefined,
  list: McPromptTemplate[],
): TemplateState {
  if (key === undefined) return { ...state, personal: list };
  const rest = Object.fromEntries(Object.entries(state.projects).filter(([k]) => k !== key));
  return { ...state, projects: list.length === 0 ? rest : { ...rest, [key]: list } };
}

function totalChars(state: TemplateState): number {
  const lists = [state.personal, ...Object.values(state.projects)];
  return lists.reduce(
    (sum, list) => sum + list.reduce((n, t) => n + t.title.length + t.body.length, 0),
    0,
  );
}

/**
 * 追加（`input.id`が無い）か編集。編集は`input.revision`が保存中の版と同じときだけ書き、
 * 版を1つ増やす。範囲は編集で変えない（範囲を変えるときは作り直す）。
 */
export function saveTemplate(
  state: TemplateState,
  input: McPromptTemplateInput,
  repoKey: unknown,
  now: number,
  newId: () => string = randomUUID,
): TemplateChange {
  const change = applySave(state, input, repoKey, now, newId);
  // 減らす編集は上限を超えていても通す（上限を下げた後でも直せるように）
  const limit = Math.max(MAX_TEMPLATE_TOTAL_CHARS, totalChars(state));
  if (change.ok && totalChars(change.state) > limit) {
    return {
      ok: false,
      error: `定型文は合計${String(MAX_TEMPLATE_TOTAL_CHARS)}文字までです。使わないものを消してください`,
    };
  }
  return change;
}

function applySave(
  state: TemplateState,
  input: McPromptTemplateInput,
  repoKey: unknown,
  now: number,
  newId: () => string,
): TemplateChange {
  const target = scopeList(state, input.scope, repoKey);
  if (typeof target === 'string') return { ok: false, error: target };
  const { list, key } = target;
  const fields = { title: input.title, body: input.body, scope: input.scope, updatedAt: now };
  if (input.id === undefined) {
    if (list.length >= MAX_TEMPLATES_PER_SCOPE) {
      return {
        ok: false,
        error: `定型文は1つの範囲に${String(MAX_TEMPLATES_PER_SCOPE)}件までです`,
      };
    }
    if (key !== undefined && list.length === 0) {
      if (Object.keys(state.projects).length >= MAX_TEMPLATE_PROJECTS) {
        return {
          ok: false,
          error: `プロジェクト用の定型文は${String(MAX_TEMPLATE_PROJECTS)}個のリポジトリまでです`,
        };
      }
    }
    return {
      ok: true,
      state: withList(state, key, [...list, { ...fields, id: newId(), revision: 1 }]),
    };
  }
  const current = list.find((t) => t.id === input.id);
  if (current === undefined) return { ok: false, conflict: null };
  if (current.revision !== input.revision) return { ok: false, conflict: current };
  const next = { ...current, ...fields, revision: current.revision + 1 };
  return {
    ok: true,
    state: withList(
      state,
      key,
      list.map((t) => (t.id === next.id ? next : t)),
    ),
  };
}

/** 削除。始めた時の版と保存中の版が違えば消さない。 */
export function deleteTemplate(
  state: TemplateState,
  id: unknown,
  scope: unknown,
  revision: unknown,
  repoKey: unknown,
): TemplateChange {
  if (!validId(id) || !isScope(scope) || !isRevision(revision)) {
    return { ok: false, error: '定型文の指定が不正です' };
  }
  const target = scopeList(state, scope, repoKey);
  if (typeof target === 'string') return { ok: false, error: target };
  const current = target.list.find((t) => t.id === id);
  if (current === undefined) return { ok: false, conflict: null };
  if (current.revision !== revision) return { ok: false, conflict: current };
  return {
    ok: true,
    state: withList(
      state,
      target.key,
      target.list.filter((t) => t.id !== id),
    ),
  };
}

/** globalStateの読み書きだけを抜き出した形（`vscode.Memento`の一部）。 */
export interface TemplateMemento {
  get(key: string): unknown;
  update(key: string, value: unknown): Thenable<void>;
}

/**
 * `readTemplateState`が`raw`の一部を捨てたか（形の崩れ・壊れた要素・idの重複・上限超え）。
 * 捨てたまま書き戻すと戻せなくなるため、書く前に退避する判定に使う。
 */
function dropsOnRead(raw: unknown, state: TemplateState): boolean {
  if (raw === undefined) return false;
  if (!isRecord(raw)) return true;
  if (raw.personal !== undefined && !Array.isArray(raw.personal)) return true;
  if (raw.projects !== undefined && !isRecord(raw.projects)) return true;
  const lists = [
    raw.personal ?? [],
    ...(isRecord(raw.projects) ? Object.values(raw.projects) : []),
  ];
  if (!lists.every(Array.isArray)) return true;
  const rawCount = lists.reduce<number>((sum, list) => sum + (list as unknown[]).length, 0);
  const kept = Object.values(state.projects).reduce(
    (sum, list) => sum + list.length,
    state.personal.length,
  );
  return rawCount > kept;
}

/**
 * 保存先。変更は直列にする（続けて届いた2つの変更が、同じ古い値を元に書いて片方を
 * 消さないため）。
 */
export class TemplateStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly memento: TemplateMemento,
    private readonly now: () => number = Date.now,
  ) {}

  private state(): TemplateState {
    return readTemplateState(this.memento.get(TEMPLATES_STATE_KEY));
  }

  list(repoKey: unknown): McPromptTemplate[] {
    return listTemplates(this.state(), repoKey);
  }

  save(input: McPromptTemplateInput, repoKey: unknown): Promise<TemplateChange> {
    return this.change((state) => saveTemplate(state, input, repoKey, this.now()));
  }

  remove(
    id: unknown,
    scope: unknown,
    revision: unknown,
    repoKey: unknown,
  ): Promise<TemplateChange> {
    return this.change((state) => deleteTemplate(state, id, scope, revision, repoKey));
  }

  private change(apply: (state: TemplateState) => TemplateChange): Promise<TemplateChange> {
    const next = this.queue.then(async (): Promise<TemplateChange> => {
      const raw = this.memento.get(TEMPLATES_STATE_KEY);
      const state = readTemplateState(raw);
      const result = apply(state);
      if (!result.ok) return result;
      try {
        // 読むときに捨てた要素（壊れた値・上限超え）は、書き戻すと戻せなくなるので
        // 元の値を別のキーへ残してから書く
        if (dropsOnRead(raw, state)) {
          const previous = this.memento.get(TEMPLATES_DROPPED_KEY);
          const backups = Array.isArray(previous) ? previous : [];
          await this.memento.update(
            TEMPLATES_DROPPED_KEY,
            [...backups, raw].slice(-MAX_DROPPED_BACKUPS),
          );
        }
        await this.memento.update(TEMPLATES_STATE_KEY, result.state);
      } catch {
        return { ok: false, error: '定型文を保存できませんでした' };
      }
      return result;
    });
    this.queue = next.catch(() => undefined);
    return next;
  }
}
