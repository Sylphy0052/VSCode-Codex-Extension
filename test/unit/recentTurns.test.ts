import { describe, expect, it } from 'vitest';
import type { ChatItem } from '../../src/appserver/chatState';
import { initialChatState } from '../../src/appserver/chatState';
import { ToolTimeline } from '../../src/chat/toolTimeline';
import { describeCanUseTool } from '../../src/claude/control';
import { applyStreamEvent } from '../../src/claude/streamJson';
import { isToolTurnKind } from '../../src/provider/childHistory';
import { readRecentTurns, readTurnPage, toolTimingOf } from '../../src/view/chatManagerBase';

/**
 * 統括ページのカードへ出す直近のやり取り（Issue #1260）。
 *
 * 件数は共有ディレクトリ越しに別プロセスから届くため、丸めを外すと「1件も返らない」
 * （`NaN`が比較を常に偽にする）といった、エラーにならない壊れ方をする。境界を直接なぞる。
 */

function item(kind: string, text: string, id = `${kind}-${text}`): ChatItem {
  return { id, kind, text, detail: '', status: undefined, turnId: undefined, diffs: [] };
}

const conversation = [
  item('userMessage', '1件目の質問'),
  item('agentMessage', '1件目の応答'),
  item('commandExecution', 'ls -la'),
  item('reasoning', '考え中'),
  item('userMessage', '2件目の質問'),
  item('agentMessage', '2件目の応答'),
];

describe('readRecentTurns', () => {
  it('発言・応答・ツール呼び出しを古い順で返し、思考は含めない', () => {
    expect(readRecentTurns({ items: conversation }, 10)).toEqual([
      { id: 'userMessage-1件目の質問', role: 'user', text: '1件目の質問', truncated: false },
      { role: 'agent', text: '1件目の応答', truncated: false },
      { role: 'tool', text: 'ls -la', truncated: false, title: '$ ' },
      { id: 'userMessage-2件目の質問', role: 'user', text: '2件目の質問', truncated: false },
      { role: 'agent', text: '2件目の応答', truncated: false },
    ]);
  });

  it('指定した件数だけ新しい方から取る', () => {
    expect(readRecentTurns({ items: conversation }, 2)).toEqual([
      { id: 'userMessage-2件目の質問', role: 'user', text: '2件目の質問', truncated: false },
      { role: 'agent', text: '2件目の応答', truncated: false },
    ]);
  });

  it('本文が空白だけの項目は飛ばす', () => {
    const items = [item('agentMessage', '   '), item('userMessage', '本文あり')];
    expect(readRecentTurns({ items }, 5)).toEqual([
      { id: 'userMessage-本文あり', role: 'user', text: '本文あり', truncated: false },
    ]);
  });

  it('発言には元の項目のidを付け、本文が同じでも区別する（巻き戻しの対象に使う。Issue #2160）', () => {
    const items = [item('userMessage', '同じ', 'uuid-a'), item('userMessage', '同じ', 'uuid-b')];
    expect(readRecentTurns({ items }, 5).map((t) => t.id)).toEqual(['uuid-a', 'uuid-b']);
    expect(
      readRecentTurns({ items: [item('userMessage', 'id無し', '')] }, 5)[0],
    ).not.toHaveProperty('id');
  });

  it('長い本文は切り詰めて印を立てる', () => {
    const [turn] = readRecentTurns({ items: [item('userMessage', 'あ'.repeat(8_100))] }, 1);
    expect(turn?.truncated).toBe(true);
    expect(turn?.text).toHaveLength(8_000);
  });

  it('件数は1件以上、上限以下へ丸める', () => {
    const items = Array.from({ length: 80 }, (_, i) => item('userMessage', `発言${i}`, `u${i}`));
    expect(readRecentTurns({ items }, 0)).toHaveLength(1);
    expect(readRecentTurns({ items }, -5)).toHaveLength(1);
    expect(readRecentTurns({ items }, 1000)).toHaveLength(50);
    expect(readRecentTurns({ items }, 2.7)).toHaveLength(2);
  });

  it('件数が数値として壊れていても1件は返す', () => {
    const items = [item('userMessage', '発言')];
    expect(readRecentTurns({ items }, Number.NaN)).toHaveLength(1);
    expect(readRecentTurns({ items }, Number.POSITIVE_INFINITY)).toHaveLength(1);
  });

  it('やり取りが無ければ空になる', () => {
    expect(readRecentTurns({ items: [] }, 5)).toEqual([]);
    expect(readRecentTurns({ items: [item('reasoning', '考え中')] }, 5)).toEqual([]);
  });
});

