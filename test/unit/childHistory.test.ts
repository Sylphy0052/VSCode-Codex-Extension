import { describe, expect, it } from 'vitest';
import type { ChatItem } from '../../src/appserver/chatState';
import {
  childHistoryPage,
  readChildHistoryResult,
  type ChildHistoryResult,
} from '../../src/provider/childHistory';

/**
 * 子（subagent）の全文のページ分割（Issue #2438）。期待値は仕様（末尾から・cursorより前・
 * 上限・除外する種類）から決める。
 */

function item(kind: string, text: string, id: string, extra: Partial<ChatItem> = {}): ChatItem {
  return {
    id,
    kind,
    text,
    detail: '',
    status: undefined,
    turnId: undefined,
    diffs: [],
    ...extra,
  };
}

function numbered(count: number): ChatItem[] {
  return Array.from({ length: count }, (_, i) =>
    item(i % 2 === 0 ? 'userMessage' : 'agentMessage', `発言${String(i)}`, `m${String(i)}`),
  );
}

function page(result: ChildHistoryResult) {
  if (!result.ok) {
    throw new Error(`失敗: ${result.code}`);
  }
  return result.page;
}

describe('childHistoryPage', () => {
  it('末尾から返し、古い側が残るときだけnextCursorに最も古い発言のidを入れる', () => {
    const first = page(childHistoryPage(numbered(5), undefined, 2));
    expect(first.messages.map((m) => m.id)).toEqual(['m3', 'm4']);
    expect(first.nextCursor).toBe('m3');
    expect(first.coverage).toMatchObject({ start: 3, end: 5, total: 5 });
  });

  it('cursorより前のページを返し、先頭まで届いたらnextCursorが無い', () => {
    const second = page(childHistoryPage(numbered(5), 'm3', 2));
    expect(second.messages.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(second.nextCursor).toBe('m1');
    const last = page(childHistoryPage(numbered(5), 'm1', 2));
    expect(last.messages.map((m) => m.id)).toEqual(['m0']);
    expect(last.nextCursor).toBeUndefined();
    expect(last.coverage).toMatchObject({ start: 0, end: 1, total: 5 });
  });

  it('一覧に無いcursorはstaleにする', () => {
    expect(childHistoryPage(numbered(3), 'gone', 2)).toMatchObject({ ok: false, code: 'stale' });
  });

  it('件数は1〜50に丸める', () => {
    expect(page(childHistoryPage(numbered(80), undefined, 500)).messages).toHaveLength(50);
    expect(page(childHistoryPage(numbered(80), undefined, 0)).messages).toHaveLength(1);
    expect(page(childHistoryPage(numbered(80), undefined, Number.NaN)).messages).toHaveLength(50);
  });

  it('同じidが並んだら2件目以降に連番を付け、ページをまたいでも同じidになる', () => {
    const items = [
      item('agentMessage', '一', 'dup'),
      item('agentMessage', '二', 'dup'),
      item('agentMessage', '三', 'dup'),
    ];
    const all = page(childHistoryPage(items, undefined, 10));
    expect(all.messages.map((m) => m.id)).toEqual(['dup', 'dup#2', 'dup#3']);
    const tail = page(childHistoryPage(items, undefined, 1));
    expect(tail.messages.map((m) => m.id)).toEqual(['dup#3']);
    const before = page(childHistoryPage(items, tail.nextCursor, 1));
    expect(before.messages.map((m) => [m.id, m.text])).toEqual([['dup#2', '二']]);
  });

  it('推論と注入は載せず、推論は件数だけcoverageに入れる', () => {
    const items = [
      item('userMessage', '依頼', 'u'),
      item('reasoning', '考え', 'r1'),
      item('reasoning', '考え2', 'r2'),
      item('skillContext', '注入本文', 's'),
      item('agentMessage', '返答', 'a'),
      item('agentMessage', '   ', 'blank'),
    ];
    const result = page(childHistoryPage(items, undefined, 10));
    expect(result.messages.map((m) => m.id)).toEqual(['u', 'a']);
    expect(result.coverage).toMatchObject({ total: 2, omittedReasoning: 2 });
  });

  it('最初の項目が依頼文でなければrequestMissingにする', () => {
    expect(
      page(childHistoryPage([item('agentMessage', '返答', 'a')], undefined, 5)).coverage
        .requestMissing,
    ).toBe(true);
    expect(page(childHistoryPage(numbered(2), undefined, 5)).coverage.requestMissing).toBe(false);
  });

  it('ツール・差分は同じidが親にあるときだけinParentにし、発言は親の起動項目の本文に行単位で出ているときだけinParentにする', () => {
    const items = [
      item('userMessage', '依頼', 'u'),
      item('commandExecution', 'ok', 't1', { detail: 'ls' }),
      item('commandExecution', 'ok', 't2', { detail: 'pwd' }),
      item('agentMessage', '  最終報告  ', 'a'),
    ];
    const result = page(
      childHistoryPage(items, undefined, 10, {
        itemIds: new Set(['t1']),
        rootTexts: ['先頭\n最終報告\n末尾'],
      }),
    );
    expect(result.messages.map((m) => [m.id, m.inParent])).toEqual([
      ['u', false],
      ['t1', true],
      ['t2', false],
      ['a', true],
    ]);
  });

  it('短い発言が親の本文の一部に当たるだけでは、inParentにしない', () => {
    const items = [item('agentMessage', 'OK', 'a'), item('agentMessage', '1行目\n2行目', 'b')];
    const of = (root: string) =>
      page(
        childHistoryPage(items, undefined, 10, { itemIds: new Set(), rootTexts: [root] }),
      ).messages.map((m) => m.inParent);
    expect(of('BOOKを読んだ。OKです')).toEqual([false, false]);
    expect(of('1行目\n2行目の続き')).toEqual([false, false]);
    expect(of('OK')).toEqual([true, false]);
    expect(of('1行目\n2行目\n\n付記')).toEqual([false, true]);
    // Claude Codeは子の最終報告に前置きを付け、各行を字下げして親へ渡す
    expect(of('前置き\n\n  1行目\n\n  2行目\n\n付記')).toEqual([false, true]);
  });

  it('上限: 発言10万字・ツール出力2,000字・見出し500字で切り、切ったものに印を付ける', () => {
    const items = [
      item('agentMessage', 'あ'.repeat(100_001), 'long'),
      item('commandExecution', 'x'.repeat(2_001), 'tool', { detail: 'y'.repeat(600) }),
    ];
    const [message, tool] = page(childHistoryPage(items, undefined, 10)).messages;
    expect(message?.text).toHaveLength(100_000);
    expect(message?.truncated).toBe(true);
    expect(tool?.text).toHaveLength(2_000);
    expect(tool?.truncated).toBe(true);
    expect(tool?.title?.length).toBe(500);
  });

  it('1ページの本文が12万字を超える手前で止め、最低1件は返す', () => {
    const big = (id: string) => item('agentMessage', 'あ'.repeat(70_000), id);
    const result = page(childHistoryPage([big('a'), big('b'), big('c')], undefined, 50));
    expect(result.messages.map((m) => m.id)).toEqual(['c']);
    expect(result.nextCursor).toBe('c');
    const huge = page(
      childHistoryPage([item('agentMessage', 'あ'.repeat(100_000), 'h')], undefined, 50),
    );
    expect(huge.messages).toHaveLength(1);
  });

  it('subAgentActivityは通知としてツール扱いで載せる', () => {
    const result = page(
      childHistoryPage(
        [item('subAgentActivity', 'エージェントスレッド: x', 'n', { detail: 'root/a' })],
        undefined,
        5,
      ),
    );
    expect(result.messages[0]).toMatchObject({ role: 'tool', title: 'エージェント: root/a' });
  });
});

describe('readChildHistoryResult', () => {
  const good = {
    ok: true,
    page: {
      messages: [{ id: 'a', role: 'agent', text: 't', truncated: false, inParent: true }],
      coverage: { start: 0, end: 1, total: 1, omittedReasoning: 0, requestMissing: false },
    },
  };

  it('正しい形はそのまま通す', () => {
    expect(readChildHistoryResult(good)).toEqual(good);
  });

  it.each([
    ['空のオブジェクト', {}],
    ['messagesが配列でない', { ok: true, page: { ...good.page, messages: 'x' } }],
    [
      '未知のrole',
      {
        ok: true,
        page: { ...good.page, messages: [{ ...good.page.messages[0], role: 'system' }] },
      },
    ],
    [
      'coverageのstartがendより大きい',
      { ok: true, page: { ...good.page, coverage: { ...good.page.coverage, start: 2 } } },
    ],
    [
      '件数と範囲が食い違う',
      {
        ok: true,
        page: { ...good.page, coverage: { ...good.page.coverage, end: 2, total: 2 } },
      },
    ],
    ['先頭まで届いているのに続きがある', { ok: true, page: { ...good.page, nextCursor: 'a' } }],
    [
      '続きがあるはずなのにnextCursorが無い',
      {
        ok: true,
        page: { ...good.page, coverage: { ...good.page.coverage, start: 1, end: 2, total: 2 } },
      },
    ],
    [
      '本文が上限超え',
      {
        ok: true,
        page: {
          ...good.page,
          messages: [{ ...good.page.messages[0], text: 'a'.repeat(100_001) }],
        },
      },
    ],
    ['未知のcode', { ok: false, code: 'weird', reason: 'x' }],
  ])('壊れた形（%s）は空の成功にせずundefinedにする', (_name, value) => {
    expect(readChildHistoryResult(value)).toBeUndefined();
  });

  it('失敗の理由は届いた文を使わず定型文に置き換える', () => {
    const result = readChildHistoryResult({
      ok: false,
      code: 'failed',
      reason: '/home/someone/secret.json の読み取りに失敗',
    });
    expect(result).toMatchObject({ ok: false, code: 'failed' });
    expect(JSON.stringify(result)).not.toContain('/home');
  });
});
