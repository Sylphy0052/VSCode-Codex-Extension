import { beforeEach, describe, expect, it } from 'vitest';
import { claudeArgs, claudeProvider, isRecorded } from '../../src/core/adapters/claude';
import { describeTool, guardPlan } from '../../src/core/adapters/claudeTools';
import type { AgentEvent, AgentSession } from '../../src/core/agent';
import type { LineProcessOptions } from '../../src/core/lineProcess';

// 届く行の形は、Claude Code 2.1.358の実際の応答から取った
type Raw = Record<string, unknown>;
let sent: Raw[];
let events: AgentEvent[];
let refs: string[];
let line: LineProcessOptions;
let session: AgentSession;
let isAlive: boolean;

beforeEach(() => {
  [sent, events, refs, isAlive] = [[], [], [], true];
  const provider = claudeProvider({
    command: () => 'claude',
    connect: (options) => {
      line = options;
      const send = (message: unknown): boolean => {
        if (isAlive) sent.push(message as Raw);
        return isAlive;
      };
      return { send, stop: () => undefined };
    },
  });
  session = provider.start({
    cwd: '/work',
    mode: 'plan',
    onSession: (ref) => void refs.push(ref),
    emit: (event) => void events.push(event),
  });
});

const receive = (...messages: Raw[]): void => messages.forEach((m) => line.onMessage(m));
const assistant = (id: string, block: Raw): Raw => ({
  type: 'assistant',
  message: { id, content: [block] },
  parent_tool_use_id: null,
});
const stream = (event: Raw): Raw => ({ type: 'stream_event', event, parent_tool_use_id: null });
const ask = (tool_name: string, input: Raw, id = 'toolu_1'): Raw => ({
  type: 'control_request',
  request_id: `req-${id}`,
  request: { subtype: 'can_use_tool', tool_name, input, tool_use_id: id },
});
const hook = (tool_name: string, tool_input: Raw, permission_mode = 'plan'): Raw => ({
  type: 'control_request',
  request_id: 'h1',
  request: {
    subtype: 'hook_callback',
    callback_id: 'plan-guard',
    input: { hook_event_name: 'PreToolUse', permission_mode, tool_name, tool_input },
  },
});
const reply = (): unknown => (sent.at(-1)?.['response'] as Raw | undefined)?.['response'];

describe('Claude Codeの応答', () => {
  it('途中の文と全文が、同じ番号の1つの項目になる', () => {
    receive(
      { type: 'system', subtype: 'init', session_id: 's1', permissionMode: 'plan' },
      stream({ type: 'message_start', message: { id: 'm1' } }),
      assistant('m1', { type: 'thinking', thinking: '' }),
      stream({
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: '調べ' },
      }),
      assistant('m1', { type: 'text', text: '調べます' }),
    );
    expect(refs).toEqual(['s1']);
    expect(events).toEqual([
      { type: 'text', id: 'm1:1', text: '調べ', part: 'delta' },
      { type: 'text', id: 'm1:1', text: '調べます', part: 'full' },
    ]);
  });

  it('道具の始まりと結果がつながり、下位のエージェントの経過は出さない', () => {
    const use = { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } };
    const result = { type: 'tool_result', tool_use_id: 't1', content: '1件失敗', is_error: true };
    receive(
      assistant('m1', use),
      { ...assistant('m2', { ...use, id: 't2' }), parent_tool_use_id: 't1' },
      { type: 'user', message: { content: [result] }, parent_tool_use_id: null },
    );
    expect(events).toEqual([
      { type: 'tool', id: 't1', title: 'Bash: npm test', detail: 'npm test', status: 'running' },
      {
        type: 'tool',
        id: 't1',
        title: 'Bash: npm test',
        detail: 'npm test',
        output: '1件失敗',
        status: 'failed',
      },
    ]);
  });

  it('終わり・中断・失敗を言い分ける', () => {
    receive({ type: 'result', subtype: 'success', is_error: false });
    session.interrupt();
    receive({ type: 'result', subtype: 'error_during_execution', is_error: true });
    receive({ type: 'result', subtype: 'success', is_error: true, result: 'Please run /login' });
    expect(events).toEqual([
      { type: 'end', interrupted: false },
      { type: 'end', interrupted: true },
      { type: 'failure', message: 'Claude Code: Please run /login', fatal: false },
    ]);
  });

  it('CLIが止まったら、もう送れない失敗として知らせる', () => {
    line.onExit({ reason: 'CLIが止まった（終了コード1）', code: 1 });
    expect(events).toEqual([
      { type: 'failure', message: 'CLIが止まった（終了コード1）', fatal: true },
    ]);
  });

  it('知らない要求にも応える。応えないとCLIが待ち続ける', () => {
    receive({ type: 'control_request', request_id: 'x', request: { subtype: 'new_thing' } });
    expect(sent.at(-1)).toMatchObject({ response: { subtype: 'error', request_id: 'x' } });
  });
});

