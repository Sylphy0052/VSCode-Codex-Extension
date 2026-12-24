import { describe, expect, it } from 'vitest';
import { MAX_OUTPUT_CHARS, MAX_TODO_HISTORY, type ChatState } from '../../src/appserver/chatState';
import {
  appendResultFailureNotice,
  applyStreamEvent,
  initialClaudeState,
} from '../../src/claude/streamJson';
import { collectCommandEvidence } from '../../src/loop/goalLoop';
import { consumeNdjson } from '../../src/util/ndjson';

const ID = 'e71f0acf-2b5b-4ea5-b6c7-24ca8d7668f9';

const apply = (events: Record<string, unknown>[]) =>
  events.reduce((state, event) => applyStreamEvent(state, event), initialClaudeState);

describe('consumeNdjson', () => {
  it('完成した行だけ返し、途中の行は残す', () => {
    const { values, rest } = consumeNdjson('{"a":1}\n{"b":2}\n{"c":');
    expect(values).toEqual([{ a: 1 }, { b: 2 }]);
    expect(rest).toBe('{"c":');
  });

  it('壊れた行と空行を捨てる', () => {
    const { values } = consumeNdjson('not json\n\n{"a":1}\n[1,2]\n');
    expect(values).toEqual([{ a: 1 }]);
  });
});

