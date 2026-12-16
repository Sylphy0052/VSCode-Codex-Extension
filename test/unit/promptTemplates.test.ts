import { describe, expect, it } from 'vitest';
import { editTemplate, searchTemplates, templateLabel } from '../../src/provider/promptTemplates';
import type { McPromptTemplate } from '../../src/webview/missionControl/protocol';

const tpl = (over: Partial<McPromptTemplate> = {}): McPromptTemplate => ({
  id: 't1',
  title: 'レビュー依頼',
  body: 'BODY',
  scope: 'personal',
  revision: 3,
  updatedAt: 0,
  ...over,
});

describe('editTemplate', () => {
  it('選択範囲だけを本文で置き換え、カーソルを本文の直後へ置く', () => {
    const r = editTemplate(tpl(), 3, { text: 'abcdef', start: 2, end: 4 });
    expect(r).toEqual({ ok: true, text: 'abBODYef', cursor: 6, revision: 3 });
  });

  it('選択が無ければカーソル位置へ差し込む', () => {
    const r = editTemplate(tpl(), 3, { text: 'abc', start: 3, end: 3 });
    expect(r).toEqual({ ok: true, text: 'abcBODY', cursor: 7, revision: 3 });
  });

  it('逆向き・範囲外の選択は丸める', () => {
    expect(editTemplate(tpl(), 3, { text: 'abc', start: 9, end: 1 })).toMatchObject({
      text: 'aBODY',
      cursor: 5,
    });
    expect(editTemplate(tpl(), 3, { text: 'abc', start: -4, end: Number.NaN })).toMatchObject({
      text: 'BODY',
      cursor: 4,
    });
  });

  it('スラッシュコマンドや改行を含む本文は文字のまま入れる', () => {
    const body = '/clear\n2行目\n/compact';
    const r = editTemplate(tpl({ body }), 3, { text: 'x', start: 0, end: 0 });
    expect(r).toEqual({ ok: true, text: `${body}x`, cursor: body.length, revision: 3 });
  });

  it('版が違えば挿入しない', () => {
    expect(editTemplate(tpl(), 2, { text: 'abc', start: 0, end: 0 })).toEqual({
      ok: false,
      reason: 'stale',
    });
  });
});

describe('searchTemplates', () => {
  const list = [
    tpl({ id: 'a', title: 'Review request', body: 'PRを見て' }),
    tpl({ id: 'b', title: '要約', body: 'この会話をまとめて review' }),
    tpl({ id: 'c', title: 'テスト', body: '追加して' }),
  ];

  it('タイトルと本文を大文字小文字を区別せずに探す', () => {
    expect(searchTemplates(list, 'REVIEW').map((t) => t.id)).toEqual(['a', 'b']);
  });

  it('空白で区切った語はすべて含むものだけ', () => {
    expect(searchTemplates(list, 'review まとめ').map((t) => t.id)).toEqual(['b']);
  });

  it('空なら全部', () => {
    expect(searchTemplates(list, '  ').map((t) => t.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('templateLabel', () => {
  it('同名が別の範囲にあるときだけ範囲を併記する', () => {
    const personal = tpl({ id: 'p', scope: 'personal' });
    const project = tpl({ id: 'q', scope: 'project' });
    const other = tpl({ id: 'r', title: '要約', scope: 'project' });
    const all = [personal, project, other];
    expect(templateLabel(personal, all)).toBe('レビュー依頼（個人用）');
    expect(templateLabel(project, all)).toBe('レビュー依頼（プロジェクト用）');
    expect(templateLabel(other, all)).toBe('要約');
  });
});