describe('Claude Codeへの返事', () => {
  const plan = { plan: '# 直す\n手順', planFilePath: '/p.md' };
  const answer = (approve: boolean, comment: string) =>
    session.answer('toolu_1', { kind: 'plan', approve, comment, text: `文:${comment}` });

  it('計画の差し戻しは、指摘を付けて断る', () => {
    receive(ask('ExitPlanMode', plan));
    expect(events).toEqual([{ type: 'plan', requestId: 'toolu_1', markdown: plan.plan }]);
    expect(answer(false, '短く')).toBe(true);
    expect(reply()).toEqual({ behavior: 'deny', message: '文:短く' });
  });

  it('計画の承認は、添えた言葉も届ける。同じ要求へ2回は返さない', () => {
    receive(ask('ExitPlanMode', plan));
    expect(answer(true, '急いで')).toBe(true);
    expect(reply()).toMatchObject({
      behavior: 'allow',
      updatedInput: { planFilePath: '/p.md', plan: expect.stringMatching(/^# 直す[^]*急いで$/) },
    });
    expect(answer(true, '')).toBe(false);
  });

  it('CLIが止まっていれば、送れなかったと返す', () => {
    receive(ask('ExitPlanMode', plan));
    isAlive = false;
    expect(answer(true, '')).toBe(false);
  });

  it('CLIが取り下げた要求には、答えられない', () => {
    receive(ask('Bash', { command: 'ls' }), {
      type: 'control_cancel_request',
      request_id: 'req-toolu_1',
    });
    expect(session.answer('toolu_1', { kind: 'permission', allow: true })).toBe(false);
  });

  it('許可は、見せた内容のまま通す。断ると理由が届く', () => {
    const input = { command: 'rm a\nrm b', description: '消す' };
    receive(ask('Bash', input), ask('Bash', input, 'toolu_2'));
    expect(events[0]).toMatchObject({ title: 'Bash: rm a', detail: '# 消す\nrm a\nrm b' });
    session.answer('toolu_1', { kind: 'permission', allow: true });
    expect(reply()).toEqual({ behavior: 'allow', updatedInput: input });
    session.answer('toolu_2', { kind: 'permission', allow: false });
    expect(reply()).toMatchObject({ behavior: 'deny' });
  });

  it('質問の答えは、質問の文を鍵にして返す', () => {
    const questions = [
      { question: '色は?', options: [{ label: '赤' }, { label: '青' }], multiSelect: true },
      { question: '形は?', options: [], multiSelect: false },
    ];
    receive(ask('AskUserQuestion', { questions }));
    session.answer('toolu_1', { kind: 'question', answers: { '0': ['赤', '青'], '1': ['丸'] } });
    expect(reply()).toMatchObject({
      updatedInput: { questions, answers: { '色は?': '赤, 青', '形は?': '丸' } },
    });
  });

  it('モードが変わるときだけ、発言の前に切り替える', () => {
    sent.length = 0;
    session.send('続けて', 'plan');
    session.send('やって', 'default');
    expect(sent.map((m) => (m['request'] as Raw | undefined)?.['mode'] ?? m['type'])).toEqual([
      'user',
      'default',
      'user',
    ]);
  });
});

describe('計画中の制限', () => {
  const decision = (): unknown =>
    ((reply() as Raw)['hookSpecificOutput'] as Raw | undefined)?.['permissionDecision'];

  it('承認までは、利用者の設定で許してあっても変更を止める。承認の後は設定に従う', () => {
    receive(hook('Write', { file_path: '/work/a.ts' }));
    expect(decision()).toBe('deny');
    receive(ask('ExitPlanMode', { plan: '計画' }));
    session.answer('toolu_1', { kind: 'plan', approve: true, comment: '', text: '' });
    receive(hook('Write', { file_path: '/work/a.ts' }, 'default'));
    expect(reply()).toEqual({});
  });

  it.each([
    ['Bash', { command: 'git status --short' }, undefined],
    ['Bash', { command: 'ls -la src' }, undefined],
    ['Bash', { command: 'ls; rm -r a' }, 'ask'],
    ['Bash', { command: 'cat a > b' }, 'ask'],
    ['Bash', { command: 'cat `rm a`' }, 'ask'],
    ['Bash', { command: 'git log --output=a' }, 'ask'],
    ['Bash', { command: 'sort a -o b' }, 'ask'],
    ['Bash', { command: 'git branch -D main' }, 'ask'],
    ['Bash', { command: 'rg --pre=./x a' }, 'ask'],
    ['Bash', { command: 'lsof' }, 'ask'],
    ['Edit', { file_path: '/home/me/.claude/plans/a.md' }, undefined],
    ['Edit', { file_path: '/home/me/.claude/plans/../settings.json' }, 'deny'],
    ['NotebookEdit', { notebook_path: 'a.ipynb' }, 'deny'],
    ['mcp__docs__search_pages', {}, undefined],
    ['mcp__docs__create_page', {}, 'ask'],
    ['mcp__get__delete_page', {}, 'ask'],
    ['Read', { file_path: 'a' }, undefined],
  ])('%s %j → %s', (name, input, expected) => {
    expect(guardPlan(name, input)).toBe(expected);
  });
});

describe('起動と記録', () => {
  it('再開するときも、モードを必ず指定する', () => {
    const args = claudeArgs({ mode: 'default', resume: 's1' });
    expect(args.join(' ')).toContain('--resume s1 --permission-mode default');
    expect(claudeArgs({ mode: 'plan' })).toContain('--session-id');
  });

  it('送った文か、要求への結果があるときだけ、届いたとみなす', () => {
    const user = (content: unknown) => JSON.stringify({ type: 'user', message: { content } });
    const said = JSON.stringify({ type: 'assistant', message: { content: '［印］ t1' } });
    const result = [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }];
    expect(isRecorded(`${said}\n{"type":"user","mess`, '［印］', 't1')).toBe(false);
    expect(isRecorded(`${said}\n${user('はい［印］')}`, '［印］', 't9')).toBe(true);
    expect(isRecorded(user(result), '［印］', 't1')).toBe(true);
  });

  it('実行する内容を省かずに見せる', () => {
    const edit = { file_path: '/work/src/a.ts', old_string: 'a\nb', new_string: 'c' };
    expect(describeTool('Edit', edit, '/work')).toEqual({
      title: 'Edit: src/a.ts',
      detail: '- a\n- b\n+ c',
    });
    expect(describeTool('Custom', { x: 1 }, '/work').detail).toContain('"x": 1');
  });
});