describe('applyStreamEvent', () => {
  it('system/init でセッションidが確定する', () => {
    const state = apply([{ type: 'system', subtype: 'init', session_id: ID, model: 'opus' }]);
    expect(state.threadId).toBe(ID);
    expect(state.busy).toBe(true);
  });

  it('assistantのテキストを項目にする', () => {
    const state = apply([
      {
        type: 'assistant',
        message: { id: 'm1', content: [{ type: 'text', text: '直します' }] },
      },
    ]);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]?.kind).toBe('agentMessage');
    expect(state.items[0]?.text).toBe('直します');
  });

  it('確定した応答の推奨行を項目へ載せる。推奨行が無ければ載せない（Issue #2056）', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'text', text: '推奨: model=opus / effort=xhigh (設計判断)' },
            { type: 'text', text: '普通の文' },
          ],
        },
      },
    ]);
    expect(state.items[0]?.profileRecommendation).toEqual({ model: 'opus', effort: 'xhigh' });
    expect(state.items[1]?.profileRecommendation).toBeUndefined();
  });

  it('1メッセージ内の複数テキストを別々の項目にする', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'text', text: '一つ目' },
            { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a' } },
            { type: 'text', text: '二つ目' },
          ],
        },
      },
    ]);
    expect(state.items.map((i) => i.text)).toEqual(['一つ目', '', '二つ目']);
  });

  it('thinkingをreasoningとして扱う', () => {
    const state = apply([
      {
        type: 'assistant',
        message: { id: 'm1', content: [{ type: 'thinking', thinking: '考え中' }] },
      },
    ]);
    expect(state.items[0]?.kind).toBe('reasoning');
  });

  it('tool_useとtool_resultを1つの項目に束ねる', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: '2 passed', is_error: false },
          ],
        },
      },
    ]);

    expect(state.items).toHaveLength(1);
    expect(state.items[0]?.kind).toBe('commandExecution');
    expect(state.items[0]?.detail).toBe('npm test');
    expect(state.items[0]?.text).toBe('2 passed');
    expect(state.items[0]?.status).toBe('completed');
  });

  it('長すぎるツール結果は末尾を残して切り詰める', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cat big.log' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: 'x'.repeat(MAX_OUTPUT_CHARS + 50) + 'tail',
            },
          ],
        },
      },
    ]);
    expect(state.items[0]?.text).toHaveLength(MAX_OUTPUT_CHARS);
    expect(state.items[0]?.text.endsWith('tail')).toBe(true);
    expect(state.items[0]?.truncated).toBe(true);
  });

  it('ツールが読んだ画像を項目に持たせる', () => {
    // 実測: Read でpngを読ませると image ブロックが base64 で返る
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/tmp/dot.png' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: [
                {
                  type: 'image',
                  source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0K' },
                },
              ],
            },
          ],
        },
      },
    ]);
    expect(state.items[0]?.images).toEqual([
      { dataUrl: 'data:image/png;base64,iVBORw0K', path: undefined, alt: 'ツールが読んだ画像' },
    ]);
  });

  it('失敗したツール結果に印を付ける', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'false' } }],
        },
      },
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'failed', is_error: true }],
        },
      },
    ]);
    expect(state.items[0]?.status).toBe('エラー');
  });

  // Bashが0以外で終わると、本文の先頭に `Exit code N` が付く（実測、issue #1375）
  it('Bashの失敗は本文の終了コードを exit N として持つ', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo ng; exit 3' } },
            { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/x' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'Exit code 3\nng', is_error: true },
          ],
        },
        tool_use_result: 'Error: Exit code 3\nng',
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't2', content: 'Exit code 1', is_error: true },
          ],
        },
      },
    ]);
    expect(state.items[0]?.status).toBe('exit 3');
    // コマンド以外のツールは本文が同じ形でも読み替えない
    expect(state.items[1]?.status).toBe('エラー');
  });

  // 実測したstream-jsonをそのまま畳み込み、ゴール駆動ループの証拠まで通す（issue #1375）
  it('Claude Bashの終了項目が証拠台帳に入り、成功は pass にならない', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo ok' } }],
        },
      },
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok', is_error: false }],
        },
        tool_use_result: {
          stdout: 'ok',
          stderr: '',
          interrupted: false,
          isImage: false,
          noOutputExpected: false,
        },
      },
      {
        type: 'assistant',
        message: {
          id: 'm2',
          content: [
            { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'echo ng; exit 3' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't2', content: 'Exit code 3\nng', is_error: true },
          ],
        },
        tool_use_result: 'Error: Exit code 3\nng',
      },
    ]);
    const evidence = collectCommandEvidence(state.items, new Set(), 1);
    expect(evidence.map((e) => ({ source: e.source, status: e.status }))).toEqual([
      { source: 'echo ok', status: 'unknown' },
      { source: 'echo ng; exit 3', status: 'fail' },
    ]);
  });

  // 起動直後に成功のtool_resultが返るため、終わったものとして扱わない（issue #1385）
  it('バックグラウンド実行のBashは background になり、証拠台帳に入らない', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            {
              type: 'tool_use',
              id: 't1',
              name: 'Bash',
              input: { command: 'sleep 30', run_in_background: true },
            },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: 'Command running in background with ID: b1',
              is_error: false,
            },
          ],
        },
      },
      { type: 'result', subtype: 'success', result: 'started' },
    ]);
    expect(state.items[0]?.background).toBe(true);
    // ターンが終わってもinterruptedへは変えない（tool_resultは届いている）
    expect(state.items[0]?.status).toBe('background');
    expect(collectCommandEvidence(state.items, new Set(), 1)).toEqual([]);
  });

  it('バックグラウンド実行のBashでも、起動の失敗は通常の失敗として扱う', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            {
              type: 'tool_use',
              id: 't1',
              name: 'Bash',
              input: { command: 'x', run_in_background: true },
            },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'Exit code 2', is_error: true },
          ],
        },
      },
    ]);
    expect(state.items[0]?.status).toBe('exit 2');
  });

  it('ターン終了時にtool_resultが届いていないBashは interrupted になり、pass にならない', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } },
            { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/x' } },
          ],
        },
      },
      { type: 'result', subtype: 'error_during_execution', is_error: true },
    ]);
    expect(state.items[0]?.status).toBe('interrupted');
    // コマンド以外のツールは対象にしない
    expect(state.items[1]?.status).toBe('running');
    const evidence = collectCommandEvidence(state.items, new Set(), 1);
    expect(evidence.map((e) => ({ source: e.source, status: e.status }))).toEqual([
      { source: 'npm test', status: 'unknown' },
    ]);
  });

  // Web検索の結果（issue #18）。ライブのstream-jsonでも同じ tool_use_result を実測している
  // （transcript.tsのテストと同じ実測データ）ため、履歴の読み直しと同じ経路で拾えることを確かめる
  it('WebSearchのtool_use_resultから検索結果を積む', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [{ type: 'tool_use', id: 't1', name: 'WebSearch', input: { query: 'q' } }],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content:
                'Web search results for query: "q"\n\nLinks: [{"title":"A","url":"https://a.example"}]',
              is_error: false,
            },
          ],
        },
        tool_use_result: {
          query: 'q',
          results: [
            { tool_use_id: 'srvtoolu_1', content: [{ title: 'A', url: 'https://a.example' }] },
          ],
        },
      },
    ]);
    expect(state.items[0]).toMatchObject({
      kind: 'webSearch',
      detail: 'q',
      searchResults: [{ title: 'A', url: 'https://a.example' }],
    });
  });

  // Writeの新規作成と上書き（issue #1176）。履歴の読み直しと同じ結果になることを確かめる
  it('Writeのtool_use_resultがupdateなら上書き前の内容を持つupdateへ組み直す', () => {
    const write = {
      type: 'assistant',
      message: {
        id: 'm1',
        content: [
          {
            type: 'tool_use',
            id: 't1',
            name: 'Write',
            input: { file_path: '/work/a.ts', content: 'new1' },
          },
        ],
      },
    };
    const running = apply([write]);
    expect(running.items[0]?.diffs[0]).toMatchObject({ kind: 'add', createUnverified: true });

    const state = apply([
      write,
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok', is_error: false }],
        },
        tool_use_result: {
          type: 'update',
          filePath: '/work/a.ts',
          originalFile: 'old1',
          content: 'new1',
        },
      },
    ]);
    expect(state.items[0]?.diffs[0]).toMatchObject({
      kind: 'update',
      diff: '-old1\n+new1',
      editReplace: { oldString: 'old1', newString: 'new1' },
    });
    expect(state.items[0]?.diffs[0]?.createUnverified).toBeUndefined();
  });

  it('WebFetchはtool_use_resultにresultsが無いためsearchResultsが空のまま', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'tool_use', id: 't1', name: 'WebFetch', input: { url: 'https://a.example' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 't1', content: '# 本文', is_error: false }],
        },
        tool_use_result: {
          bytes: 100,
          code: 200,
          codeText: 'OK',
          result: '# 本文',
          durationMs: 10,
          url: 'https://a.example',
        },
      },
    ]);
    expect(state.items[0]).toMatchObject({ kind: 'webSearch', detail: 'https://a.example' });
    expect(state.items[0]?.searchResults).toEqual([]);
  });

  it('部分メッセージのデルタを積む', () => {
    const state = apply([
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        },
        parent_tool_use_id: null,
        uuid: 'u1',
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'こん' },
        },
        uuid: 'u1',
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'にちは' },
        },
        uuid: 'u1',
      },
    ]);

    expect(state.items).toHaveLength(1);
    expect(state.items[0]?.text).toBe('こんにちは');
  });

  it('ストリーミングの断片を1つの項目にまとめる', () => {
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      {
        type: 'stream_event',
        uuid: 'u1',
        event: { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } },
      },
      {
        type: 'stream_event',
        uuid: 'u2',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      },
      {
        type: 'stream_event',
        uuid: 'u3',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'こ' } },
      },
      {
        type: 'stream_event',
        uuid: 'u4',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'んにちは' },
        },
      },
    ]);
    const messages = state.items.filter((i) => i.kind === 'agentMessage');
    expect(messages).toHaveLength(1);
    expect(messages[0]?.text).toBe('こんにちは');
  });

  it('完成メッセージがストリーミング中の項目を置き換える', () => {
    // assistant は message.id を持つ。断片と同じ項目でなければ二重に出る
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      {
        type: 'stream_event',
        uuid: 'u1',
        event: { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } },
      },
      {
        type: 'stream_event',
        uuid: 'u2',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      },
      {
        type: 'stream_event',
        uuid: 'u3',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'こ' } },
      },
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          role: 'assistant',
          content: [{ type: 'text', text: 'こんにちは' }],
        },
      },
    ]);
    const messages = state.items.filter((i) => i.kind === 'agentMessage');
    expect(messages).toHaveLength(1);
    expect(messages[0]?.text).toBe('こんにちは');
  });

  it('message_startが無い次ターンでも前ターンの断片を上書きしない', () => {
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      {
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: '前の応答' },
        },
      },
      {
        type: 'assistant',
        message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: '前の応答' }] },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: '次の応答' },
        },
      },
      {
        type: 'assistant',
        message: { id: 'msg_2', role: 'assistant', content: [{ type: 'text', text: '次の応答' }] },
      },
    ]);

    const messages = state.items.filter((i) => i.kind === 'agentMessage');
    expect(messages).toHaveLength(2);
    expect(messages.map((i) => i.text)).toEqual(['前の応答', '次の応答']);
    expect(messages[1]?.id).toBe('msg_2:text:0');
  });

  it('message_startと完成メッセージのIDが異なっても断片を置き換える', () => {
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      {
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: { id: 'partial_msg', role: 'assistant', content: [] },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: '応答' },
        },
      },
      {
        type: 'assistant',
        message: {
          id: 'complete_msg',
          role: 'assistant',
          content: [{ type: 'text', text: '応答' }],
        },
      },
    ]);

    const messages = state.items.filter((i) => i.kind === 'agentMessage');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ id: 'complete_msg:text:0', text: '応答' });
  });

  it('assistantがブロックごとに分かれて届いても断片と同じ項目に収める', () => {
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      {
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '' },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: '考え中' },
        },
      },
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          role: 'assistant',
          content: [{ type: 'thinking', thinking: '考え中' }],
        },
      },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'text_delta', text: '直します' },
        },
      },
      {
        type: 'assistant',
        message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: '直します' }] },
      },
    ]);

    const messages = state.items.filter((i) => i.kind === 'agentMessage');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ id: 'msg_1:text:1', text: '直します' });
    const thinking = state.items.filter((i) => i.kind === 'reasoning');
    expect(thinking).toHaveLength(1);
    expect(thinking[0]).toMatchObject({ id: 'msg_1:thinking:0', text: '考え中' });
  });

  it('rate_limit_event から制限の状態を取り込む', () => {
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      {
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'allowed',
          resetsAt: 1786342200,
          rateLimitType: 'five_hour',
        },
      },
    ]);
    expect(state.usage).toEqual({
      usedPercent: undefined,
      resetsAt: 1786342200,
      limitLabel: '5時間',
      limited: false,
    });
  });

  it('制限に到達した rate_limit_event を limited として扱う', () => {
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      {
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', resetsAt: 1786342200, rateLimitType: 'seven_day' },
      },
    ]);
    expect(state.usage?.limited).toBe(true);
    expect(state.usage?.limitLabel).toBe('週次');
  });

  it('未知の制限種別はそのまま表示名にする', () => {
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      {
        type: 'rate_limit_event',
        rate_limit_info: { status: 'allowed', rateLimitType: 'monthly' },
      },
    ]);
    expect(state.usage?.limitLabel).toBe('monthly');
    expect(state.usage?.resetsAt).toBeUndefined();
  });

  it('result で応答中を解除する', () => {
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      {
        type: 'result',
        subtype: 'success',
        usage: { input_tokens: 100, output_tokens: 50 },
        total_cost_usd: 0.01,
      },
    ]);
    expect(state.busy).toBe(false);
    expect(state.turnFailed).toBe(false);
  });

  it('is_error や success 以外のsubtypeを失敗として残す', () => {
    const byFlag = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      { type: 'result', subtype: 'success', is_error: true },
    ]);
    expect(byFlag.turnFailed).toBe(true);

    const bySubtype = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      { type: 'result', subtype: 'error_during_execution' },
    ]);
    expect(bySubtype.turnFailed).toBe(true);

    // 次のターンが始まれば消える
    const next = applyStreamEvent(bySubtype, { type: 'system', subtype: 'init', session_id: ID });
    expect(next.turnFailed).toBe(false);
  });

  it('ユーザー発言をそのまま項目にする（replay-user-messages）', () => {
    const state = apply([
      {
        type: 'user',
        uuid: 'u1',
        message: { content: [{ type: 'text', text: '直して' }] },
      },
    ]);
    expect(state.items[0]?.kind).toBe('userMessage');
    expect(state.items[0]?.text).toBe('直して');
  });

  it('ユーザーが送った画像を項目にする（issue #690）', () => {
    const state = apply([
      {
        type: 'user',
        uuid: 'u1',
        message: {
          content: [
            { type: 'text', text: '見て' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0K' },
            },
          ],
        },
      },
    ]);
    expect(state.items[0]?.kind).toBe('userMessage');
    expect(state.items[0]?.text).toBe('見て');
    expect(state.items[0]?.images).toEqual([
      { dataUrl: 'data:image/png;base64,iVBORw0K', path: undefined, alt: '送った画像' },
    ]);
  });

  it('テキストなし・画像だけの送信でも項目にする', () => {
    const state = apply([
      {
        type: 'user',
        uuid: 'u1',
        message: {
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0K' },
            },
          ],
        },
      },
    ]);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]?.text).toBe('');
    expect(state.items[0]?.images).toHaveLength(1);
  });

  it('Skillツールが注入するSKILL.md本文をskillContextとして畳む（issue #691）', () => {
    const state = apply([
      {
        type: 'user',
        uuid: 'u1',
        isMeta: true,
        sourceToolUseID: 'toolu_01abc',
        message: { content: [{ type: 'text', text: 'SKILL.mdの内容' }] },
      },
    ]);
    expect(state.items[0]?.kind).toBe('skillContext');
    expect(state.items[0]?.text).toBe('SKILL.mdの内容');
  });

  it('skillContextに起動時刻を持たせ、届き直しても最初の時刻を保つ（Issue #2173）', () => {
    const event = {
      type: 'user',
      uuid: 'u1',
      isMeta: true,
      sourceToolUseID: 'toolu_01abc',
      timestamp: '2026-11-26T01:02:03.000Z',
      message: { content: [{ type: 'text', text: 'SKILL.mdの内容' }] },
    };
    const state = apply([event, { ...event, timestamp: '2026-11-26T09:00:00.000Z' }]);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]?.skillLaunchedAt).toBe(Date.parse('2026-11-26T01:02:03.000Z'));
  });

  it('時刻の無いskillContextは受け取った時刻を持ち、通常の発言は持たない（Issue #2173）', () => {
    const before = Date.now();
    const state = apply([
      {
        type: 'user',
        uuid: 'u1',
        isMeta: true,
        sourceToolUseID: 'toolu_01abc',
        message: { content: [{ type: 'text', text: 'SKILL.mdの内容' }] },
      },
      {
        type: 'user',
        uuid: 'u2',
        message: { content: [{ type: 'text', text: 'ふつうの発言' }] },
      },
    ]);
    expect(state.items[0]?.skillLaunchedAt).toBeGreaterThanOrEqual(before);
    expect(state.items[1]?.kind).toBe('userMessage');
    expect(state.items[1]).not.toHaveProperty('skillLaunchedAt');
  });

  it('slash command起動でsourceToolUseIDが無くてもskillContextにする（issue #889）', () => {
    const state = apply([
      {
        type: 'user',
        uuid: 'u1',
        isMeta: true,
        message: {
          content: [
            {
              type: 'text',
              text: 'Base directory for this skill: /home/u/.claude/skills/gitlab-cleanup\n\n# gitlab-cleanup',
            },
          ],
        },
      },
    ]);
    expect(state.items[0]?.kind).toBe('skillContext');
    expect(state.items[0]?.detail).toBe('gitlab-cleanup');
  });

  it('sourceToolUseID無しのisMeta（caveat等）はSkillの本文にせず、発言としても積まない（Issue #2828）', () => {
    const state = apply([
      {
        type: 'user',
        uuid: 'u1',
        isMeta: true,
        message: { content: [{ type: 'text', text: '<local-command-caveat>Caveat</...>' }] },
      },
    ]);
    expect(state.items).toEqual([]);
  });

  it('isMetaが無くisSyntheticだけの注入も畳む（issue #934、動作中のstream-jsonの実態）', () => {
    const state = apply([
      {
        type: 'user',
        uuid: 'u1',
        isSynthetic: true,
        message: {
          content: [
            {
              type: 'text',
              text: 'Base directory for this skill: /home/u/.claude/skills/ask-chatgpt\n\n# ask-chatgpt',
            },
          ],
        },
      },
    ]);
    expect(state.items[0]?.kind).toBe('skillContext');
    expect(state.items[0]?.detail).toBe('ask-chatgpt');
  });

  it('再実行時の注記も畳み、見出しにskill名を出す（issue #934）', () => {
    const notes = [
      '(Re-invocation of /ask-chatgpt — the skill instructions were previously loaded; the arguments or dynamic output below are new.)',
      '(Re-invocation of /ask-chatgpt — the previously loaded copy was truncated by compaction; the full instructions follow.)',
      'Skill /ask-chatgpt was loaded earlier (see the invoked-skills reminder above); this is a NEW invocation — follow those instructions now, including any setup steps.',
      'Skill /ask-chatgpt is already loaded above; instructions unchanged.',
    ];
    for (const [index, text] of notes.entries()) {
      const state = apply([
        {
          type: 'user',
          uuid: `u${index}`,
          isSynthetic: true,
          message: { content: [{ type: 'text', text }] },
        },
      ]);
      expect(state.items[0]?.kind).toBe('skillContext');
      expect(state.items[0]?.detail).toBe('ask-chatgpt');
    }
  });

  it('isSyntheticでも書き出しが合わない合成メッセージはSkillの本文にせず、発言としても積まない（issue #934、Issue #2828）', () => {
    const state = apply([
      {
        type: 'user',
        uuid: 'u1',
        isSynthetic: true,
        message: { content: [{ type: 'text', text: 'No response requested.' }] },
      },
    ]);
    expect(state.items).toEqual([]);
  });

  describe('CLIが差し込んだ行（Issue #2828）', () => {
    /** 送った発言のエコー（`--replay-user-messages`）。 */
    const ownMessage = {
      type: 'user',
      uuid: 'own-1',
      isReplay: true,
      parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'text', text: '1から400まで書いて' }] },
    };
    /** 応答が途中で切れたときにCLIが足す行（CLI 2.1.354で実測した形）。 */
    const cutOffNotice = {
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Your response above was cut off mid-stream. Resume directly from where it stops — no apology, no recap. If none of it survived, answer the request from the start.',
          },
        ],
      },
      parent_tool_use_id: null,
      session_id: 's1',
      uuid: 'cut-1',
      timestamp: '2026-12-24T20:30:44.450Z',
      isSynthetic: true,
    };
    const userMessages = (state: ChatState) => state.items.filter((i) => i.kind === 'userMessage');
    const contents = (state: ChatState) => state.items.map((i) => [i.kind, i.text, i.detail]);
    /** 別のセッションからの連絡（CLI 2.1.354で実測した形）。`content` は文字列で届く。 */
    const peerLine = (content: string, origin: Record<string, unknown> | undefined) => ({
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      uuid: 'peer-1',
      isReplay: true,
      isSynthetic: true,
      ...(origin === undefined ? {} : { origin }),
    });
    const PEER_WRAPPED =
      '<cross-session-message from="uds:/run/1.sock" from-name="調査用の会話" from-mode="bypass">\n進めて。\n終わったら教えて\n</cross-session-message>';
    const PEER_IDLE = `Another Claude session sent a message:\n${PEER_WRAPPED}\n\nThis came from another Claude session — not typed by your user.`;
    const PEER_ORIGIN = {
      kind: 'peer',
      name: '調査用の会話',
      body: '進めて。\n終わったら教えて',
    };

    it('応答が途中で切れたときの続きの指示は、利用者の発言として積まない', () => {
      const state = apply([ownMessage, cutOffNotice]);
      expect(userMessages(state).map((i) => i.id)).toEqual(['own-1']);
      expect(state.items.some((i) => i.id === 'cut-1')).toBe(false);
      expect(state.items.some((i) => i.text.includes('cut off mid-stream'))).toBe(false);
    });

    it('続きの指示が届いても、流れていた応答と続きの応答はそのまま残る', () => {
      const state = apply([
        ownMessage,
        {
          type: 'assistant',
          message: { id: 'm1', content: [{ type: 'text', text: '一\n二\n三' }] },
        },
        cutOffNotice,
        {
          type: 'assistant',
          message: { id: 'm2', content: [{ type: 'text', text: '四\n五' }] },
        },
      ]);
      expect(state.items.map((i) => [i.kind, i.text])).toEqual([
        ['userMessage', '1から400まで書いて'],
        ['agentMessage', '一\n二\n三'],
        ['agentMessage', '四\n五'],
      ]);
    });

    it('文言が変わっても、目印だけで外す', () => {
      const reworded = {
        ...cutOffNotice,
        message: { role: 'user', content: [{ type: 'text', text: 'Continue the reply.' }] },
      };
      expect(apply([ownMessage, reworded]).items.map((i) => i.id)).toEqual(['own-1']);
    });

    it('同じ文でも、利用者が送った発言のエコーなら発言として積む', () => {
      const typed = { ...cutOffNotice, isSynthetic: undefined, isReplay: true };
      const state = apply([typed]);
      expect(userMessages(state).map((i) => i.id)).toEqual(['cut-1']);
    });

    it('hookの差し戻しは、利用者の発言と分け、hookが書いた理由だけを出す', () => {
      const state = apply([
        ownMessage,
        {
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'Stop hook feedback:\n根拠を添えて' }],
          },
          parent_tool_use_id: null,
          uuid: 'hook-1',
          isSynthetic: true,
          hook_feedback: { event: 'Stop', text_at: 20 },
        },
      ]);
      expect(contents(state)).toEqual([
        ['userMessage', '1から400まで書いて', ''],
        ['hookFeedback', '根拠を添えて', 'Stop'],
      ]);
    });

    it.each([
      ['位置が無い', { event: 'Stop' }, 'Stop'],
      ['位置が本文より後ろ', { event: 'Stop', text_at: 999 }, 'Stop'],
      ['位置が負', { event: 'Stop', text_at: -3 }, 'Stop'],
      ['位置が数でない', { event: 'Stop', text_at: '20' }, 'Stop'],
      ['目印がobjectでない', 'Stop', ''],
    ])('hookの理由を切り出せないときは、全文を出す: %s', (_label, feedback, detail) => {
      const text = 'Stop hook feedback:\n根拠を添えて';
      const state = apply([
        {
          type: 'user',
          uuid: 'hook-1',
          isSynthetic: true,
          hook_feedback: feedback,
          message: { content: [{ type: 'text', text }] },
        },
      ]);
      expect(contents(state)).toEqual([['hookFeedback', text, detail]]);
    });

    it.each([
      ['待機中に届いた形', PEER_IDLE],
      ['道具の合間に届いた形', PEER_WRAPPED],
    ])('別のセッションからの連絡は、送り元の名前と本文だけを出す: %s', (_label, content) => {
      const expected = [['peerMessage', '進めて。\n終わったら教えて', '調査用の会話']];
      expect(contents(apply([peerLine(content, PEER_ORIGIN)]))).toEqual(expected);
      // 送り元の目印の値が欠けても、囲いのタグから取る
      expect(contents(apply([peerLine(content, { kind: 'peer' })]))).toEqual(expected);
      expect(contents(apply([peerLine(content, { kind: 'peer', body: ' ' })]))).toEqual(expected);
      // 目印の無い版でも、CLIが差し込んだ行なら書き出しで見分ける
      expect(contents(apply([peerLine(content, undefined)]))).toEqual(expected);
    });

    it('連絡の本文を取り出せないときは、全文を出す', () => {
      const broken = '<cross-session-message from="a">閉じていない連絡';
      expect(contents(apply([peerLine(broken, undefined)]))).toEqual([['peerMessage', broken, '']]);
    });

    it('囲いのタグから取るとき、本文中の閉じタグや名前の中の「>」で切らない', () => {
      const content =
        '<cross-session-message from="uds:/run/1.sock" from-name="a > b">\n閉じは</cross-session-message>と書く。\n以上\n</cross-session-message>\n\n注記';
      expect(contents(apply([peerLine(content, undefined)]))).toEqual([
        ['peerMessage', '閉じは</cross-session-message>と書く。\n以上', 'a > b'],
      ]);
    });

    it.each([
      ['hookの差し戻しは区切りになる', { hook_feedback: { event: 'Stop', text_at: 0 } }, false],
      ['連絡は間に挟まっても区切らない', { origin: { kind: 'peer' } }, true],
    ])('Skillの起動結果と本文の間に届いた行: %s', (_label, marks, isSkillBody) => {
      const synthetic = (uuid: string, text: string, extra: Record<string, unknown> = {}) => ({
        type: 'user',
        uuid,
        isSynthetic: true,
        message: { content: [{ type: 'text', text }] },
        ...extra,
      });
      const state = apply([
        {
          type: 'assistant',
          message: {
            id: 'm1',
            content: [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'a:b' } }],
          },
        },
        {
          type: 'user',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Launching skill: a:b' }],
          },
        },
        synthetic('i-1', '進めて', marks),
        synthetic('s-1', '後から届いた文'),
      ]);
      expect(state.items.some((i) => i.id === 's-1' && i.kind === 'skillContext')).toBe(
        isSkillBody,
      );
    });

    it.each([
      ['hookの差し戻し', { hook_feedback: { event: 'Stop', text_at: 0 } }],
      ['別のセッションからの連絡', { origin: { kind: 'peer' } }],
    ])('%sより前の応答に同じ文言があっても、失敗の注記を足す', (_label, marks) => {
      const failed = { type: 'result', subtype: 'error_during_execution', result: 'boom' };
      const reply = {
        type: 'assistant',
        message: { id: 'm1', content: [{ type: 'text', text: 'boomの原因を直した' }] },
      };
      const inserted = {
        type: 'user',
        uuid: 'h-1',
        isSynthetic: true,
        ...marks,
        message: { content: [{ type: 'text', text: '続けて' }] },
      };
      const notices = (events: Record<string, unknown>[]) =>
        appendResultFailureNotice(apply([...events, failed]), failed).items.filter((i) =>
          i.id.startsWith('turnFailed:'),
        ).length;
      expect(notices([ownMessage, reply])).toBe(0);
      expect(notices([ownMessage, reply, inserted])).toBe(1);
    });

    it('送り元の名前は、改行を除いて長さを収める', () => {
      const [item] = apply([
        peerLine(PEER_WRAPPED, { ...PEER_ORIGIN, name: `一行目\n二行目${'あ'.repeat(200)}` }),
      ]).items;
      expect(item?.detail).not.toContain('\n');
      expect(item?.detail.length).toBeLessThanOrEqual(101);
    });

    it.each([
      ['連絡の囲い', PEER_WRAPPED],
      ['連絡の前置き', PEER_IDLE],
      ['hookの差し戻しの書き出し', 'Stop hook feedback:\n根拠を添えて'],
    ])('利用者の入力として届いた行は、書き出しが同じでも利用者の発言のまま: %s', (_label, text) => {
      const typed = { ...ownMessage, message: { role: 'user', content: [{ type: 'text', text }] } };
      expect(contents(apply([typed]))).toEqual([['userMessage', text, '']]);
    });

    it.each([
      ['目印なし（CLI 2.1.354）', {}],
      ['isSynthetic付き', { isSynthetic: true }],
    ])('割り込みの通知は発言として積む: %s', (_label, marks) => {
      const state = apply([
        {
          type: 'user',
          uuid: 'int-1',
          parent_tool_use_id: null,
          message: {
            role: 'user',
            content: [{ type: 'text', text: '[Request interrupted by user]' }],
          },
          ...marks,
        },
      ]);
      expect(userMessages(state).map((i) => [i.id, i.text])).toEqual([
        ['int-1', '[Request interrupted by user]'],
      ]);
    });

    it.each([
      [
        'isMeta付きのhookの差し戻し',
        { isMeta: true, hook_feedback: { event: 'Stop' } },
        '続けて',
        ['hookFeedback', '続けて'],
      ],
      [
        'isMeta付きの割り込み',
        { isMeta: true },
        '[Request interrupted by user]',
        ['userMessage', '[Request interrupted by user]'],
      ],
      [
        'ツールの割り込み',
        { isSynthetic: true },
        '[Request interrupted by user for tool use]',
        ['userMessage', '[Request interrupted by user for tool use]'],
      ],
      [
        '別のセッションからの連絡',
        { isSynthetic: true },
        '<cross-session-message from="a">進めて</cross-session-message>',
        ['peerMessage', '進めて'],
      ],
      [
        'CLIの前置きが付いた、別のセッションからの連絡',
        { isSynthetic: true },
        'Another Claude session sent a message:\n<cross-session-message from="a">進めて</cross-session-message>',
        ['peerMessage', '進めて'],
      ],
      [
        '前に空白のある、CLIの前置きが付いた連絡',
        { isSynthetic: true },
        '\n Another Claude session sent a message:\n進めて',
        ['peerMessage', '\n Another Claude session sent a message:\n進めて'],
      ],
      [
        '送り元の目印が付いた連絡',
        { isMeta: true, origin: { kind: 'peer' } },
        '進めて',
        ['peerMessage', '進めて'],
      ],
      [
        '前に空白のある、別のセッションからの連絡',
        { isSynthetic: true },
        '\n <cross-session-message from="a">進めて</cross-session-message>',
        ['peerMessage', '進めて'],
      ],
    ])('会話に出す行は、目印の種類や書き方が違っても出す: %s', (_label, marks, text, expected) => {
      const state = apply([
        { type: 'user', uuid: 'x-1', message: { content: [{ type: 'text', text }] }, ...marks },
      ]);
      expect(state.items.map((i) => [i.kind, i.text])).toEqual([expected]);
    });

    it.each([
      ['割り込みの通知', 'The log shows [Request interrupted by user]. Continue.'],
      ['別のセッションからの連絡', 'Quoted: <cross-session-message from="a">進めて'],
      ['CLIの前置き', 'It said "Another Claude session sent a message:" before.'],
    ])('例外の書き出しを文の途中で引いているだけの行は積まない: %s', (_label, text) => {
      const state = apply([
        {
          type: 'user',
          uuid: 'q-1',
          isSynthetic: true,
          message: { content: [{ type: 'text', text }] },
        },
      ]);
      expect(state.items).toEqual([]);
    });

    it.each([
      ['別の種類', { kind: 'task-notification' }],
      ['種類なし', {}],
      ['objectでない', 'peer'],
    ])('送り元の目印が別のセッションでない行は積まない: %s', (_label, origin) => {
      const state = apply([
        {
          type: 'user',
          uuid: 'o-1',
          isSynthetic: true,
          origin,
          message: { content: [{ type: 'text', text: 'CLIが足した文' }] },
        },
      ]);
      expect(state.items).toEqual([]);
    });

    it('hook_feedbackがnullの行は、差し戻しとみなさず積まない', () => {
      const state = apply([
        {
          type: 'user',
          uuid: 'n-1',
          isSynthetic: true,
          hook_feedback: null,
          message: { content: [{ type: 'text', text: 'CLIが足した文' }] },
        },
      ]);
      expect(state.items).toEqual([]);
    });

    // 書き出しだけで例外にすると、Skillの本文が書き出しをまねて別の種類の項目になれる。
    // Skillの本文かどうかを決める前に使うのは、CLIが付ける目印だけにする
    it.each([
      ['hookの差し戻し', { hook_feedback: { event: 'Stop' } }, '続けて', 'hookFeedback'],
      ['送り元の目印が付いた連絡', { origin: { kind: 'peer' } }, '進めて', 'peerMessage'],
      ['書き出しが割り込みの通知', {}, '[Request interrupted by user]', 'skillContext'],
      ['書き出しが連絡の囲い', {}, '<cross-session-message from="a">進めて', 'skillContext'],
    ])(
      'Skillの起動結果の直後に届いた行は、目印があるときだけSkillの本文とみなさない: %s',
      (_label, marks, text, kind) => {
        const state = apply([
          {
            type: 'assistant',
            message: {
              id: 'm1',
              content: [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'a:b' } }],
            },
          },
          {
            type: 'user',
            message: {
              content: [
                { type: 'tool_result', tool_use_id: 't1', content: 'Launching skill: a:b' },
              ],
            },
          },
          {
            type: 'user',
            uuid: 'x-1',
            isSynthetic: true,
            message: { content: [{ type: 'text', text }] },
            ...marks,
          },
        ]);
        expect(state.items.filter((i) => i.id !== 't1').map((i) => [i.id, i.kind])).toEqual([
          ['x-1', kind],
        ]);
      },
    );

    it('差し込んだ行に入った編集の失敗も、編集したファイルから外す', () => {
      const state = apply([
        {
          type: 'assistant',
          message: {
            id: 'm1',
            content: [
              { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/w/denied.ts' } },
              { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/w/ok.ts' } },
            ],
          },
        },
        {
          type: 'user',
          uuid: 'mix-2',
          isSynthetic: true,
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 't1', content: 'denied', is_error: true },
              { type: 'text', text: 'CLIが足した文' },
            ],
          },
        },
      ]);
      expect(state.turnEditedFiles).toEqual(['/w/ok.ts']);
      expect(userMessages(state)).toEqual([]);
    });

    it('差し込んだ行に画像が付いていても、送った画像として積まない', () => {
      const state = apply([
        {
          type: 'user',
          uuid: 'img-1',
          isSynthetic: true,
          message: {
            content: [
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
              },
            ],
          },
        },
      ]);
      expect(state.items).toEqual([]);
    });

    it('差し込んだ行に入ったツール結果は、今までどおり反映する', () => {
      const state = apply([
        {
          type: 'assistant',
          message: {
            id: 'm1',
            content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }],
          },
        },
        {
          type: 'user',
          uuid: 'mix-1',
          isSynthetic: true,
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 't1', content: 'a.txt' },
              { type: 'text', text: 'CLIが足した文' },
            ],
          },
        },
      ]);
      expect(state.items.find((i) => i.id === 't1')?.text).toBe('a.txt');
      expect(state.items.map((i) => i.id)).toEqual(['t1']);
    });
  });

  it('Skillツールの結果の直後に来たplugin skillの本文もskillContextにする（issue #1968）', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'genshijin:help' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'Launching skill: genshijin:help' },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u1',
        isSynthetic: true,
        message: { content: [{ type: 'text', text: 'リファレンスカードを表示する。\n' }] },
      },
    ]);
    const skill = state.items.find((i) => i.id === 'u1');
    expect(skill?.kind).toBe('skillContext');
    expect(skill?.detail).toBe('genshijin:help');
  });

  it('plugin skillの本文が同じuuidで届き直しても種類・名前・起動時刻を保つ（Issue #2173）', () => {
    const body = {
      type: 'user',
      uuid: 'u1',
      isSynthetic: true,
      message: { content: [{ type: 'text', text: 'リファレンスカードを表示する。\n' }] },
    };
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'genshijin:help' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'Launching skill: genshijin:help' },
          ],
        },
      },
      { ...body, timestamp: '2026-11-26T01:02:03.000Z' },
      { ...body, timestamp: '2026-11-26T01:05:00.000Z' },
    ]);
    const skills = state.items.filter((i) => i.id === 'u1');
    expect(skills).toHaveLength(1);
    expect(skills[0]?.kind).toBe('skillContext');
    expect(skills[0]?.detail).toBe('genshijin:help');
    expect(skills[0]?.skillLaunchedAt).toBe(Date.parse('2026-11-26T01:02:03.000Z'));
  });

  it('Skillツールの結果の直後でもisSyntheticが無い発言はuserMessageのまま（issue #1968）', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'x' } }],
        },
      },
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Launching skill: x' }],
        },
      },
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: '続けて' }] } },
    ]);
    expect(state.items.find((i) => i.id === 'u1')?.kind).toBe('userMessage');
  });

  it('Base directory形式の本文でもSkillツールの起動結果の名前空間付きの名前を使う（issue #1971）', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'genshijin:help' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'Launching skill: genshijin:help' },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u1',
        isSynthetic: true,
        message: {
          content: [
            {
              type: 'text',
              text: 'Base directory for this skill: /home/u/.claude/plugins/genshijin/skills/help\n\n# help\n',
            },
          ],
        },
      },
    ]);
    const skill = state.items.find((i) => i.id === 'u1');
    expect(skill?.kind).toBe('skillContext');
    expect(skill?.detail).toBe('genshijin:help');
  });

  it('並列に呼んだツールの項目が挟まってもSkillの本文をskillContextにする（issue #1971）', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'genshijin:help' } },
            { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'ls' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'Launching skill: genshijin:help' },
          ],
        },
      },
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'a.txt' }] },
      },
      {
        type: 'user',
        uuid: 'u1',
        isSynthetic: true,
        message: { content: [{ type: 'text', text: 'リファレンスカードを表示する。\n' }] },
      },
    ]);
    const skill = state.items.find((i) => i.id === 'u1');
    expect(skill?.kind).toBe('skillContext');
    expect(skill?.detail).toBe('genshijin:help');
  });

  it('Skillを並列に2つ呼んだら、本文を起動した順に対応させる（issue #1971）', () => {
    const synthetic = (uuid: string, text: string) => ({
      type: 'user',
      uuid,
      isSynthetic: true,
      message: { content: [{ type: 'text', text }] },
    });
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'a' } },
            { type: 'tool_use', id: 't2', name: 'Skill', input: { skill: 'b' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'Launching skill: a' },
            { type: 'tool_result', tool_use_id: 't2', content: 'Launching skill: b' },
          ],
        },
      },
      synthetic('u1', 'aの本文\n'),
      synthetic('u2', 'bの本文\n'),
      synthetic('u3', 'No response requested.'),
    ]);
    const kinds = ['u1', 'u2', 'u3'].map((id) => {
      const found = state.items.find((i) => i.id === id);
      return [found?.kind, found?.detail];
    });
    // 3件目は本文の数を超えた合成メッセージ。どのSkillの本文にもせず、発言としても積まない（Issue #2828）
    expect(kinds).toEqual([
      ['skillContext', 'a'],
      ['skillContext', 'b'],
      [undefined, undefined],
    ]);
  });

  it('本文を受け取ったSkillの起動は後の合成メッセージに使い回さない（issue #1971）', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'x' } }],
        },
      },
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Launching skill: x' }],
        },
      },
      {
        type: 'user',
        uuid: 'u1',
        isSynthetic: true,
        message: { content: [{ type: 'text', text: '本文\n' }] },
      },
      {
        type: 'user',
        uuid: 'u2',
        isSynthetic: true,
        message: { content: [{ type: 'text', text: 'No response requested.' }] },
      },
    ]);
    expect(state.items.find((i) => i.id === 'u1')?.kind).toBe('skillContext');
    // 後の合成メッセージはSkillの本文にしない。利用者の発言としても積まない（Issue #2828）
    expect(state.items.find((i) => i.id === 'u2')).toBeUndefined();
    expect(state.items.filter((i) => i.kind === 'skillContext')).toHaveLength(1);
  });

  it('文字列で返る /名前 の発言を /名前 引数 として積む（issue #1968）', () => {
    const state = apply([
      {
        type: 'user',
        uuid: 'u1',
        isReplay: true,
        message: {
          content:
            '<command-message>genshijin:help</command-message>\n<command-name>/genshijin:help</command-name>\n<command-args>極限</command-args>',
        },
      },
    ]);
    expect(state.items[0]?.kind).toBe('userMessage');
    expect(state.items[0]?.text).toBe('/genshijin:help 極限');
  });

  it.each(['/tmp/a.txt say hi', '/nosuchcmd foo', '/'])(
    '文字列で返る、登録されていない / 始まりの発言を送った文のまま1件だけ積む: %s',
    (content) => {
      const event = { type: 'user', uuid: 'u1', isReplay: true, message: { content } };
      const state = apply([event, event]);
      expect(state.items).toHaveLength(1);
      expect(state.items[0]).toMatchObject({ id: 'u1', kind: 'userMessage', text: content });
    },
  );

  it.each([
    [
      '圧縮後の要約',
      { isReplay: false, isSynthetic: true },
      'This session is being continued from a previous conversation',
    ],
    ['/ で始まる合成メッセージ', { isReplay: true, isSynthetic: true }, '/tmp/a.txt の要約'],
    ['エコーでない / 始まりの文字列', { isReplay: false }, '/tmp/a.txt の要約'],
    [
      'コマンドの出力',
      { isReplay: true },
      '<local-command-stdout>/tmp/a.txt</local-command-stdout>',
    ],
  ])('文字列で届いても発言として積まない: %s', (_name, flags, content) => {
    const state = apply([{ type: 'user', uuid: 'u1', ...flags, message: { content } }]);
    expect(state.items).toEqual([]);
  });

  it('制御タグを途中で引用しただけの文字列contentは積まない（issue #1968）', () => {
    const state = apply([
      {
        type: 'user',
        uuid: 'u1',
        message: { content: '要約: <command-name>/x</command-name> を実行した' },
      },
    ]);
    expect(state.items).toEqual([]);
  });

  it('目印が無いユーザーの発言は同じ文面でも畳まない（issue #934）', () => {
    const state = apply([
      {
        type: 'user',
        uuid: 'u1',
        message: {
          content: [
            { type: 'text', text: 'Base directory for this skill: /home/u/.claude/skills/x' },
          ],
        },
      },
    ]);
    expect(state.items[0]?.kind).toBe('userMessage');
  });

  it('未知のイベントで状態を変えない', () => {
    const state = apply([{ type: 'prompt_suggestion', text: '次はこれ' }]);
    expect(state).toEqual(initialClaudeState);
  });
});

