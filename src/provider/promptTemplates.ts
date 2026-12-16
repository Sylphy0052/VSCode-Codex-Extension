import type { McPromptTemplate } from '../webview/missionControl/protocol';

/**
 * 定型文（Issue #2415）の挿入・検索・表示名の純関数。ホストとwebviewの両方から使う。
 *
 * 挿入は入力欄の文字列を置き換えるだけで、送信やコマンドの実行はしない。本文の行頭の`/`や
 * 改行も、そのまま文字として入る（スラッシュ候補の確定のように`/name`へ展開しない）。
 *
 * vscodeに依らない。
 */

/** 入力欄の文字列と選択範囲（`start`〜`end`。選択が無ければ同じ位置）。 */
export interface TemplateSelection {
  text: string;
  start: number;
  end: number;
}

export type TemplateEdit =
  { ok: true; text: string; cursor: number; revision: number } | { ok: false; reason: 'stale' };

/** 位置を0〜`length`の整数へ丸める。 */
function clampOffset(value: number, length: number): number {
  if (!Number.isFinite(value)) return length;
  return Math.min(Math.max(0, Math.trunc(value)), length);
}

/**
 * 選択範囲を定型文の本文で置き換える。カーソルは差し込んだ本文の直後。
 * 一覧を読んだ後に別の画面で定型文が保存し直されていたら（版が違えば）挿入しない。
 */
export function editTemplate(
  template: Pick<McPromptTemplate, 'body' | 'revision'>,
  expectedRevision: number,
  selection: TemplateSelection,
): TemplateEdit {
  if (template.revision !== expectedRevision) return { ok: false, reason: 'stale' };
  const { text } = selection;
  const a = clampOffset(selection.start, text.length);
  const b = clampOffset(selection.end, text.length);
  const start = Math.min(a, b);
  const end = Math.max(a, b);
  return {
    ok: true,
    text: text.slice(0, start) + template.body + text.slice(end),
    cursor: start + template.body.length,
    revision: template.revision,
  };
}

/**
 * タイトルか本文に検索語を含む定型文（大文字小文字を区別しない）。空白で区切った語は
 * すべて含むものだけを残す。検索語が空なら全部。
 */
export function searchTemplates(
  templates: readonly McPromptTemplate[],
  query: string,
): McPromptTemplate[] {
  const words = query
    .toLocaleLowerCase()
    .split(/\s+/u)
    .filter((w) => w !== '');
  if (words.length === 0) return [...templates];
  return templates.filter((t) => {
    const haystack = `${t.title}\n${t.body}`.toLocaleLowerCase();
    return words.every((w) => haystack.includes(w));
  });
}

const SCOPE_LABEL = { personal: '個人用', project: 'プロジェクト用' } as const;

/** 範囲の表示名。 */
export function templateScopeLabel(scope: McPromptTemplate['scope']): string {
  return SCOPE_LABEL[scope];
}

/**
 * 一覧に出す名前。同じタイトルが別の範囲にもあるときだけ範囲を併記する
 * （例: `レビュー依頼（プロジェクト用）`）。
 */
export function templateLabel(
  template: Pick<McPromptTemplate, 'title' | 'scope'>,
  all: readonly Pick<McPromptTemplate, 'title' | 'scope'>[],
): string {
  const clash = all.some((t) => t.title === template.title && t.scope !== template.scope);
  return clash ? `${template.title}（${templateScopeLabel(template.scope)}）` : template.title;
}
