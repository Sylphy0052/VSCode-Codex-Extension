import { describe, expect, it } from 'vitest';
import {
  importChecklist,
  parseChecklistSections,
  recordAssignedTasks,
  type ChecklistMapping,
  type ChecklistSection,
} from '../../src/orchestrator/checklistImport';
import { parsePlanArgs } from '../../src/orchestrator/taskRunPlan';

const DOC = [
  '# 計画',
  '',
  '## 実装',
  '',
  '- [ ] 画面を作る',
  '  - [x] 一覧',
  '  - [ ] 詳細',
  '    - [ ] 詳細の編集',
  '- [x] 調査する',
  '- [ ] テストを書く',
  '',
  '```markdown',
  '- [ ] 画面を作る',
  '- [ ] コード例の項目',
  '```',
  '',
  '    - [ ] インデントのコード例',
  '',
  '## 別の節',
  '',
  '- [ ] 画面を作る',
  '- 普通の箇条書き',
  '  - [ ] 普通の箇条書きの子',
].join('\n');

function section(text: string, id: string): ChecklistSection {
  const found = parseChecklistSections(text).find((s) => s.sectionId === id);
  if (found === undefined) throw new Error(`区画${id}が無い`);
  return found;
}

function run(text: string, previous?: ChecklistMapping, choices?: Map<number, string>) {
  return importChecklist({
    documentUri: 'file:///w/plan.md',
    documentVersion: 'v1',
    section: section(text, '計画 > 実装'),
    sourceLabel: 'plan.md',
    previous,
    ...(choices === undefined ? {} : { choices }),
  });
}

describe('parseChecklistSections', () => {
  it('見出しごとに階層・順序・完了状態を取り出し、コードブロック内の項目を除く', () => {
    const sections = parseChecklistSections(DOC);
    expect(sections.map((s) => s.sectionId)).toEqual(['計画 > 実装', '計画 > 別の節']);
    const items = sections[0]!.items;
    expect(items.map((i) => [i.title, i.checked, i.depth, i.parent, i.line])).toEqual([
      ['画面を作る', false, 1, undefined, 5],
      ['一覧', true, 2, 0, 6],
      ['詳細', false, 2, 0, 7],
      ['詳細の編集', false, 3, 2, 8],
      ['調査する', true, 1, undefined, 9],
      ['テストを書く', false, 1, undefined, 10],
    ]);
    expect(items.some((i) => i.title.includes('コード例'))).toBe(false);
  });

  it('チェック項目でない箇条書きの子は、最も近いチェック項目の祖先を親にする', () => {
    const other = parseChecklistSections(DOC)[1]!.items;
    expect(other.map((i) => [i.title, i.depth, i.parent])).toEqual([
      ['画面を作る', 1, undefined],
      ['普通の箇条書きの子', 1, undefined],
    ]);
  });

  it('同じ見出しの並びが2つあれば区画IDに番号を付ける', () => {
    const sections = parseChecklistSections('# A\n- [ ] x\n# A\n- [ ] y\n');
    expect(sections.map((s) => s.sectionId)).toEqual(['A', 'A #2']);
  });

  it('番号を付けた区画IDが同名の見出しと重ならない', () => {
    const sections = parseChecklistSections('# A\n- [ ] x\n# A\n- [ ] y\n# A #2\n- [ ] z\n');
    expect(sections.map((s) => s.sectionId)).toEqual(['A', 'A #2', 'A #2 #2']);
    const reversed = parseChecklistSections('# A #2\n- [ ] z\n# A\n- [ ] x\n# A\n- [ ] y\n');
    expect(reversed.map((s) => s.sectionId)).toEqual(['A #2', 'A', 'A #3']);
  });

  it('見出しの前の項目は空の区画IDに入る', () => {
    expect(parseChecklistSections('- [ ] 先頭\n')[0]!.sectionId).toBe('');
  });
});