describe('応答が途中で切れたとき（Issue #2832）', () => {
  const init = { type: 'system', subtype: 'init', session_id: ID };
  const streamed = (inner: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    type: 'stream_event',
    event: inner,
    parent_tool_use_id: null,
    ...extra,
  });
  const start = (id: string) =>
    streamed({ type: 'message_start', message: { id, role: 'assistant', content: [] } });
  const textBlock = (index: number, ...texts: string[]) => [
    streamed({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }),
    ...texts.map((text) =>
      streamed({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } }),
    ),
  ];
  const thinkingBlock = (index: number, thinking: string) => [
    streamed({
      type: 'content_block_start',
      index,
      content_block: { type: 'thinking', thinking: '' },
    }),
    streamed({
      type: 'content_block_delta',
      index,
      delta: { type: 'thinking_delta', thinking },
    }),
  ];
  const done = (
    id: string,
    part: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) => ({
    type: 'assistant',
    message: { id, role: 'assistant', content: [part] },
    parent_tool_use_id: null,
    ...extra,
  });
  const text = (value: string) => ({ type: 'text', text: value });
  const thought = (value: string) => ({ type: 'thinking', thinking: value });
  /** 応答が切れたときの`message_stop`。`from`番目のブロックから捨てたと知らせる。 */
  const cut = (id: string, from: number) =>
    streamed(
      { type: 'message_stop' },
      { api_message_id: id, abandoned_blocks: { api_message_id: id, from_block_index: from } },
    );
  const retry = (attempt: number) => ({ type: 'system', subtype: 'api_retry', attempt });
  const result = (uuid: string) => ({ type: 'result', subtype: 'success', uuid, result: '' });
  const ask = (uuid: string, value: string) => ({
    type: 'user',
    uuid,
    isReplay: true,
    message: { role: 'user', content: [text(value)] },
  });
  const apiError = {
    type: 'assistant',
    message: {
      id: 'synthetic-1',
      model: '<synthetic>',
      content: [text('API Error: Connection dropped')],
    },
    parent_tool_use_id: null,
  };

  /** 切れるまでの並び。思考が先にあると、切れた本文は1番目のブロックになる。 */
  const cutOff = (withThinking: boolean) => [
    init,
    ask('u1', '数えて'),
    start('msg_a'),
    ...(withThinking ? [...thinkingBlock(0, '考える'), done('msg_a', thought('考える'))] : []),
    ...textBlock(withThinking ? 1 : 0, '一\n', '二\n'),
    cut('msg_a', withThinking ? 1 : 0),
    retry(1),
  ];
  const failed = (withThinking: boolean) => [
    ...cutOff(withThinking),
    done('msg_cut_msg_a', text('一\n二\n'), { aborted: true }),
    apiError,
    result('r1'),
  ];

  const shown = (state: ChatState) =>
    state.items
      .filter((item) => item.kind === 'userMessage' || item.kind === 'agentMessage')
      .map((item) => [item.kind === 'userMessage' ? '利用者' : '応答', item.text]);
  const expectUniqueIds = (state: ChatState) => {
    const ids = state.items.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
  };

  for (const withThinking of [true, false]) {
    const label = withThinking ? '思考あり' : '思考なし';

    it(`やり直しが失敗すると、途中までの応答を1回だけ残す（${label}）`, () => {
      const state = apply(failed(withThinking));
      expect(shown(state)).toEqual([
        ['利用者', '数えて'],
        ['応答', '一\n二\n'],
        ['応答', 'API Error: Connection dropped'],
      ]);
      expect(state.items.some((item) => item.id === 'msg_cut_msg_a:text:0')).toBe(true);
      expectUniqueIds(state);
    });

    it(`やり直しを待つ間は、途中までの応答を残す（${label}）`, () => {
      expect(shown(apply(cutOff(withThinking)))).toEqual([
        ['利用者', '数えて'],
        ['応答', '一\n二\n'],
      ]);
    });

    it(`やり直しが始まると、切れた応答を消して新しい応答だけを出す（${label}）`, () => {
      const events = [...cutOff(withThinking), start('msg_b'), ...textBlock(0, '一', '、二')];
      const streaming = apply(events);
      expect(shown(streaming)).toEqual([
        ['利用者', '数えて'],
        ['応答', '一、二'],
      ]);
      expectUniqueIds(streaming);
      // 切れる前に完成していた思考は残す
      expect(streaming.items.filter((item) => item.kind === 'reasoning')).toHaveLength(
        withThinking ? 1 : 0,
      );

      const finished = apply([...events, done('msg_b', text('一、二、三')), result('r1')]);
      expect(shown(finished)).toEqual([
        ['利用者', '数えて'],
        ['応答', '一、二、三'],
      ]);
    });
  }

  it('思考の途中で切れて失敗すると、本文を思考の項目へ入れない', () => {
    const state = apply([
      init,
      start('msg_a'),
      ...thinkingBlock(0, '考えかけ'),
      cut('msg_a', 0),
      done('msg_cut_msg_a', text('本文'), { aborted: true }),
    ]);
    expect(state.items.map((item) => [item.kind, item.text])).toEqual([
      ['reasoning', '考えかけ'],
      ['agentMessage', '本文'],
    ]);
  });

  it('失敗した後の応答は、その質問の下に入る', () => {
    const state = apply([
      ...failed(true),
      init,
      ask('u2', '1+1は?'),
      start('msg_c'),
      ...thinkingBlock(0, '足す'),
      done('msg_c', thought('足す')),
      ...textBlock(1, '2'),
      done('msg_c', text('2')),
      result('r2'),
    ]);
    expect(shown(state).slice(-2)).toEqual([
      ['利用者', '1+1は?'],
      ['応答', '2'],
    ]);
    expect(shown(state)).toHaveLength(5);
    expectUniqueIds(state);
  });

  it('切れたままresultが届かずに次のターンが始まっても、途中までの応答を消さない', () => {
    const state = apply([
      ...cutOff(true),
      init,
      ask('u2', '続けて'),
      start('msg_c'),
      ...textBlock(0, '三'),
    ]);
    expect(shown(state)).toEqual([
      ['利用者', '数えて'],
      ['応答', '一\n二\n'],
      ['利用者', '続けて'],
      ['応答', '三'],
    ]);
  });

  it('切れたままresultで終わったら、同じ会話の後の応答が始まっても消さない', () => {
    const state = apply([...cutOff(true), result('r1'), start('msg_c'), ...textBlock(0, '三')]);
    expect(shown(state).slice(1)).toEqual([
      ['応答', '一\n二\n'],
      ['応答', '三'],
    ]);
  });

  it('本線の応答の途中に子の会話の行が届いても、本線の本文は1つの項目のまま続く', () => {
    const child = { parent_tool_use_id: 'agent1' };
    const events = [
      init,
      start('msg_a'),
      ...thinkingBlock(0, '考える'),
      done('msg_a', thought('考える')),
      ...textBlock(1, '前半'),
      done('msg_child', text('子の本文'), child),
      streamed({ type: 'message_start', message: { id: 'msg_child2' } }, child),
      streamed(
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '子の断片' } },
        child,
      ),
      streamed({
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: '後半' },
      }),
    ];
    const expected = [
      ['応答', '前半後半'],
      ['応答', '子の本文'],
    ];
    expect(shown(apply(events))).toEqual(expected);
    const finished = apply([...events, done('msg_a', text('前半後半'))]);
    expect(shown(finished)).toEqual(expected);
    expectUniqueIds(finished);
  });

  it('切れる前に終わっていた、同じターンの前のメッセージは消さない', () => {
    const before = [
      init,
      start('msg_0'),
      ...textBlock(0, '調べます'),
      ...textBlock(1, '続き'),
      done('msg_0', text('調べます')),
      done('msg_0', text('続き')),
      start('msg_a'),
      ...textBlock(0, '一'),
      cut('msg_a', 0),
    ];
    expect(shown(apply([...before, start('msg_b'), ...textBlock(0, '新')]))).toEqual([
      ['応答', '調べます'],
      ['応答', '続き'],
      ['応答', '新'],
    ]);
    expect(
      shown(apply([...before, done('msg_cut_msg_a', text('一'), { aborted: true }), apiError])),
    ).toEqual([
      ['応答', '調べます'],
      ['応答', '続き'],
      ['応答', '一'],
      ['応答', 'API Error: Connection dropped'],
    ]);
  });

  it('やり直しの応答が断片無しで届いても、切れた応答を消す', () => {
    const state = apply([...cutOff(true), done('msg_b', text('一、二、三'))]);
    expect(shown(state)).toEqual([
      ['利用者', '数えて'],
      ['応答', '一、二、三'],
    ]);
  });

  it('切れた本文の出し直しが無く失敗の文言だけが届いたら、途中までの応答を残す', () => {
    expect(shown(apply([...cutOff(true), apiError]))).toEqual([
      ['利用者', '数えて'],
      ['応答', '一\n二\n'],
      ['応答', 'API Error: Connection dropped'],
    ]);
  });

  it.each([
    ['範囲が無い', {}],
    ['メッセージのidが無い', { abandoned_blocks: { from_block_index: 0 } }],
    ['番号が無い', { abandoned_blocks: { api_message_id: 'msg_a' } }],
    [
      '子の会話の行',
      {
        abandoned_blocks: { api_message_id: 'msg_a', from_block_index: 0 },
        parent_tool_use_id: 'agent1',
      },
    ],
  ])('捨てた範囲を決められない知らせでは、何も消さない（%s）', (_label, extra) => {
    const state = apply([
      init,
      start('msg_a'),
      ...textBlock(0, '一'),
      streamed({ type: 'message_stop' }, extra),
      start('msg_b'),
      ...textBlock(0, '二'),
    ]);
    expect(shown(state)).toEqual([
      ['応答', '一'],
      ['応答', '二'],
    ]);
  });

  it('子の会話の本文が、ブロックごとに分かれて交互に届いても上書きしない', () => {
    const agent = (id: string) => ({ parent_tool_use_id: id });
    const state = apply([
      init,
      done('c1', text('子1の前半'), agent('agent1')),
      done('c2', text('子2の前半'), agent('agent2')),
      done('m1', text('本線')),
      done('c1', text('子1の後半'), agent('agent1')),
      done('c2', text('子2の後半'), agent('agent2')),
    ]);
    expect(shown(state).map(([, value]) => value)).toEqual([
      '子1の前半',
      '子2の前半',
      '本線',
      '子1の後半',
      '子2の後半',
    ]);
    expectUniqueIds(state);
  });

  it('子の会話のやり直しで、本線の切れた応答を消さない', () => {
    const state = apply([
      ...cutOff(true),
      streamed(
        { type: 'message_start', message: { id: 'msg_child' } },
        { parent_tool_use_id: 'agent1' },
      ),
    ]);
    expect(shown(state)).toContainEqual(['応答', '一\n二\n']);
  });
});

