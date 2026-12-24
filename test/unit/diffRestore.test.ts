import { describe, expect, it } from 'vitest';
import {
  computeDiffContents,
  parseUnifiedDiffHunks,
  planDiffActions,
  reconstructWholeFile,
  reverseApplyEditReplace,
  reverseApplyHunks,
} from '../../src/util/diffRestore';
import { readFileDiffs } from '../../src/appserver/chatState';

describe('parseUnifiedDiffHunks', () => {
  it('1ハンクのunified diffを読む', () => {
    const diff = '@@ -1,3 +1,3 @@\n line1\n-line2\n+line2changed\n line3';
    const parsed = parseUnifiedDiffHunks(diff);
    expect(parsed).toEqual({
      hunks: [
        {
          oldStart: 1,
          oldLines: 3,
          newStart: 1,
          newLines: 3,
          lines: [
            { kind: 'context', text: 'line1' },
            { kind: 'remove', text: 'line2' },
            { kind: 'add', text: 'line2changed' },
            { kind: 'context', text: 'line3' },
          ],
        },
      ],
    });
  });

  it('複数ハンクを読む', () => {
    const diff = '@@ -1,1 +1,1 @@\n-a\n+b\n@@ -10,1 +10,1 @@\n-c\n+d';
    const parsed = parseUnifiedDiffHunks(diff);
    expect(parsed?.hunks).toHaveLength(2);
  });

  it('ハンク見出しが無い差分（Claude Codeのeditdiff相当）はundefinedを返す', () => {
    const diff = '-old_line\n+new_line';
    expect(parseUnifiedDiffHunks(diff)).toBeUndefined();
  });

  it('宣言された行数と実際の行数が食い違う差分はundefinedを返す', () => {
    // +2行と宣言しているが実際は1行しか無い（コンテキスト不足・壊れた差分を想定）
    const diff = '@@ -1,2 +1,2 @@\n line1\n-line2';
    expect(parseUnifiedDiffHunks(diff)).toBeUndefined();
  });

  it('空文字はundefinedを返す', () => {
    expect(parseUnifiedDiffHunks('')).toBeUndefined();
  });
});

describe('reverseApplyHunks', () => {
  it('現在の内容から変更前の内容を復元する', () => {
    const diff = '@@ -1,3 +1,3 @@\n line1\n-line2\n+line2changed\n line3';
    const parsed = parseUnifiedDiffHunks(diff);
    const result = reverseApplyHunks('line1\nline2changed\nline3', parsed!.hunks);
    expect(result).toEqual({ ok: true, before: 'line1\nline2\nline3' });
  });

  it('追加だけのハンクを戻す', () => {
    const diff = '@@ -1,1 +1,2 @@\n line1\n+added';
    const parsed = parseUnifiedDiffHunks(diff);
    const result = reverseApplyHunks('line1\nadded', parsed!.hunks);
    expect(result).toEqual({ ok: true, before: 'line1' });
  });

  it('削除だけのハンクを戻す', () => {
    const diff = '@@ -1,2 +1,1 @@\n line1\n-removed';
    const parsed = parseUnifiedDiffHunks(diff);
    const result = reverseApplyHunks('line1', parsed!.hunks);
    expect(result).toEqual({ ok: true, before: 'line1\nremoved' });
  });

  it('現在の内容が差分の想定と食い違えば失敗を返す', () => {
    const diff = '@@ -1,3 +1,3 @@\n line1\n-line2\n+line2changed\n line3';
    const parsed = parseUnifiedDiffHunks(diff);
    const result = reverseApplyHunks('line1\nline2changed-but-different\nline3', parsed!.hunks);
    expect(result.ok).toBe(false);
  });
});

describe('reverseApplyEditReplace（issue #310: Claude CodeのEditツール由来）', () => {
  it('newStringが現在の内容に1件だけ見つかれば、そこをoldStringへ置き換えて返す', () => {
    const result = reverseApplyEditReplace('const a = 10;\nconst b = 2;', {
      oldString: 'const a = 1;',
      newString: 'const a = 10;',
    });
    expect(result).toEqual({ ok: true, before: 'const a = 1;\nconst b = 2;' });
  });

  it('newStringが現在の内容に無ければ失敗を返す（差分を取ったときから変わった）', () => {
    const result = reverseApplyEditReplace('unrelated content', {
      oldString: 'const a = 1;',
      newString: 'const a = 10;',
    });
    expect(result).toEqual({
      ok: false,
      error: 'ファイルの内容が差分を取ったときから変わっています',
    });
  });

  it('newStringが複数箇所に一致すれば失敗を返す（全件置換も先頭のみの置換もしない）', () => {
    const result = reverseApplyEditReplace('dup\ndup', { oldString: 'x', newString: 'dup' });
    expect(result).toEqual({
      ok: false,
      error: '同じ内容が複数箇所に一致するため、どこを戻すか特定できません',
    });
  });

  it('newStringが空文字（純粋な削除編集）なら位置を一意に特定できず失敗を返す', () => {
    const result = reverseApplyEditReplace('anything', { oldString: 'removed', newString: '' });
    expect(result.ok).toBe(false);
  });
});