describe('importChecklist', () => {
  it('最上位の未完了項目をタスクにし、子孫を共有要件付きの受入基準にする', () => {
    const result = run(DOC);
    expect(result.errors).toEqual([]);
    expect(result.tasks.map((t) => [t.id, t.title, t.acceptanceCriteria])).toEqual([
      [
        'C1',
        '画面を作る',
        ['[REQ:C2] （完了）一覧', '[REQ:C3] 詳細', '[REQ:C4] 詳細の編集（C3の下）'],
      ],
      ['C6', 'テストを書く', ['[REQ:C6] テストを書く']],
    ]);
    expect(result.skippedCompleted).toEqual([{ id: 'C5', title: '調査する' }]);
    expect(result.changes.every((c) => c.kind === 'added')).toBe(true);
    expect(result.tasks[0]!.summary).toContain('5行目');
    // 既存の計画パーサーがそのまま受け付ける
    expect(parsePlanArgs({ tasks: result.tasks }).ok).toBe(true);
  });

  it('同じ文書を2回取り込んでもIDが変わらず、変更も無い（二重登録しない）', () => {
    const first = run(DOC);
    const second = run(DOC, first.mapping);
    expect(second.ids).toEqual(first.ids);
    expect(second.changes).toEqual([]);
    expect(second.mapping.nextSeq).toBe(first.mapping.nextSeq);
    expect(second.tasks.map((t) => t.id)).toEqual(first.tasks.map((t) => t.id));
  });

  it('同じチェックリストから同じ順序・階層の計画を作る', () => {
    expect(run(DOC).tasks).toEqual(run(DOC).tasks);
  });

  it('コードブロック内の同名の項目は除き、本文の同名の項目は別IDで持つ', () => {
    const text = [
      '# 計画',
      '## 実装',
      '- [ ] 画面を作る',
      '```',
      '- [ ] 画面を作る',
      '```',
      '- [ ] 画面を作る',
    ].join('\n');
    const result = run(text);
    expect(result.ids).toEqual(['C1', 'C2']);
    expect(result.tasks.map((t) => t.id)).toEqual(['C1', 'C2']);
  });

  it('再取込で追加・削除・完了・未完了への戻しを示し、番号を再利用しない', () => {
    const first = run(DOC);
    const edited = DOC.replace('- [ ] テストを書く', '- [x] テストを書く')
      .replace('- [x] 調査する', '- [ ] 調査する')
      .replace('    - [ ] 詳細の編集\n', '')
      .replace('  - [ ] 詳細\n', '  - [ ] 詳細\n  - [ ] 削除の確認\n');
    const second = run(edited, first.mapping);
    expect(second.changes).toEqual(
      expect.arrayContaining([
        { kind: 'added', id: 'C7', title: '削除の確認' },
        { kind: 'removed', id: 'C4', title: '詳細の編集' },
        { kind: 'completed', id: 'C6', title: 'テストを書く' },
        { kind: 'reopened', id: 'C5', title: '調査する' },
      ]),
    );
    expect(second.changes).toHaveLength(4);
    expect(second.tasks.map((t) => t.id)).toEqual(['C1', 'C5']);
  });

  it('前回と同名の数が違うと選択を求め、選んだ対応を使う', () => {
    const base = '# 計画\n## 実装\n- [ ] 確認\n- [ ] 別\n';
    const first = run(base);
    const doubled = '# 計画\n## 実装\n- [ ] 確認\n- [ ] 別\n- [ ] 確認\n';
    const ambiguous = run(doubled, first.mapping);
    expect(ambiguous.tasks).toEqual([]);
    expect(ambiguous.unmapped.map((u) => [u.index, u.candidates.map((c) => c.id)])).toEqual([
      [0, ['C1']],
      [2, ['C1']],
    ]);
    const resolved = run(
      doubled,
      first.mapping,
      new Map([
        [0, 'new'],
        [2, 'C1'],
      ]),
    );
    expect(resolved.unmapped).toEqual([]);
    expect(resolved.ids).toEqual(['C3', 'C2', 'C1']);
  });

  it('前回と同名の数が同じなら出現順で対応させる', () => {
    const text = '# 計画\n## 実装\n- [ ] 確認\n- [ ] 確認\n';
    const first = run(text);
    const second = run(
      text.replace('- [ ] 確認\n- [ ] 確認', '- [x] 確認\n- [ ] 確認'),
      first.mapping,
    );
    expect(second.ids).toEqual(['C1', 'C2']);
    expect(second.changes).toEqual([{ kind: 'completed', id: 'C1', title: '確認' }]);
  });

  it('子項目が上限を超えると取り込まない', () => {
    const children = Array.from({ length: 21 }, (_, i) => `  - [ ] 子${String(i)}`).join('\n');
    const result = run(`# 計画\n## 実装\n- [ ] 親\n${children}\n`);
    expect(result.tasks).toEqual([]);
    expect(result.errors[0]).toContain('上限20件');
  });

  it('題名の中の共有要件タグは本物のタグと見分けられる形にする', () => {
    const result = run('# 計画\n## 実装\n- [ ] 親\n  - [ ] [REQ:C1] 偽のタグ\n');
    expect(result.tasks[0]!.acceptanceCriteria).toEqual(['[REQ:C2] ［REQ:C1] 偽のタグ']);
  });

  it('文書中のコマンドは文字列のまま受入基準に入る', () => {
    const result = run('# 計画\n## 実装\n- [ ] `rm -rf build` を実行する\n');
    expect(result.tasks[0]!.acceptanceCriteria).toEqual(['[REQ:C1] `rm -rf build` を実行する']);
  });

  it('同じrunへ再提案するときは、runに残る採番済みのtaskIdを使う', () => {
    const first = run(DOC);
    const recorded = recordAssignedTasks(
      first.mapping,
      first.tasks,
      new Map([
        ['C1', 'T1'],
        ['C6', 'T2'],
      ]),
      'run-1',
    );
    expect(recorded.runId).toBe('run-1');
    const second = importChecklist({
      documentUri: 'file:///w/plan.md',
      documentVersion: 'v2',
      section: section(DOC, '計画 > 実装'),
      sourceLabel: 'plan.md',
      previous: recorded,
      existingTaskIds: new Set(['T1']),
    });
    // T2はrunから消えたので項目IDを仮キーにする
    expect(second.tasks.map((t) => t.id)).toEqual(['T1', 'C6']);
    const again = recordAssignedTasks(
      second.mapping,
      second.tasks,
      new Map([['C6', 'T3']]),
      'run-1',
    );
    expect(again.items.filter((i) => i.taskId !== undefined).map((i) => [i.id, i.taskId])).toEqual([
      ['C1', 'T1'],
      ['C6', 'T3'],
    ]);
  });
  it('完了済みの親の下に未完了の子があれば計画に入れる', () => {
    const result = run('# 計画\n## 実装\n- [x] 親\n  - [ ] 残り\n  - [x] 済み\n');
    expect(result.skippedCompleted).toEqual([]);
    expect(result.tasks.map((t) => t.acceptanceCriteria)).toEqual([
      ['[REQ:C2] 残り', '[REQ:C3] （完了）済み'],
    ]);
    expect(result.tasks[0]!.summary).toContain('親の項目は完了済み');
  });

  it('前回から残った項目の並びが変わると変更として示す', () => {
    const first = run('# 計画\n## 実装\n- [ ] A\n- [ ] B\n');
    const second = run('# 計画\n## 実装\n- [ ] B\n- [ ] A\n', first.mapping);
    expect(second.ids).toEqual(['C2', 'C1']);
    expect(second.changes).toEqual([{ kind: 'reordered', id: 'C2', title: 'B' }]);
  });

  it('題名から制御文字・不可視文字を除く', () => {
    const result = run('# 計画\n## 実装\n- [ ] 安全\u202eな\u200b項目\u0007\n');
    expect(result.tasks[0]!.title).toBe('安全な項目');
  });

  it('コードブロックで始まる箇条書きの後の段落はチェック項目にしない', () => {
    const text = '# 計画\n## 実装\n- ```\n  x\n  ```\n\n  [ ] 段落\n- [ ] 本物\n';
    expect(parseChecklistSections(text)[0]!.items.map((i) => i.title)).toEqual(['本物']);
  });

  it('すべて完了済みなら、取り込む計画が無いと返す', () => {
    const result = run('# 計画\n## 実装\n- [x] A\n  - [x] B\n');
    expect(result.tasks).toEqual([]);
    expect(result.errors[0]).toContain('未完了のチェック項目が無い');
  });

  it('題名と子項目の長さの上限を超えると取り込まない', () => {
    const longTitle = run(`# 計画\n## 実装\n- [ ] ${'あ'.repeat(201)}\n`);
    expect(longTitle.errors[0]).toContain('200字');
    const longChild = run(`# 計画\n## 実装\n- [ ] 親\n  - [ ] ${'い'.repeat(500)}\n`);
    expect(longChild.errors[0]).toContain('500字');
  });

  it('別のrunへ取り込み直したときは前のrunのtaskIdを引き継がない', () => {
    const first = run(DOC);
    const recorded = recordAssignedTasks(
      first.mapping,
      first.tasks,
      new Map([['C1', 'T1']]),
      'run-1',
    );
    const moved = recordAssignedTasks(recorded, first.tasks, new Map([['C6', 'T9']]), 'run-2');
    expect(moved.runId).toBe('run-2');
    expect(moved.items.filter((i) => i.taskId !== undefined).map((i) => [i.id, i.taskId])).toEqual([
      ['C6', 'T9'],
    ]);
  });
});