describe('モデルの呼び出しのやり直し中の注記（Issue #2834）', () => {
  const init = { type: 'system', subtype: 'init', session_id: ID };
  const retry = (attempt: number, extra: Record<string, unknown> = {}) => ({
    type: 'system',
    subtype: 'api_retry',
    attempt,
    max_retries: 10,
    retry_delay_ms: 531,
    error_status: null,
    error: 'unknown',
    ...extra,
  });
  const notices = (events: Record<string, unknown>[]) =>
    apply(events)
      .items.filter((item) => item.kind === 'settingsChanged')
      .map((item) => item.detail);
  const partial = (inner: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    type: 'stream_event',
    event: inner,
    ...extra,
  });

  it('やり直しが続いても注記は1つで、回数と待ち時間が最新になる', () => {
    expect(notices([init, retry(1)])).toEqual([
      'モデルの呼び出しをやり直している（1/10回目、約1秒待って再試行）。待てない場合は中断ボタンで止める',
    ]);
    expect(notices([init, retry(1), retry(2, { retry_delay_ms: 39_300 })])).toEqual([
      'モデルの呼び出しをやり直している（2/10回目、約39秒待って再試行）。待てない場合は中断ボタンで止める',
    ]);
  });

  it('HTTPの状態が届いたら添え、欠けた値は書かない', () => {
    expect(notices([init, retry(1, { error_status: 529, retry_delay_ms: 2000 })])).toEqual([
      'モデルの呼び出しをやり直している（1/10回目、HTTP 529、約2秒待って再試行）。待てない場合は中断ボタンで止める',
    ]);
    expect(notices([init, retry(3, { max_retries: undefined, retry_delay_ms: 100 })])).toEqual([
      'モデルの呼び出しをやり直している（3回目、約1秒待って再試行）。待てない場合は中断ボタンで止める',
    ]);
    expect(notices([init, { type: 'system', subtype: 'api_retry' }])).toEqual([
      'モデルの呼び出しをやり直している。待てない場合は中断ボタンで止める',
    ]);
  });

  it.each([
    ['新しい応答の始まり', partial({ type: 'message_start', message: { id: 'm1' } })],
    [
      '道具の呼び出しの始まり',
      partial({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
      }),
    ],
    [
      '完成した応答',
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'はい' }] } },
    ],
    ['ターンの終わり', { type: 'result', subtype: 'success', result: '' }],
  ])('%sで注記が消える', (_label, event) => {
    expect(notices([init, retry(1), event])).toEqual([]);
  });

  it.each([
    ['子の会話の応答', { type: 'assistant', parent_tool_use_id: 'agent1', message: { id: 'c1' } }],
    ['圧縮の終わり', { type: 'system', subtype: 'compact_boundary', uuid: 'b1' }],
  ])('%sでも注記が消える', (_label, event) => {
    expect(notices([init, retry(1), event])).toEqual([]);
  });

  it.each([
    ['状態の通知', { type: 'system', subtype: 'status', status: 'requesting' }],
    ['hookの開始', { type: 'system', subtype: 'hook_started' }],
    ['上限の通知', { type: 'rate_limit_event', rate_limit_info: {} }],
    [
      '道具の結果',
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
      },
    ],
    [
      'CLIが差し込んだ行',
      {
        type: 'user',
        isSynthetic: true,
        message: { content: [{ type: 'text', text: 'Resume directly.' }] },
      },
    ],
  ])('モデルの応答ではない行（%s）では、注記を残す', (_label, event) => {
    expect(notices([init, retry(1), event])).toHaveLength(1);
  });

  it('応答中でなければ注記を出さない', () => {
    expect(notices([retry(1)])).toEqual([]);
    expect(notices([init, { type: 'result', subtype: 'success', result: '' }, retry(1)])).toEqual(
      [],
    );
  });
});