describe('reconstructWholeFile', () => {
  it('全て+行なら中身を復元する（add）', () => {
    const result = reconstructWholeFile('+line1\n+line2', '+');
    expect(result).toEqual({ ok: true, content: 'line1\nline2' });
  });

  it('全て-行なら中身を復元する（delete）', () => {
    const result = reconstructWholeFile('-line1\n-line2', '-');
    expect(result).toEqual({ ok: true, content: 'line1\nline2' });
  });

  it('印の付いていない行が混ざっていれば復元できない', () => {
    const result = reconstructWholeFile('+line1\nline2', '+');
    expect(result.ok).toBe(false);
  });

  it('空文字は空文字として復元する', () => {
    expect(reconstructWholeFile('', '+')).toEqual({ ok: true, content: '' });
  });
});

describe('computeDiffContents', () => {
  it('add: 現在の内容が差分どおりなら before は空文字', () => {
    const result = computeDiffContents({ kind: 'add', diff: '+line1\n+line2' }, 'line1\nline2');
    expect(result).toEqual({ ok: true, before: '', after: 'line1\nline2' });
  });

  it('add: ファイルが既に無ければ失敗を返す', () => {
    const result = computeDiffContents({ kind: 'add', diff: '+line1' }, undefined);
    expect(result.ok).toBe(false);
  });

  it('add: 現在の内容が差分と食い違えば失敗を返す', () => {
    const result = computeDiffContents({ kind: 'add', diff: '+line1' }, 'different');
    expect(result.ok).toBe(false);
  });

  it('delete: ファイルが無いことを確かめてから元の内容を返す', () => {
    const result = computeDiffContents({ kind: 'delete', diff: '-line1' }, undefined);
    expect(result).toEqual({ ok: true, before: 'line1', after: '' });
  });

  it('delete: ファイルが既に存在していれば失敗を返す', () => {
    const result = computeDiffContents({ kind: 'delete', diff: '-line1' }, 'line1');
    expect(result.ok).toBe(false);
  });

  it('update: ハンクを逆適用してbefore/afterの両方を返す', () => {
    const diff = '@@ -1,1 +1,1 @@\n-old\n+new';
    const result = computeDiffContents({ kind: 'update', diff }, 'new');
    expect(result).toEqual({ ok: true, before: 'old', after: 'new' });
  });

  it('update: ハンク見出しが無い差分は復元できない', () => {
    const result = computeDiffContents({ kind: 'update', diff: '-old\n+new' }, 'new');
    expect(result.ok).toBe(false);
  });

  it('未知の種類は復元できない', () => {
    const result = computeDiffContents({ kind: 'rename', diff: 'irrelevant' }, 'irrelevant');
    expect(result.ok).toBe(false);
  });

  describe('update: editReplace（issue #310: Claude CodeのEdit由来、ハンク見出しを持たない）', () => {
    it('newStringが1件だけ見つかればbefore/afterの両方を返す', () => {
      const result = computeDiffContents(
        {
          kind: 'update',
          diff: '-const a = 1;\n+const a = 10;',
          editReplace: { oldString: 'const a = 1;', newString: 'const a = 10;' },
        },
        'const a = 10;\nconst b = 2;',
      );
      expect(result).toEqual({
        ok: true,
        before: 'const a = 1;\nconst b = 2;',
        after: 'const a = 10;\nconst b = 2;',
      });
    });

    it('newStringが現在の内容に見つからなければ失敗を返す', () => {
      const result = computeDiffContents(
        {
          kind: 'update',
          diff: '-const a = 1;\n+const a = 10;',
          editReplace: { oldString: 'const a = 1;', newString: 'const a = 10;' },
        },
        '既に別の内容に書き換わっている',
      );
      expect(result.ok).toBe(false);
    });

    it('newStringが複数箇所に一致すれば失敗を返す（全件置換しない）', () => {
      const result = computeDiffContents(
        {
          kind: 'update',
          diff: '-x\n+dup',
          editReplace: { oldString: 'x', newString: 'dup' },
        },
        'dup\ndup',
      );
      expect(result.ok).toBe(false);
    });

    it('newStringが空文字（純粋な削除編集）なら失敗を返す', () => {
      const result = computeDiffContents(
        {
          kind: 'update',
          diff: '-removed',
          editReplace: { oldString: 'removed', newString: '' },
        },
        'anything',
      );
      expect(result.ok).toBe(false);
    });

    it('ファイルが無ければ失敗を返す', () => {
      const result = computeDiffContents(
        {
          kind: 'update',
          diff: '-const a = 1;\n+const a = 10;',
          editReplace: { oldString: 'const a = 1;', newString: 'const a = 10;' },
        },
        undefined,
      );
      expect(result.ok).toBe(false);
    });
  });
});