describe('readTurnPage（Issue #2157）', () => {
  const long = Array.from({ length: 130 }, (_, i) => item('userMessage', `発言${i}`, `u${i}`));

  it('beforeを辿って100件を超える会話の先頭まで遡れる', () => {
    const tail = readTurnPage({ items: long }, 50);
    expect([tail.start, tail.total, tail.turns.length]).toEqual([80, 130, 50]);
    expect(tail.turns[0]?.text).toBe('発言80');
    const seen = [...tail.turns];
    let before = tail.start;
    while (before > 0) {
      const page = readTurnPage({ items: long }, 50, before);
      expect(page.start).toBeLessThan(before);
      seen.unshift(...page.turns);
      before = page.start;
    }
    expect(seen.map((t) => t.text)).toEqual(long.map((i) => i.text));
  });

  it('beforeは0〜全件へ丸め、0なら空を返す', () => {
    expect(readTurnPage({ items: long }, 5, 0)).toEqual({ turns: [], start: 0, total: 130 });
    expect(readTurnPage({ items: long }, 5, 999).start).toBe(125);
    expect(readTurnPage({ items: long }, 5, Number.NaN).start).toBe(125);
  });

  it('本文の合計が上限を超える範囲では件数を減らす（1件目は必ず載せる）', () => {
    const items = Array.from({ length: 30 }, (_, i) =>
      item('agentMessage', 'x'.repeat(8_000), `a${i}`),
    );
    const page = readTurnPage({ items }, 50);
    expect(page.turns).toHaveLength(15);
    expect(page.start).toBe(15);
  });

  it.each([
    ['エラー', '（失敗）update a.ts'],
    ['failed', '（失敗）update a.ts'],
    ['declined', '（拒否）update a.ts'],
    ['completed', 'update a.ts'],
    ['running', 'update a.ts'],
  ])('statusが%sの変更の見出しは「%s」（Issue #2785）', (status, title) => {
    const change: ChatItem = {
      ...item('fileChange', ''),
      status,
      diffs: [
        { path: 'a.ts', kind: 'update', movePath: undefined, diff: '+b', editReplace: undefined },
      ],
    };
    expect(readTurnPage({ items: [change] }, 10).turns[0]?.title).toBe(title);
  });

  it('diffは見出しにファイル、本文にdiffを入れ、ツールの出力は短く切る', () => {
    const change: ChatItem = {
      ...item('fileChange', ''),
      diffs: [
        {
          path: 'a.ts',
          kind: 'update',
          movePath: undefined,
          diff: '-a\n+b',
          editReplace: undefined,
        },
        { path: 'b.ts', kind: 'update', movePath: 'c.ts', diff: '+c', editReplace: undefined },
      ],
    };
    const command: ChatItem = {
      ...item('commandExecution', 'y'.repeat(3_000)),
      detail: 'npm test',
    };
    const { turns } = readTurnPage({ items: [change, command, item('fileChange', '')] }, 10);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toEqual({
      role: 'diff',
      text: '-a\n+b\n+c',
      truncated: false,
      title: 'update a.ts, update b.ts → c.ts',
    });
    expect(turns[1]?.title).toBe('$ npm test');
    expect(turns[1]?.text).toHaveLength(2_000);
    expect(turns[1]?.truncated).toBe(true);
  });
});