describe('TODO一覧（TodoWrite）', () => {
  it('TodoWriteのtool_useを専用一覧にし、会話の項目には積まない', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            {
              type: 'tool_use',
              id: 't1',
              name: 'TodoWrite',
              input: {
                todos: [
                  { content: 'Aを準備する', status: 'pending', activeForm: 'Aを準備中' },
                  { content: 'Bを実行する', status: 'pending', activeForm: 'Bを実行中' },
                ],
              },
            },
          ],
        },
      },
    ]);
    expect(state.items).toEqual([]);
    expect(state.todos).toEqual([
      { content: 'Aを準備する', status: 'pending', activeForm: 'Aを準備中' },
      { content: 'Bを実行する', status: 'pending', activeForm: 'Bを実行中' },
    ]);
  });

  it('更新のたびに一覧を置き換える（差分ではなく全体が届く）', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            {
              type: 'tool_use',
              id: 't1',
              name: 'TodoWrite',
              input: { todos: [{ content: 'A', status: 'pending', activeForm: 'A中' }] },
            },
          ],
        },
      },
      {
        type: 'assistant',
        message: {
          id: 'm2',
          content: [
            {
              type: 'tool_use',
              id: 't2',
              name: 'TodoWrite',
              input: { todos: [{ content: 'A', status: 'in_progress', activeForm: 'A中' }] },
            },
          ],
        },
      },
    ]);
    expect(state.todos).toEqual([{ content: 'A', status: 'in_progress', activeForm: 'A中' }]);
  });

  it('書き換わるたびに履歴へ積む（issue #721）', () => {
    const write = (id: string, status: string): Record<string, unknown> => ({
      type: 'assistant',
      message: {
        id,
        content: [
          {
            type: 'tool_use',
            id,
            name: 'TodoWrite',
            input: { todos: [{ content: 'A', status, activeForm: 'A中' }] },
          },
        ],
      },
    });

    const state = apply([write('m1', 'pending'), write('m2', 'completed')]);

    // ユーザーの発言が無い状態で書かれた分は0ターン目として積む
    expect(state.todoHistory).toEqual([
      { todos: [{ content: 'A', status: 'pending', activeForm: 'A中' }], turnIndex: 0 },
      { todos: [{ content: 'A', status: 'completed', activeForm: 'A中' }], turnIndex: 0 },
    ]);
  });

  it('履歴はMAX_TODO_HISTORY件で頭打ちにし、古い側から捨てる（issue #1325）', () => {
    const write = (index: number): Record<string, unknown> => ({
      type: 'assistant',
      message: {
        id: `m${index}`,
        content: [
          {
            type: 'tool_use',
            id: `t${index}`,
            name: 'TodoWrite',
            input: { todos: [{ content: `T${index}`, status: 'pending', activeForm: '実行中' }] },
          },
        ],
      },
    });

    const overflow = 3;
    const events: Record<string, unknown>[] = [];
    for (let i = 0; i < MAX_TODO_HISTORY + overflow; i += 1) {
      events.push(write(i));
    }

    const state = apply(events);

    expect(state.todoHistory).toHaveLength(MAX_TODO_HISTORY);
    // 残るのは新しい側。捨てられた先頭 `overflow` 件は含まれない
    expect(state.todoHistory[0]?.todos[0]?.content).toBe(`T${overflow}`);
    expect(state.todoHistory[state.todoHistory.length - 1]?.todos[0]?.content).toBe(
      `T${MAX_TODO_HISTORY + overflow - 1}`,
    );
  });

  it('TodoWriteを使わないセッションではtodosが空のまま', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }],
        },
      },
    ]);
    expect(state.todos).toEqual([]);
  });

  it('ターンをまたいでも一覧を持ち越す（会話全体のTODOのため）', () => {
    const withTodos = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            {
              type: 'tool_use',
              id: 't1',
              name: 'TodoWrite',
              input: { todos: [{ content: 'A', status: 'in_progress', activeForm: 'A中' }] },
            },
          ],
        },
      },
      { type: 'result', subtype: 'success' },
    ]);
    const next = applyStreamEvent(withTodos, { type: 'system', subtype: 'init', session_id: ID });
    expect(next.todos).toEqual([{ content: 'A', status: 'in_progress', activeForm: 'A中' }]);
  });
});