describe('planDiffActions', () => {
  it('add: 復元できる差分なら3操作とも出す', () => {
    const plan = planDiffActions({ kind: 'add', diff: '+line1' });
    expect(plan).toEqual({ openEditor: true, openDiff: true, revert: true, jumpToLine: 1 });
  });

  // 新規作成と確認できていないWrite由来の追加（issue #1176）。戻すと削除になるため出さない
  it('add: 新規作成と確認できていなければ戻すを出さない', () => {
    const plan = planDiffActions({ kind: 'add', diff: '+line1', createUnverified: true });
    expect(plan).toEqual({ openEditor: true, openDiff: true, revert: false, jumpToLine: 1 });
  });

  it('add: 復元できない差分は開くだけに絞る', () => {
    const plan = planDiffActions({ kind: 'add', diff: 'line1' });
    expect(plan).toEqual({ openEditor: true, openDiff: false, revert: false, jumpToLine: 1 });
  });

  it('delete: 復元できる差分は「開く」以外の2操作を出す（ファイルが無いため開けない）', () => {
    const plan = planDiffActions({ kind: 'delete', diff: '-line1' });
    expect(plan).toEqual({
      openEditor: false,
      openDiff: true,
      revert: true,
      jumpToLine: undefined,
    });
  });

  it('update: ハンクを解析できれば3操作とも出す', () => {
    const plan = planDiffActions({ kind: 'update', diff: '@@ -1,1 +2,1 @@\n-old\n+new' });
    expect(plan).toEqual({ openEditor: true, openDiff: true, revert: true, jumpToLine: 2 });
  });

  it('update: ハンクを解析できなければ開くだけに絞る', () => {
    const plan = planDiffActions({ kind: 'update', diff: '-old\n+new' });
    expect(plan).toEqual({
      openEditor: true,
      openDiff: false,
      revert: false,
      jumpToLine: undefined,
    });
  });

  it('update+移動: 開く・差分は出すが、戻すは出さない', () => {
    const plan = planDiffActions({
      kind: 'update',
      diff: '@@ -1,1 +1,1 @@\n-old\n+new',
      movePath: 'new/path.ts',
    });
    expect(plan).toEqual({ openEditor: true, openDiff: true, revert: false, jumpToLine: 1 });
  });

  it('未知の種類はエディタで開くだけに絞る', () => {
    const plan = planDiffActions({ kind: 'rename', diff: 'irrelevant' });
    expect(plan).toEqual({
      openEditor: true,
      openDiff: false,
      revert: false,
      jumpToLine: undefined,
    });
  });

  describe('update: editReplace（issue #310: Claude CodeのEdit由来）', () => {
    it('newStringが空文字でなければ、実際に一意に見つかるかを問わず構造的には3操作とも出す', () => {
      const plan = planDiffActions({
        kind: 'update',
        diff: '-const a = 1;\n+const a = 10;',
        editReplace: { oldString: 'const a = 1;', newString: 'const a = 10;' },
      });
      expect(plan).toEqual({
        openEditor: true,
        openDiff: true,
        revert: true,
        jumpToLine: undefined,
      });
    });

    it('newStringが空文字（純粋な削除編集）なら開くだけに絞る', () => {
      const plan = planDiffActions({
        kind: 'update',
        diff: '-removed',
        editReplace: { oldString: 'removed', newString: '' },
      });
      expect(plan).toEqual({
        openEditor: true,
        openDiff: false,
        revert: false,
        jumpToLine: undefined,
      });
    });

    it('移動を伴えば、開く・差分は出すが戻すは出さない', () => {
      const plan = planDiffActions({
        kind: 'update',
        diff: '-const a = 1;\n+const a = 10;',
        editReplace: { oldString: 'const a = 1;', newString: 'const a = 10;' },
        movePath: 'new/path.ts',
      });
      expect(plan).toEqual({
        openEditor: true,
        openDiff: true,
        revert: false,
        jumpToLine: undefined,
      });
    });
  });
});