describe('readTurnPage の実行時間（#2412）', () => {
  it('ツールの行に記録の時間を付け、記録の無い行は「記録なし」にし、発言には付けない', () => {
    const timeline = new ToolTimeline();
    const running = { ...item('commandExecution', 'npm test', 'c1'), status: 'inProgress' };
    timeline.observe({ items: [], approvals: [], prompts: [] }, 0);
    timeline.observe({ items: [running], approvals: [], prompts: [] }, 0);
    timeline.observe(
      {
        items: [running],
        approvals: [{ requestId: 1, itemId: undefined, toolItemId: 'c1' }],
        prompts: [],
      },
      2000,
    );
    timeline.observe({ items: [running], approvals: [], prompts: [] }, 5000);
    const done = { ...running, status: 'completed' };
    timeline.observe({ items: [done], approvals: [], prompts: [] }, 10_000);
    const items = [item('userMessage', '質問'), done, item('commandExecution', 'ls', 'c2')];
    const { turns } = readTurnPage({ items }, 10, undefined, (i) =>
      toolTimingOf(timeline, i, 10_000),
    );
    expect(turns[0]?.timing).toBeUndefined();
    expect(turns[1]?.timing).toMatchObject({ state: 'done', activeMs: 7000, waitingMs: 3000 });
    expect(turns[2]?.timing).toEqual({ state: 'unrecorded' });
  });

  it('記録がまだ1件も無い会話のツールは「記録なし」、時間を数えない通知の行には付けない（#2700）', () => {
    const items = [
      item('commandExecution', 'ls', 'c1'),
      item('askUserQuestion', '回答', 'q1'),
      item('subAgentActivity', '', 's1'),
    ];
    const { turns } = readTurnPage({ items }, 10, undefined, (i) => toolTimingOf(undefined, i, 0));
    expect(turns.map((t) => t.timing)).toEqual([
      { state: 'unrecorded' },
      { state: 'unrecorded' },
      undefined,
    ]);
  });

  it('Claude Codeの質問の行に、並行するコマンドがあっても回答を待った時間を出す（#2700）', () => {
    const input = {
      questions: [
        {
          question: 'どちらにしますか',
          header: '方式',
          multiSelect: false,
          options: [
            { label: 'A', description: '' },
            { label: 'B', description: '' },
          ],
        },
      ],
    };
    const timeline = new ToolTimeline(isToolTurnKind);
    const waiting = { approvals: [], prompts: [] };
    timeline.observe({ items: [], ...waiting }, 0);
    const started = applyStreamEvent(initialChatState, {
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 'bash1', name: 'Bash', input: { command: 'sleep 60' } },
          { type: 'tool_use', id: 'ask1', name: 'AskUserQuestion', input },
        ],
      },
    });
    timeline.observe({ items: started.items, ...waiting }, 1000);
    const approval = describeCanUseTool('r1', {
      tool_name: 'AskUserQuestion',
      input,
      tool_use_id: 'ask1',
    });
    timeline.observe(
      { items: started.items, approvals: approval ? [approval] : [], prompts: [] },
      1000,
    );
    timeline.observe({ items: started.items, ...waiting }, 16_000);
    const answered = applyStreamEvent(started, {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'ask1', content: 'A' }] },
    });
    timeline.observe({ items: answered.items, ...waiting }, 17_000);

    const { turns } = readTurnPage({ items: answered.items }, 10, undefined, (i) =>
      toolTimingOf(timeline, i, 17_000),
    );
    expect(turns[0]).toMatchObject({ title: '$ sleep 60', timing: { waitingMs: 0 } });
    expect(turns[1]).toMatchObject({
      role: 'tool',
      title: '質問: 方式',
      text: 'A',
      timing: { state: 'done', activeMs: 1000, waitingMs: 15_000 },
    });
  });

  it('実行中の行は計測中', () => {
    const timeline = new ToolTimeline();
    const running = { ...item('commandExecution', 'sleep', 'c1'), status: 'running' };
    timeline.observe({ items: [], approvals: [], prompts: [] }, 0);
    timeline.observe({ items: [running], approvals: [], prompts: [] }, 1000);
    const { turns } = readTurnPage({ items: [running] }, 10, undefined, (i) =>
      toolTimingOf(timeline, i, 3000),
    );
    expect(turns[0]?.timing?.state).toBe('running');
    expect(turns[0]?.timing?.activeMs).toBeUndefined();
  });

  it('ファイル変更の行にだけ復元点を載せる（#2419）', () => {
    const change: ChatItem = {
      ...item('fileChange', '', 'f1'),
      diffs: [
        { path: 'a.txt', kind: 'update', movePath: undefined, diff: '+a', editReplace: undefined },
      ],
    };
    const command = item('commandExecution', 'ls', 'c1');
    const view = { files: [{ path: 'a.txt' }], complete: true };
    const { turns } = readTurnPage({ items: [change, command] }, 10, undefined, undefined, (i) =>
      i.id === 'f1' || i.id === 'c1' ? view : undefined,
    );
    expect(turns[0]?.checkpoint).toEqual(view);
    expect(turns[1]?.checkpoint).toBeUndefined();
  });
});