describe('バックグラウンドタスク一覧（issue #33、design.md §14.23）', () => {
  it('background_tasks_changedの実測形を取り込む', () => {
    // 実測（本issueの調査。実際にclaude --print --input-format stream-jsonを起動し、
    // Bashツールをrun_in_background:trueで呼び出させて確認した生のイベント）
    const state = apply([
      {
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [
          {
            task_id: 'b1xre2r80',
            task_type: 'local_bash',
            description: 'Sleep 24.37 seconds in background',
          },
        ],
      },
    ]);
    expect(state.backgroundTerminals).toEqual([
      {
        id: 'b1xre2r80',
        command: 'Sleep 24.37 seconds in background',
        status: 'running',
        cwd: undefined,
        processId: undefined,
        taskType: 'local_bash',
        stoppable: true,
      },
    ]);
  });

  it('空のtasksが届くと一覧をまるごと空にする（停止・完了の実測どおり）', () => {
    const withTask = apply([
      {
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'sleep 30' }],
      },
    ]);
    const cleared = applyStreamEvent(withTask, {
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [],
    });
    expect(cleared.backgroundTerminals).toEqual([]);
  });

  it('tasksが配列でない通知は無視する', () => {
    const state = apply([{ type: 'system', subtype: 'background_tasks_changed' }]);
    expect(state.backgroundTerminals).toEqual([]);
  });

  it('task_idの無い要素は捨てる', () => {
    const state = apply([
      {
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [{ task_type: 'local_bash', description: 'no id' }],
      },
    ]);
    expect(state.backgroundTerminals).toEqual([]);
  });
});