describe('Codexの作成・削除の差分と末尾の改行（issue #2805）', () => {
  const contents = [
    ['末尾の改行が無い', 'a\nb'],
    ['末尾の改行が1つ', 'a\nb\n'],
    ['末尾の改行が2つ', 'a\n\n'],
    ['改行だけ', '\n'],
    ['CRLF', 'a\r\nb\r\n'],
  ] as const;

  function received(type: 'add' | 'delete', content: string) {
    const [diff] = readFileDiffs([{ path: '/a.txt', kind: { type }, diff: content }]);
    if (diff === undefined) {
      throw new Error('差分が読めない');
    }
    return diff;
  }

  it.each(contents)('add: %sファイルは、そのままの内容なら開ける', (_name, content) => {
    expect(computeDiffContents(received('add', content), content)).toEqual({
      ok: true,
      before: '',
      after: content,
    });
  });

  it.each(contents)('add: %sファイルは、末尾の改行だけが変われば断る', (_name, content) => {
    const changed = content.endsWith('\n') ? content.slice(0, -1) : `${content}\n`;
    expect(computeDiffContents(received('add', content), changed)).toEqual({
      ok: false,
      error: 'ファイルの内容が差分を取ったときから変わっています',
    });
  });

  it.each(contents)('delete: %sファイルは、消す前の内容を組み立てる', (_name, content) => {
    expect(computeDiffContents(received('delete', content), undefined)).toEqual({
      ok: true,
      before: content,
      after: '',
    });
  });

  it('会話に出す差分の本文には、印だけの行を増やさない', () => {
    expect(received('add', 'a\nb\n').diff).toBe('+a\n+b');
    expect(received('delete', 'a\nb\n').diff).toBe('-a\n-b');
  });
});

describe('Codexの移動を伴う変更の差分（issue #2813）', () => {
  // Codex 0.179.0が移動と編集を同時にしたときの形。本文の末尾に付記が付く
  const target = '/work/moved.txt';
  const body = '@@ -1,2 +1,2 @@\n a\n-b\n+B\n';

  function received(diff: string, movePath: string | null) {
    const [change] = readFileDiffs([
      { path: '/work/mv.txt', kind: { type: 'update', move_path: movePath }, diff },
    ]);
    if (change === undefined) {
      throw new Error('差分が読めない');
    }
    return change;
  }

  it('付記を除いて、移動先の今の内容から変更前を作る', () => {
    const diff = received(`${body}\n\nMoved to: ${target}`, target);
    expect(computeDiffContents(diff, 'a\nB\n')).toEqual({
      ok: true,
      before: 'a\nb\n',
      after: 'a\nB\n',
    });
  });

  it('差分は開けるが、戻す操作は今までどおり出さない', () => {
    const diff = received(`${body}\n\nMoved to: ${target}`, target);
    expect(planDiffActions(diff)).toEqual({
      openEditor: true,
      openDiff: true,
      revert: false,
      jumpToLine: 1,
    });
  });

  it('移動先の内容が差分を取ったときから変わっていれば断る', () => {
    const diff = received(`${body}\n\nMoved to: ${target}`, target);
    expect(computeDiffContents(diff, 'a\nC\n').ok).toBe(false);
  });

  it('中身の最後が付記と同じ文の行でも、その行を消さない', () => {
    const line = `Moved to: ${target}`;
    const diff = received(`@@ -1,3 +1,4 @@\n a\n \n \n+${line}\n\n\nMoved to: ${target}`, target);
    expect(computeDiffContents(diff, `a\n\n\n${line}\n`)).toEqual({
      ok: true,
      before: 'a\n\n\n',
      after: `a\n\n\n${line}\n`,
    });
  });

  it.each([
    ['移動先と違うパスの付記', target, '/work/other.txt'],
    ['移動を伴わない変更の付記', null, target],
  ])('%sは除かず、壊れた差分として断る', (_name, movePath, written) => {
    const diff = received(`${body}\n\nMoved to: ${written}`, movePath);
    expect(computeDiffContents(diff, 'a\nB\n').ok).toBe(false);
  });
});