describe('子（subagent）の印（Issue #2424）', () => {
  const tool = (over: Partial<ChatItem>): ChatItem => ({
    ...item('mcpToolCall', '', 'x'),
    ...over,
  });

  it('Claudeの子の中の操作と、親側のAgent項目に印を付ける', () => {
    const turns = readRecentTurns(
      {
        items: [
          tool({ id: 'agent1', detail: 'Agent: review', status: 'running' }),
          tool({ id: 'c1', detail: 'Read', parentToolUseId: 'agent1' }),
          tool({ id: 'p1', detail: 'Other' }),
        ],
      },
      10,
    );
    expect(turns[0]?.children).toEqual([
      { id: 'agent1', eventId: 'agent1', root: true, status: 'running' },
    ]);
    expect(turns[1]?.children).toEqual([{ id: 'agent1', eventId: 'c1' }]);
    expect(turns[2]?.children).toBeUndefined();
  });

  it('Claudeの子のEdit（diffの行）にも印を付ける', () => {
    const turns = readRecentTurns(
      {
        items: [
          {
            ...item('fileChange', '', 'f1'),
            parentToolUseId: 'agent1',
            diffs: [
              {
                kind: 'update',
                path: 'a.ts',
                diff: '+x',
                movePath: undefined,
                editReplace: undefined,
              },
            ],
          },
        ],
      },
      10,
    );
    expect(turns[0]?.role).toBe('diff');
    expect(turns[0]?.children).toEqual([{ id: 'agent1', eventId: 'f1' }]);
  });

  it('長すぎる・改行入りのClaudeの子idは印に載せない', () => {
    const turns = readRecentTurns(
      {
        items: [
          tool({ id: 'c1', detail: 'Read', parentToolUseId: 'x'.repeat(257) }),
          tool({ id: 'c2', detail: 'Read', parentToolUseId: 'a\nb' }),
          tool({ id: 'x'.repeat(257), detail: 'Agent: review', status: 'running' }),
        ],
      },
      10,
    );
    expect(turns.map((t) => t.children)).toEqual([undefined, undefined, undefined]);
  });

  it('長すぎる・改行入りのCodex threadIdは印に載せない', () => {
    const turns = readRecentTurns(
      {
        items: [
          tool({
            id: 'ca',
            kind: 'collabAgentToolCall',
            agents: [
              { threadId: 'ok', status: 'running' },
              { threadId: 'x'.repeat(257), status: 'running' },
              { threadId: 'a\nb', status: 'running' },
            ],
          }),
        ],
      },
      10,
    );
    expect(turns[0]?.children?.map((c) => c.id)).toEqual(['ok']);
  });

  it('Codexのagentsを子thread単位の印にし、状態を写す', () => {
    const turns = readRecentTurns(
      {
        items: [
          tool({
            id: 'ca',
            kind: 'collabAgentToolCall',
            detail: 'エージェントを起動',
            agents: [
              { threadId: 'a', status: 'pendingInit' },
              { threadId: 'b', status: 'shutdown' },
              { threadId: 'c', status: 'errored' },
              { threadId: 'd', status: undefined },
            ],
          }),
        ],
      },
      10,
    );
    expect(turns[0]?.children?.map((c) => [c.id, c.status])).toEqual([
      ['a', 'running'],
      ['b', 'completed'],
      ['c', 'stopped'],
      ['d', 'unknown'],
    ]);
  });
});