describe('作業記録用の成果（turnResultText / turnEditedFiles）', () => {
  it('resultイベントのresultフィールドを応答テキストとして取り込む', () => {
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      { type: 'result', subtype: 'success', result: '直しました' },
    ]);
    expect(state.turnResultText).toBe('直しました');
  });

  it('Edit/Write/NotebookEditのtool_useを編集ファイルとして集める', () => {
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/w/a.ts' } },
            { type: 'tool_use', id: 't2', name: 'Write', input: { file_path: '/w/b.ts' } },
            { type: 'tool_use', id: 't3', name: 'Read', input: { file_path: '/w/c.ts' } },
          ],
        },
      },
      { type: 'result', subtype: 'success', result: '完了' },
    ]);
    expect(state.turnEditedFiles).toEqual(['/w/a.ts', '/w/b.ts']);
  });

  it('同じファイルへの複数回の編集は1件にまとめる', () => {
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/w/a.ts' } },
            { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/w/a.ts' } },
          ],
        },
      },
    ]);
    expect(state.turnEditedFiles).toEqual(['/w/a.ts']);
  });

  const editEvent = (id: string, path: string): Record<string, unknown> => ({
    type: 'assistant',
    message: {
      id: `m-${id}`,
      content: [{ type: 'tool_use', id, name: 'Edit', input: { file_path: path } }],
    },
  });
  const editResult = (id: string, failed: boolean): Record<string, unknown> => ({
    type: 'user',
    message: {
      content: [
        {
          type: 'tool_result',
          tool_use_id: id,
          content: failed ? 'Permission denied' : 'ok',
          ...(failed ? { is_error: true } : {}),
        },
      ],
    },
  });

  it('失敗した編集のファイルは外し、成功した編集のファイルは残す（Issue #2785）', () => {
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      editEvent('t1', '/w/denied.ts'),
      editEvent('t2', '/w/ok.ts'),
      editResult('t1', true),
      editResult('t2', false),
    ]);
    expect(state.turnEditedFiles).toEqual(['/w/ok.ts']);
  });

  it.each([
    ['失敗の後に成功', true, false],
    ['成功の後に失敗', false, true],
  ])('同じファイルの編集が%sしたら一覧に残す（Issue #2785）', (_, first, second) => {
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      editEvent('t1', '/w/a.ts'),
      editResult('t1', first),
      editEvent('t2', '/w/a.ts'),
      editResult('t2', second),
    ]);
    expect(state.turnEditedFiles).toEqual(['/w/a.ts']);
  });

  it('同じファイルの編集がすべて失敗したら一覧から外す（Issue #2785）', () => {
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      editEvent('t1', '/w/a.ts'),
      editResult('t1', true),
      editEvent('t2', '/w/a.ts'),
      editResult('t2', true),
    ]);
    expect(state.turnEditedFiles).toEqual([]);
  });

  it('次のターンが始まると前のターンの成果と編集ファイルをリセットする', () => {
    const first = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/w/a.ts' } }],
        },
      },
      { type: 'result', subtype: 'success', result: '完了' },
    ]);
    expect(first.turnEditedFiles).toEqual(['/w/a.ts']);
    expect(first.turnResultText).toBe('完了');

    const next = applyStreamEvent(first, { type: 'system', subtype: 'init', session_id: ID });
    expect(next.turnEditedFiles).toEqual([]);
    expect(next.turnResultText).toBe('');
  });
});

describe('圧縮', () => {
  it('compact_boundary が圧縮の位置を会話に残す', () => {
    const state = apply([
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'b1',
        compact_metadata: { trigger: 'manual', pre_tokens: 41321, post_tokens: 2847 },
      },
    ]);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({
      id: 'compaction:b1',
      kind: 'contextCompaction',
      detail: '手動 ・ 41321 → 2847 トークン',
      status: undefined,
    });
  });

  it('自動の圧縮も同じ形で残す', () => {
    const state = apply([
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'b2',
        compact_metadata: { trigger: 'auto', pre_tokens: 100, post_tokens: 10 },
      },
    ]);
    expect(state.items[0]?.detail).toBe('自動 ・ 100 → 10 トークン');
  });

  it('同じ境目が二度届いても項目は増えない', () => {
    const event = {
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'b3',
      compact_metadata: { trigger: 'manual', pre_tokens: 1, post_tokens: 0 },
    };
    expect(apply([event, event]).items).toHaveLength(1);
  });

  it('成功の status では項目を作らない（境目と二重になるため）', () => {
    const state = apply([
      { type: 'system', subtype: 'status', status: null, compact_result: 'success', uuid: 's1' },
    ]);
    expect(state.items).toEqual([]);
  });

  it('進行中の status で開始を項目にする（issue #893）', () => {
    const state = apply([{ type: 'system', subtype: 'status', status: 'compacting', uuid: 's0' }]);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({
      id: 'compaction:s0',
      kind: 'contextCompactionStarted',
    });
  });

  it('同じ進行中の status が二度届いても項目は増えない', () => {
    const event = { type: 'system', subtype: 'status', status: 'compacting', uuid: 's0' };
    expect(apply([event, event]).items).toHaveLength(1);
  });

  it('開始の項目は完了の項目と別に残る（issue #893）', () => {
    const state = apply([
      { type: 'system', subtype: 'status', status: 'compacting', uuid: 's0' },
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'b4',
        compact_metadata: { trigger: 'manual', pre_tokens: 100, post_tokens: 10 },
      },
    ]);
    expect(state.items.map((item) => item.kind)).toEqual([
      'contextCompactionStarted',
      'contextCompaction',
    ]);
  });

  it('失敗した圧縮は理由を残す', () => {
    const state = apply([
      {
        type: 'system',
        subtype: 'status',
        status: null,
        compact_result: 'failed',
        compact_error: 'Not enough messages to compact.',
        uuid: 's2',
      },
    ]);
    expect(state.items[0]).toMatchObject({
      kind: 'contextCompaction',
      status: 'エラー',
      text: 'Not enough messages to compact.',
    });
  });

  it('理由が無い失敗でも黙って消さない', () => {
    const state = apply([
      { type: 'system', subtype: 'status', status: null, compact_result: 'failed', uuid: 's3' },
    ]);
    expect(state.items[0]?.text).toBe('理由は判りません');
  });

  it('圧縮後に流れてくる要約は発言として並べない', () => {
    // 要約は content が文字列で届く。配列の part だけを見ているため素通しになる
    const state = apply([
      {
        type: 'user',
        uuid: 'u9',
        message: { role: 'user', content: 'This session is being continued from...' },
      },
    ]);
    expect(state.items).toEqual([]);
  });
});

describe('セッション中の設定変更', () => {
  it('承認方法が変わったことを会話に残す', () => {
    const state = apply([
      {
        type: 'system',
        subtype: 'status',
        status: null,
        permissionMode: 'plan',
        uuid: 's1',
      },
    ]);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({
      id: 'settings:s1',
      kind: 'settingsChanged',
      detail: '承認方法を plan に変えました',
    });
  });

  it('同じ通知が二度届いても項目は増えない', () => {
    const event = {
      type: 'system',
      subtype: 'status',
      status: null,
      permissionMode: 'plan',
      uuid: 's2',
    };
    expect(apply([event, event]).items).toHaveLength(1);
  });

  it('圧縮の status とは混ざらない', () => {
    const state = apply([
      { type: 'system', subtype: 'status', status: 'compacting', uuid: 's3' },
      { type: 'system', subtype: 'status', status: null, compact_result: 'success', uuid: 's4' },
    ]);
    // 圧縮の開始は項目になる（issue #893）が、設定変更の項目は作られない
    expect(state.items.map((item) => item.kind)).toEqual(['contextCompactionStarted']);
  });
});

describe('Plan mode', () => {
  const status = (permissionMode: string, uuid: string) => ({
    type: 'system',
    subtype: 'status',
    status: null,
    permissionMode,
    uuid,
  });

  it('承認方法が plan なら Plan mode に入る', () => {
    expect(apply([status('plan', 'p1')]).planMode).toBe(true);
  });

  it('plan 以外へ変わると抜ける', () => {
    const inPlan = apply([status('plan', 'p1')]);
    expect(applyStreamEvent(inPlan, status('acceptEdits', 'p2')).planMode).toBe(false);
  });

  it('既定では入っていない', () => {
    expect(initialClaudeState.planMode).toBe(false);
  });

  it('承認方法を持たない status では変えない', () => {
    const inPlan = apply([status('plan', 'p1')]);
    const next = applyStreamEvent(inPlan, {
      type: 'system',
      subtype: 'status',
      status: 'compacting',
      uuid: 'p3',
    });
    expect(next.planMode).toBe(true);
  });
});

describe('自動圧縮の窓サイズ（issue #201、design.md §14.37）', () => {
  const synthetic = (text: string) => ({
    type: 'assistant',
    message: { id: 'm1', model: '<synthetic>', content: [{ type: 'text', text }] },
  });

  it('/autocompactの問い合わせ応答から窓サイズを拾う', () => {
    const state = apply([synthetic('Auto-compact window: auto\nAuto-compact summarizes...')]);
    expect(state.autocompactWindow).toEqual({ mode: 'auto', tokens: undefined });
  });

  it('設定済みの応答からトークン数を拾う', () => {
    const state = apply([
      synthetic('Auto-compact window: 300k tokens (from settings)\nAuto-compact summarizes...'),
    ]);
    expect(state.autocompactWindow).toEqual({ mode: 'fixed', tokens: 300000 });
  });

  it('変更後の確認応答でも上書きする', () => {
    const first = apply([synthetic('Auto-compact window: auto\n...')]);
    const next = applyStreamEvent(first, synthetic('Auto-compact window set to 300k tokens'));
    expect(next.autocompactWindow).toEqual({ mode: 'fixed', tokens: 300000 });
  });

  it('model=<synthetic>でなければ拾わない（通常の会話文を誤検出しない）', () => {
    const state = apply([
      {
        type: 'assistant',
        message: { id: 'm1', content: [{ type: 'text', text: 'Auto-compact window: auto' }] },
      },
    ]);
    expect(state.autocompactWindow).toBeUndefined();
  });

  it('<synthetic>応答でも書式が一致しなければ直前の値を保つ（/recapの自然文要約など）', () => {
    const withWindow = apply([synthetic('Auto-compact window: auto\n...')]);
    const next = applyStreamEvent(withWindow, synthetic('1+1を聞かれ、2と答えた。'));
    expect(next.autocompactWindow).toEqual({ mode: 'auto', tokens: undefined });
  });

  it('一度も問い合わせていなければ undefined のまま', () => {
    expect(initialClaudeState.autocompactWindow).toBeUndefined();
  });
});

describe('turnCompletionSeq（ターン結果の確定、issue #939）', () => {
  it('result の1イベントで busy を落とし、同時に確定させる', () => {
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      { type: 'result', subtype: 'success', result: '直しました' },
    ]);
    expect(state.busy).toBe(false);
    expect(state.turnResultText).toBe('直しました');
    expect(state.turnCompletionSeq).toBe(1);
  });

  it('失敗した result も確定として数える', () => {
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      { type: 'result', subtype: 'error_during_execution', result: '' },
    ]);
    expect(state.turnFailed).toBe(true);
    expect(state.turnCompletionSeq).toBe(1);
  });

  it('ターンを重ねるたびに増える', () => {
    const state = apply([
      { type: 'system', subtype: 'init', session_id: ID },
      { type: 'result', subtype: 'success', result: '1回目' },
      { type: 'result', subtype: 'success', result: '2回目' },
    ]);
    expect(state.turnCompletionSeq).toBe(2);
  });
});

describe('resultの利用量の固定イベント再生 (#2287)', () => {
  it('UUIDの重複を無視し、次のresultの欠測と明示された0を区別する', () => {
    const result = {
      type: 'result',
      subtype: 'success',
      uuid: 'result-1',
      usage: {
        input_tokens: 0,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 5,
        output_tokens: 10,
      },
    };
    const state = applyStreamEvent(initialClaudeState, result);
    expect(state.turnTokens).toMatchObject({
      inputTokens: 0,
      cachedInputTokens: 20,
      cacheWriteInputTokens: 5,
      outputTokens: 10,
      totalTokens: 35,
    });
    const next = applyStreamEvent(state, { type: 'result', subtype: 'success', uuid: 'result-2' });
    expect(next.turnTokens).toBeUndefined();
    expect(applyStreamEvent(next, result)).toBe(next);
    let afterManyResults = next;
    for (let i = 0; i < 128; i++) {
      afterManyResults = applyStreamEvent(afterManyResults, {
        type: 'result',
        subtype: 'success',
        uuid: `later-${i}`,
      });
    }
    expect(applyStreamEvent(afterManyResults, result)).toBe(afterManyResults);
  });
});

describe('子（subagent）の印と再送（Issue #2424）', () => {
  const toolUse = (id: string, parent?: string) => ({
    type: 'assistant',
    ...(parent === undefined ? {} : { parent_tool_use_id: parent }),
    message: {
      id: `m_${id}`,
      content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }],
    },
  });
  const result = (id: string, text: string) => ({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] },
  });

  it('parent_tool_use_idをparentToolUseIdへ写す', () => {
    const state = apply([toolUse('c1', 'agent1'), toolUse('p1')]);
    expect(state.items[0]?.parentToolUseId).toBe('agent1');
    expect(state.items[1]?.parentToolUseId).toBeUndefined();
  });

  it('終了済みのtool_useへ開始が再送されても、項目を丸ごと保つ', () => {
    const done = apply([toolUse('c1', 'agent1'), result('c1', 'out')]);
    const again = applyStreamEvent(done, toolUse('c1', 'agent1'));
    expect(again.items).toEqual(done.items);
    expect(again.items[0]?.status).toBe('completed');
    expect(again.items[0]?.text).toBe('out');
  });

  it('エラーで終わったtool_useへ開始が再送されても、実行中へ戻さない', () => {
    const failed = apply([
      toolUse('c1', 'agent1'),
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'boom', is_error: true }],
        },
      },
    ]);
    expect(failed.items[0]?.status).not.toBe('running');
    const again = applyStreamEvent(failed, toolUse('c1', 'agent1'));
    expect(again.items).toEqual(failed.items);
  });

  it('実行中のtool_useへ開始が再送されたら、新しい内容で更新する', () => {
    const running = apply([toolUse('c1')]);
    const again = applyStreamEvent(running, {
      type: 'assistant',
      parent_tool_use_id: 'agent1',
      message: {
        id: 'm_c1',
        content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'pwd' } }],
      },
    });
    expect(again.items).toHaveLength(1);
    expect(again.items[0]?.status).toBe('running');
    expect(again.items[0]?.detail).toContain('pwd');
    expect(again.items[0]?.parentToolUseId).toBe('agent1');
  });

  it('ターン終了時に結果の無い親のAgentは interrupted にし、子の中のAgentは残す', () => {
    const state = apply([
      {
        type: 'assistant',
        message: {
          id: 'm_a',
          content: [
            {
              type: 'tool_use',
              id: 'agent1',
              name: 'Agent',
              input: { description: 'review', prompt: 'x' },
            },
          ],
        },
      },
      {
        type: 'assistant',
        parent_tool_use_id: 'agent1',
        message: {
          id: 'm_c',
          content: [
            { type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: '/x' } },
            {
              type: 'tool_use',
              id: 'nested',
              name: 'Agent',
              input: { description: 'inner', prompt: 'y' },
            },
            { type: 'tool_use', id: 'cmd', name: 'Bash', input: { command: 'ls' } },
          ],
        },
      },
      { type: 'result', subtype: 'error_during_execution', is_error: true },
    ]);
    const statusOf = (id: string) => state.items.find((i) => i.id === id)?.status;
    expect(statusOf('agent1')).toBe('interrupted');
    expect(statusOf('c1')).toBe('running');
    // バックグラウンドの子は親のターン後も動くので、子の中のAgentは止まったと見せない
    expect(statusOf('nested')).toBe('running');
    // 子の中のコマンドは従来どおり閉じる（issue #1385）
    expect(statusOf('cmd')).toBe('interrupted');
  });
});

// 認証切れの判別（Issue #2427）。文言は2.1.351の本体の文字列から拾ったもの
describe('認証の失敗で落ちたターン', () => {
  it.each([
    'Not logged in · Please run /login',
    'OAuth token revoked · Please run /login',
    'Login expired · Please run /login',
    'Invalid API key · Fix external API key',
    'API Error: 401 {"type":"error","error":{"type":"authentication_error"}}',
  ])('「%s」を認証の失敗とし、上限ではない失敗に確定する', (result) => {
    const state = apply([{ type: 'result', subtype: 'success', is_error: true, result }]);
    expect(state.turnFailed).toBe(true);
    expect(state.turnAuthFailed).toBe(true);
    expect(state.turnFailureKind).toBe('other');
  });

  it('認証と関係ない失敗は理由を決め打ちしない', () => {
    const state = apply([
      { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom' },
    ]);
    expect(state.turnAuthFailed).toBe(false);
    expect(state.turnFailureKind).toBeUndefined();
  });

  it('成功したターンは文言に/loginを含んでも認証の失敗としない', () => {
    const state = apply([
      { type: 'result', subtype: 'success', result: 'Please run /login で直ります' },
    ]);
    expect(state.turnAuthFailed).toBe(false);
  });

  it('次のターンが成功すれば認証の失敗を解く', () => {
    const state = apply([
      {
        type: 'result',
        subtype: 'success',
        is_error: true,
        result: 'Not logged in · Please run /login',
      },
      { type: 'result', subtype: 'success', result: 'ok' },
    ]);
    expect(state.turnAuthFailed).toBe(false);
    expect(state.turnFailureKind).toBeUndefined();
  });
});
