import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { claudeArgs, claudeProvider, isRecorded, SETTLE_MS } from '../../src/core/adapters/claude';
import { describeTool, guardPlan } from '../../src/core/adapters/claudeTools';
import type { AgentEvent, AgentProvider, AgentSession } from '../../src/core/agent';
import { findCommand } from '../../src/core/adapters/command';
import type { LineProcessOptions } from '../../src/core/lineProcess';
import { FAKE_KEY, FakeServers, FakeTools, temporaryDir } from './helpers';

// 届く行の形は、Claude Code 2.1.358の実際の応答から取った
type Raw = Record<string, unknown>;
let sent: Raw[];
let events: AgentEvent[];
/** CLIが返した設定。やり取りの順とは別に見る。 */
let profiles: AgentEvent[];
/** 応答が始まった知らせと、それまでに届いた出来事の数。 */
let begins: number[];
let refs: string[];
let line: LineProcessOptions;
let session: AgentSession;
let provider: AgentProvider;
let isAlive: boolean;
let stops: number;
afterEach(() => void vi.unstubAllEnvs());

beforeEach(() => {
  vi.stubEnv('CLAUDECODE', '1');
  begins = [];
  [sent, events, profiles, refs, isAlive, stops] = [[], [], [], [], true, 0];
  provider = claudeProvider({
    command: () => 'claude',
    connect: (options) => {
      line = options;
      const send = (message: unknown): boolean => {
        if (isAlive) sent.push(message as Raw);
        return isAlive;
      };
      return { send, stop: () => void (stops += 1), pid: 4321 };
    },
  });
  session = provider.start({
    cwd: '/work',
    mode: 'plan',
    onSession: (ref) => void refs.push(ref),
    emit: (event) => {
      if (event.type === 'begin') begins.push(events.length);
      else (event.type === 'profile' ? profiles : events).push(event);
    },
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

  it('裏で動いている作業を数える。後で動く予約をしたら、分からないと答える', () => {
    const changed = (...ids: string[]): Raw => ({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: ids.map((task_id) => ({ task_id, task_type: 'local_bash' })),
    });
    expect(session.backgroundCount()).toBe(0);
    receive(changed('a', 'b'));
    expect(session.backgroundCount()).toBe(2);
    receive(changed());
    expect(session.backgroundCount()).toBe(0);
    // 裏の作業が終わると、発言を送らなくても応答が始まる
    receive({ type: 'system', subtype: 'init', session_id: 's1' });
    expect(session.backgroundCount()).toBe(1);
    receive({ type: 'result', subtype: 'success', is_error: false });
    expect(session.backgroundCount()).toBe(0);

    const reserve = (id: string, is_error: boolean): Raw[] => [
      assistant('m1', { type: 'tool_use', id, name: 'CronCreate', input: {} }),
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: id, content: '', is_error }] },
      },
    ];
    receive(...reserve('t1', true));
    expect(session.backgroundCount()).toBe(0);
    receive(...reserve('t2', false));
    expect(session.backgroundCount()).toBeUndefined();
  });

  it('裏の作業に、実際に動いた文を付け、下位のエージェントの物と、知らせの無い物には付けない', () => {
    const ran = (backgroundTaskId: string | undefined, agent_id?: string): Raw => ({
      ...{ type: 'control_request', request_id: 'r1' },
      request: {
        ...{ subtype: 'hook_callback', callback_id: 'command-ran' },
        input: {
          ...{ hook_event_name: 'PostToolUse', tool_name: 'Bash', agent_id },
          ...{ tool_input: { command: 'npm test' }, tool_response: { backgroundTaskId } },
        },
      },
    });
    // 道具の呼び出しに書いてあるのは、利用者のフックが書き換える前の文
    const input = { command: 'gh run watch 1' };
    receive(
      assistant('m1', { type: 'tool_use', id: 't1', name: 'Bash', input }),
      {
        ...{ type: 'system', subtype: 'background_tasks_changed' },
        tasks: ['1', '2', '3'].map((task_id) => ({ task_id, description: 'CIを待つ' })),
      },
      ...[ran('1'), ran('2', 'agent'), ran(undefined)],
    );
    // 返事が無いと、CLIが待ち続ける
    const replies = sent.filter(({ type }) => type === 'control_response');
    expect(replies.slice(-3).map(({ response }) => (response as Raw)['response'])).toEqual([
      ...[{}, {}, {}],
    ]);
    const commands = () => session.background?.().map(({ command }) => command);
    expect(commands()).toEqual(['npm test', undefined, undefined]);
    // 一覧が届き直しても、知らせのほうが先に届いても、文は消えない
    receive(ran('4'), {
      ...{ type: 'system', subtype: 'background_tasks_changed' },
      tasks: ['1', '4'].map((task_id) => ({ task_id, description: 'CIを待つ' })),
    });
    expect(commands()).toEqual(['npm test', 'npm test']);
  });

  it('裏の作業の種類と名前を答え、終わった後は、結果を読む応答が始まるか3秒たつまで落ち着かない', () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const tasks = (...all: Raw[]): Raw => ({
      ...{ type: 'system', subtype: 'background_tasks_changed' },
      tasks: all,
    });
    const init = { type: 'system', subtype: 'init', session_id: 's1' };
    const result = { type: 'result', subtype: 'success', is_error: false };
    receive(tasks({ task_id: 'a', task_type: 'local_bash', description: 'npm test' }));
    expect(session.background?.()).toEqual([{ id: 'a', kind: 'local_bash', name: 'npm test' }]);
    expect(session.isSettling?.()).toBe(false);
    receive(tasks());
    expect(session.isSettling?.()).toBe(true);
    receive(init, result);
    expect(session.isSettling?.()).toBe(false);
    // 応答の途中で終わった物は、応答の終わりから数える
    receive(init, tasks({ task_id: 'b' }), tasks());
    vi.advanceTimersByTime(60_000);
    receive(result);
    expect(session.isSettling?.()).toBe(true);
    vi.advanceTimersByTime(SETTLE_MS);
    expect(session.isSettling?.()).toBe(false);
  });

  it('拡張機能が引き継ぐ会話だけ、利用者のフックにそう知らせる', () => {
    vi.stubEnv('AGENT_EXTENSION_AUTO_HANDOFF', '1');
    onTestFinished(() => void vi.unstubAllEnvs());
    const start = (willHandOff?: boolean): unknown => {
      provider.start({
        ...{ cwd: '/work', mode: 'plan', onSession: () => undefined, emit: () => undefined },
        ...(willHandOff === undefined ? {} : { willHandOff }),
      });
      return line.environment?.['AGENT_EXTENSION_AUTO_HANDOFF'];
    };
    expect(start(true)).toBe('1');
    expect(start()).toBeUndefined();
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

  it('中断した後に始まった応答は、始まったと知らせずに止める', () => {
    receive({ type: 'system', subtype: 'init', session_id: 's1' });
    session.interrupt();
    sent.length = 0;
    receive({ type: 'system', subtype: 'init', session_id: 's1' });
    expect(begins).toHaveLength(1);
    expect(sent.map((m) => (m['request'] as Raw)['subtype'])).toEqual(['interrupt']);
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
    session.answer('toolu_1', {
      kind: 'plan',
      approve,
      comment,
      text: `文:${comment}`,
      mode: 'default',
    });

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
    expect(events.at(-1)).toEqual({ type: 'withdrawn', requestId: 'toolu_1' });
  });

  it('ファイルを変える道具は、変えるファイルと変更の中身を知らせる', () => {
    const input = { file_path: '/work/a', content: 'x' };
    receive(assistant('m1', { type: 'tool_use', id: 'w', name: 'Write', input }));
    expect(events.at(-1)).toMatchObject({ type: 'tool', paths: ['/work/a'] });
    receive(ask('Write', input, 'w'));
    const edits = [{ path: '/work/a', change: { kind: 'write', content: 'x' } }];
    expect(events.at(-1)).toMatchObject({ type: 'permission', edits });
  });

  it('確認の理由と種類を、届いたときだけ付ける', () => {
    const outside = ask('Write', { file_path: '/tmp/a', content: 'a' });
    Object.assign(outside['request'] as Raw, {
      decision_reason: 'Path is outside allowed working directories',
      decision_reason_type: 'workingDir',
    });
    const joined = ask('Bash', { command: 'a && b' }, 'toolu_3');
    Object.assign(joined['request'] as Raw, { decision_reason_type: 'subcommandResults' });
    receive(outside, ask('Bash', { command: 'ls' }, 'toolu_2'), joined);
    expect(events[0]).toMatchObject({
      reason: 'Path is outside allowed working directories',
      reasonType: 'workingDir',
    });
    expect(events[1]).not.toHaveProperty('reason');
    expect(events[1]).not.toHaveProperty('reasonType');
    expect(events[2]).toMatchObject({ reasonType: 'subcommandResults' });
    expect(events[2]).not.toHaveProperty('reason');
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
    const { request_id } = sent.at(-1) ?? {};
    receive({ type: 'control_response', response: { subtype: 'success', request_id } });
    expect(sent.map((m) => (m['request'] as Raw | undefined)?.['mode'] ?? m['type'])).toEqual([
      'user',
      'default',
      'user',
    ]);
  });
});

describe('計画中の制限', () => {
  it('起動のとき、道具を使う前の見張りを登録する', () => {
    expect(sent[0]).toMatchObject({
      type: 'control_request',
      request: {
        subtype: 'initialize',
        hooks: {
          PreToolUse: [{ hookCallbackIds: ['plan-guard'] }],
          PostToolUse: [{ matcher: 'Bash', hookCallbackIds: ['command-ran'] }],
        },
      },
    });
  });

  it.each(['initialize', 'set_permission_mode'])(
    'CLIが %s を受け付けなければ、続けずに止める',
    (subtype) => {
      session.send('やって', 'default');
      const request = sent.find((m) => (m['request'] as Raw | undefined)?.['subtype'] === subtype);
      const response = { subtype: 'error', request_id: request?.['request_id'], error: '不明' };
      receive({ type: 'control_response', response });
      expect(events).toEqual([
        { type: 'failure', message: expect.stringContaining(`（${subtype}）`), fatal: true },
      ]);
      expect(stops).toBe(1);
    },
  );

  const decision = (): unknown =>
    ((reply() as Raw)['hookSpecificOutput'] as Raw | undefined)?.['permissionDecision'];

  it('承認までは、利用者の設定で許してあっても変更を止める。承認の後は設定に従う', () => {
    receive(hook('Write', { file_path: '/work/a.ts' }));
    expect(decision()).toBe('deny');
    receive(ask('ExitPlanMode', { plan: '計画' }));
    session.answer('toolu_1', {
      kind: 'plan',
      approve: true,
      comment: '',
      text: '',
      mode: 'default',
    });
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
    ['Bash', { command: 'git log --oneline -5 && cat a 2>/dev/null | head -3' }, undefined],
    ['Bash', { command: `rg -n "a.*b|c" 'src dir' 2>&1` }, undefined],
    ['Bash', { command: 'find src -name "*.ts"' }, undefined],
    ['Bash', { command: 'find . -delete' }, 'ask'],
    ['Bash', { command: 'find . -name a -rm' }, 'ask'],
    ['Bash', { command: 'find src -maxdepth 2 -type f -not -name a' }, undefined],
    ['Bash', { command: 'find . -mtime -1 -size -5k' }, undefined],
    ['Bash', { command: 'grep -rn a src' }, undefined],
    ['Bash', { command: 'grep --filter=./x a b' }, 'ask'],
    ['Bash', { command: 'ls\n2>/dev/null touch a' }, 'ask'],
    ['Bash', { command: 'ls\n2>&1 rm a' }, 'ask'],
    ['Agent', { prompt: '調べる' }, undefined],
    ['Agent', { prompt: '調べる', isolation: 'worktree' }, 'ask'],
    ['mcp__db__query', { sql: 'DELETE FROM t' }, 'ask'],
    ['mcp__db__find_and_modify', {}, 'ask'],
    ['Bash', { command: 'find . "-exec" rm a +' }, 'ask'],
    ['Bash', { command: 'ls\nrm a' }, 'ask'],
    ['Bash', { command: 'ls | tee a' }, 'ask'],
    ['Bash', { command: 'ls & rm a' }, 'ask'],
    ['Bash', { command: 'cat "$(rm a)"' }, 'ask'],
    ['Bash', { command: 'cat <(rm a)' }, 'ask'],
    ['Bash', { command: "cat 'a" }, 'ask'],
    ['Bash', { command: 'A=1 ls' }, 'ask'],
    ['Bash', { command: 'sort -uo a b' }, 'ask'],
    ['Bash', { command: 'uniq a b' }, 'ask'],
    ['Bash', { command: 'git diff "--output=a"' }, 'ask'],
    ['Bash', { command: 'git diff --outpu=a' }, 'ask'],
    ['Bash', { command: 'git diff {--output=a,b}' }, 'ask'],
    ['Bash', { command: 'git ls-remote --upload-pack="touch a" .' }, 'ask'],
    ['Bash', { command: 'rg --hostname-bin=./x a' }, 'ask'],
    ['Bash', { command: 'rg a *' }, 'ask'],
    ['Bash', { command: 'constructor' }, 'ask'],
    ['Bash', { command: '' }, 'ask'],
    ['Monitor', { command: 'rm a' }, 'ask'],
    ['NewTool', {}, 'ask'],
    ['mcp__codegraph__codegraph_explore', {}, undefined],
    ['mcp__docs__getPage', {}, undefined],
    ['mcp__docs__create_list', {}, 'ask'],
    ['mcp__docs__delete_search_index', {}, 'ask'],
    ['mcp__docs__search_and_replace', {}, 'ask'],
    ['mcp__docs__get_or_create_page', {}, 'ask'],
    ['mcp__docs__toggle_list', {}, 'ask'],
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
  it('止めた後にいなくなったと確かめるため、プロセスの番号を渡し、引き継げると答える', () => {
    expect(session.pid).toBe(4321);
    expect(provider.canHandOff).toBe(true);
  });

  it('子まで止まったかを確かめられないWindowsでは、引き継げないと答える', () => {
    const { platform } = process;
    onTestFinished(() => void Object.defineProperty(process, 'platform', { value: platform }));
    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect(claudeProvider({ command: () => 'claude' }).canHandOff).toBe(false);
  });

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
    // 返事をする前に閉じたときに、CLIが残す形
    const closed = [{ ...result[0], is_error: true, content: 'Tool permission stream closed' }];
    expect(isRecorded(user(closed), '［印］', 't1')).toBe(false);
  });

  it('会話の番号だけで記録を探し、無ければ分からないと返す', async () => {
    const root = temporaryDir();
    vi.stubEnv('CLAUDE_CONFIG_DIR', root);
    mkdirSync(join(root, 'projects/a'), { recursive: true });
    mkdirSync(join(root, 'projects/b'));
    const line = JSON.stringify({ type: 'user', message: { content: 'はい［印］' } });
    writeFileSync(join(root, 'projects/b/s1.jsonl'), line);
    const provider = claudeProvider({ command: () => 'claude' });
    const query = { cwd: '/work', ref: 's1', marker: '［印］', requestId: 't1' };
    expect(await provider.wasDelivered(query)).toBe('delivered');
    expect(await provider.wasDelivered({ ...query, marker: '［別］' })).toBe('missing');
    expect(await provider.wasDelivered({ ...query, ref: 's2' })).toBe('unknown');
  });

  it('実行できるファイルだけを、PATHから探す', () => {
    const [first, second] = [temporaryDir(), temporaryDir()];
    vi.stubEnv('PATH', `${first}:${second}`);
    writeFileSync(join(first, 'some-cli'), '');
    chmodSync(join(first, 'some-cli'), 0o644);
    writeFileSync(join(second, 'some-cli'), '');
    chmodSync(join(second, 'some-cli'), 0o755);
    expect(findCommand('some-cli')).toBe(join(second, 'some-cli'));
    expect(findCommand(join(first, 'some-cli'))).toBeUndefined();
    const blocked = (name: string) => claudeProvider({ command: () => name }).blocked?.();
    expect(blocked('no-such-cli')).toMatch(/no-such-cli が見つからない/);
    expect(blocked('some-cli')).toBeUndefined();
  });

  it('Claude Codeの中から起動しても、入れ子と伝わる環境変数を渡さない', () => {
    expect(line.environment).toHaveProperty('PATH');
    expect(line.environment).not.toHaveProperty('CLAUDECODE');
  });

  it('実行する内容を省かずに見せる', () => {
    const edit = { file_path: '/work/src/a.ts', old_string: 'a\nb', new_string: 'c' };
    expect(describeTool('Edit', edit, '/work')).toEqual({
      title: 'Edit: src/a.ts',
      detail: '- a\n- b\n+ c',
      edits: [expect.objectContaining({ path: '/work/src/a.ts' })],
    });
    expect(describeTool('Custom', { x: 1 }, '/work').detail).toContain('"x": 1');
  });

  it('入れ子の値の中の認証情報も伏せる', () => {
    const body = JSON.stringify({ password: 'abc12345678' });
    const { detail } = describeTool('Custom', { a: [`改行\n${FAKE_KEY}`], body }, '/work');
    expect(detail).toContain('改行');
    expect(detail).not.toContain(FAKE_KEY);
    expect(detail).not.toContain('abc12345678');
  });
});

describe('Claude Codeが作る題', () => {
  const asked = (): Raw | undefined =>
    sent.findLast(
      (m) => (m['request'] as Raw | undefined)?.['subtype'] === 'generate_session_title',
    );
  const answer = (response: Raw): void =>
    receive({
      type: 'control_response',
      response: { request_id: asked()?.['request_id'], ...response },
    });

  it('依頼を渡し、CLIの記録に残さない形で頼む', async () => {
    const title = session.title?.('greeting.txtを作って');
    expect(asked()?.['request']).toEqual({
      subtype: 'generate_session_title',
      description: 'greeting.txtを作って',
      persist: false,
    });
    answer({ subtype: 'success', response: { title: 'あいさつの作成' } });
    expect(await title).toBe('あいさつの作成');
  });

  it('題を断られても、会話は止めない', async () => {
    const title = session.title?.('依頼');
    answer({ subtype: 'error', error: 'unknown subtype' });
    expect(await title).toBeUndefined();
    expect(stops).toBe(0);
    expect(events).toEqual([]);
  });
});

it('Claude Codeが返したモデルと権限を知らせる', () => {
  const init = { type: 'system', subtype: 'init', session_id: 's1', model: 'opus' };
  receive({ ...init, permissionMode: 'default' });
  receive({ type: 'system', subtype: 'status', permissionMode: 'plan' });
  expect(profiles).toEqual([
    { type: 'profile', permission: 'default' },
    { type: 'profile', model: 'opus' },
    { type: 'profile', permission: 'plan' },
  ]);
});

describe('Claude Codeの応答中の追加の指示と中断', () => {
  const init: Raw = { type: 'system', subtype: 'init', session_id: 's1' };
  const done: Raw = { type: 'result', subtype: 'success', is_error: false };
  const aborted: Raw = { type: 'result', subtype: 'error_during_execution', is_error: true };
  const lastSaid = (): string => String(sent.findLast((m) => m['type'] === 'user')?.['uuid']);
  const read = (uuid: string): Raw => ({
    type: 'user',
    uuid,
    isReplay: true,
    message: { content: '' },
  });
  const controls = (): unknown[] =>
    sent.flatMap((m) => {
      const { subtype } = (m['request'] ?? {}) as Raw;
      return subtype === undefined || subtype === 'initialize' ? [] : [subtype];
    });
  const cancelled = (isDone: boolean): Raw => {
    const asked = sent.findLast(
      (m) => (m['request'] as Raw | undefined)?.['subtype'] === 'cancel_async_message',
    );
    const response = { cancelled: isDone };
    return {
      type: 'control_response',
      response: { subtype: 'success', request_id: asked?.['request_id'], response },
    };
  };
  const begin = (): void => {
    session.send('直して', 'plan');
    receive(init, read(lastSaid()));
  };

  it('CLIが読み始めた発言を返す引数を付け、読んだら届いたと知らせる', () => {
    expect(line.args).toContain('--replay-user-messages');
    begin();
    expect(session.tell('t1', '急ぎ')).toBe(true);
    expect(sent.at(-1)).toMatchObject({ type: 'user', uuid: 't1' });
    expect(events).toEqual([]);
    receive(read('t1'));
    expect(events).toEqual([{ type: 'told', id: 't1', isRead: true }]);
  });

  it('読んでいない指示があれば、応答が終わっても、次の応答の終わりまで続いていることにする', () => {
    begin();
    session.tell('t1', '急ぎ');
    receive(done);
    expect(events).toEqual([]);
    receive(init, read('t1'), done);
    expect(events.map(({ type }) => type)).toEqual(['told', 'end']);
  });

  it('中断すると、読んでいない指示を先に取り消してから止める', () => {
    begin();
    session.tell('t1', '急ぎ');
    session.interrupt();
    expect(controls().slice(-2)).toEqual(['cancel_async_message', 'interrupt']);
    receive(cancelled(true), aborted);
    expect(events).toEqual([
      { type: 'told', id: 't1', isRead: false },
      { type: 'end', interrupted: true },
    ]);
  });

  it('取り消せずに次の応答が始まったら、それも止める', () => {
    begin();
    session.tell('t1', '急ぎ');
    session.interrupt();
    receive(cancelled(false), aborted);
    expect(events).toEqual([]);
    receive(init);
    expect(controls().at(-1)).toBe('interrupt');
    receive(read('t1'), aborted);
    expect(events.at(-1)).toEqual({ type: 'end', interrupted: true });
  });

  it('応答が始まる前に中断したら、読まれなかったことと終わりを知らせる', () => {
    session.send('直して', 'plan');
    expect(session.hasUnread?.()).toBe(true);
    session.interrupt();
    receive(cancelled(true));
    expect(events).toEqual([{ type: 'unread' }, { type: 'end', interrupted: true }]);
    expect(session.hasUnread?.()).toBe(false);
  });

  it('起動の途中の中断で、取り消したことが別の知らせで届いても、読まれなかったことと終わりを1回だけ知らせる', () => {
    const lifecycle = (state: string): Raw => ({
      type: 'command_lifecycle',
      command_uuid: lastSaid(),
      state,
    });
    session.send('直して', 'plan');
    receive(lifecycle('queued'));
    session.interrupt();
    receive(cancelled(false));
    expect(events).toEqual([]);
    receive(lifecycle('cancelled'));
    expect(events).toEqual([{ type: 'unread' }, { type: 'end', interrupted: true }]);
    begin();
    receive(lifecycle('started'), aborted, lifecycle('cancelled'));
    expect(events).toHaveLength(3);
  });

  it('利用者のフックが断った発言は、読まれなかったことと理由を知らせ、作業中のままにしない', () => {
    const blocked = (id: string): Raw => ({
      ...done,
      result: 'operation blocked by hook: だめ',
      user_message_uuids: [id],
      prompt_ending: { kind: 'blocked_by_hook' },
    });
    session.send('直して', 'plan');
    receive(init, blocked(lastSaid()));
    expect(events).toEqual([
      { type: 'unread' },
      { type: 'failure', message: expect.stringContaining('だめ') as string, fatal: false },
    ]);
    events.length = 0;
    begin();
    session.tell('t1', '急ぎ');
    receive(done, init, blocked('t1'));
    expect(events.map(({ type }) => type)).toEqual(['told', 'failure']);
    expect(events[0]).toMatchObject({ id: 't1', isRead: false });
  });

  it('終わりに読んだ発言の番号が付いていれば、読んだ知らせが無くても終わる', () => {
    session.send('直して', 'plan');
    receive(init, { ...done, user_message_uuids: [lastSaid()] });
    expect(events).toEqual([{ type: 'end', interrupted: false }]);
  });

  it('発言を送らなくても始まった応答を、始まりとして知らせる', () => {
    begin();
    receive(done);
    expect(begins).toHaveLength(1);
    receive(init);
    expect(begins).toHaveLength(2);
  });

  it('応答の途中で読まれた指示を、CLIの記録から見つける', () => {
    const attachment = { type: 'queued_command', prompt: [{ type: 'text', text: '急ぎ［印］' }] };
    const row = JSON.stringify({ type: 'attachment', attachment });
    expect(isRecorded(row, '［印］', undefined)).toBe(true);
    // まだ読まれていない控え
    const waiting = JSON.stringify({ type: 'queue-operation', content: '急ぎ［印］' });
    expect(isRecorded(waiting, '［印］', undefined)).toBe(false);
  });
});

describe('Claude Codeの画像と`/`コマンド', () => {
  const image = (): { path: string; type: string } => {
    const path = join(temporaryDir(), 'a.png');
    writeFileSync(path, 'PNG');
    return { path, type: 'image/png' };
  };
  const data = Buffer.from('PNG').toString('base64');
  const block = { type: 'image', source: { type: 'base64', media_type: 'image/png', data } };
  const content = (): unknown => (sent.at(-1)?.['message'] as Raw)['content'];

  it('コマンドがそのまま動くよう、画像を先に、文を最後に置く', () => {
    session.send('/review 見た目', 'plan', undefined, [image()]);
    expect(content()).toEqual([block, { type: 'text', text: '/review 見た目' }]);
  });

  it('応答の途中へも、画像を付けて伝える', () => {
    session.send('直して', 'plan');
    session.tell('t1', 'これも', [image()]);
    expect(content()).toEqual([block, { type: 'text', text: 'これも' }]);
  });

  it('会話を要約したら、経過に出す', () => {
    receive({ type: 'system', subtype: 'compact_boundary', session_id: 's1', uuid: 'u1' });
    expect(events).toEqual([
      { type: 'tool', id: 'u1', title: '会話を要約して縮めた', status: 'done' },
    ]);
  });
});

describe('Claude Codeの残量と下位のエージェント', () => {
  const task = (subtype: string, more: Raw): Raw => ({
    ...{ type: 'system', subtype, task_id: 'k1' },
    ...more,
  });
  const started = task('task_started', {
    ...{ tool_use_id: 't1', description: '調べる', prompt: '読んで', task_type: 'local_agent' },
  });
  const asked = () =>
    sent.find((m) => (m['request'] as Raw | undefined)?.['subtype'] === 'get_context_usage');
  const reply = (response: Raw): Raw => ({
    type: 'control_response',
    response: { request_id: asked()?.['request_id'], ...response },
  });

  it('始めた道具の行を引き継ぎ、終わりと結果を知らせる', () => {
    receive(assistant('m', { type: 'tool_use', id: 't1', name: 'Agent', input: {} }), started);
    receive(task('task_updated', { patch: { status: 'completed' } }));
    receive(task('task_notification', { status: 'completed', summary: '1行だけ' }));
    const agent = { type: 'agent', id: 't1', name: '調べる' };
    expect(events.slice(1)).toEqual([
      { ...agent, status: 'running', task: '読んで' },
      { ...agent, status: 'done' },
      { ...agent, status: 'done', result: '1行だけ' },
    ]);
    const before = events.length;
    const content = [{ type: 'tool_result', tool_use_id: 't1', content: '1行だけ' }];
    receive({ type: 'user', message: { content }, parent_tool_use_id: null });
    expect(events).toHaveLength(before);
  });

  it.each([
    ['failed', 'failed'],
    ['killed', 'stopped'],
    ['stopped', 'stopped'],
  ])('%sは%sと知らせる', (status, expected) => {
    receive(started, task('task_updated', { patch: { status } }));
    expect(events.at(-1)).toMatchObject({ type: 'agent', status: expected });
  });

  it('裏のコマンドは、下位のエージェントにしない', () => {
    receive(task('task_started', { task_type: 'local_bash', description: 'sleep' }));
    receive(task('task_notification', { status: 'completed' }));
    expect(events).toEqual([]);
  });

  it('許可の要求に、エージェントの名前を添える', () => {
    receive(started);
    const request = { ...(ask('Bash', { command: 'ls' })['request'] as Raw), agent_id: 'k1' };
    receive({ ...ask('Bash', {}), request });
    expect(events.at(-1)).toMatchObject({ type: 'permission', agent: '調べる' });
    const question = ask('AskUserQuestion', { questions: [] });
    receive({ ...question, request: { ...(question['request'] as Raw), agent_id: 'k1' } });
    expect(events.at(-1)).toMatchObject({ type: 'question', agent: '調べる' });
  });

  it('応答が終わるたびに残量を聞き、要約が始まる量とモデルの上限を分けて返す', () => {
    receive({ type: 'result', subtype: 'success' });
    const more = { rawMaxTokens: 400, autoCompactThreshold: 367, isAutoCompactEnabled: true };
    receive(reply({ subtype: 'success', response: { totalTokens: 30, ...more } }));
    expect(events.at(-1)).toEqual({ type: 'context', used: 30, compactAt: 367, max: 400 });
  });

  it('自動の要約を切ってあれば、要約が始まる量を返さない', () => {
    receive({ type: 'result', subtype: 'success' });
    const more = { rawMaxTokens: 400, autoCompactThreshold: 367, isAutoCompactEnabled: false };
    receive(reply({ subtype: 'success', response: { totalTokens: 30, ...more } }));
    expect(events.at(-1)).toEqual({ type: 'context', used: 30, max: 400 });
  });

  it('残量を聞けなくても、会話を止めない', () => {
    receive({ type: 'result', subtype: 'success' });
    const before = events.length;
    receive(reply({ subtype: 'error', error: 'unknown' }));
    expect(events).toHaveLength(before);
    expect(stops).toBe(0);
  });
});

describe('会話間のツール', () => {
  const ARGS = { to: 'c2', body: '型を変えた', expectReply: false };
  const SEND = 'mcp__task-messaging__send_message';
  let tools: FakeTools;
  const start = (mode: 'default' | 'plan' = 'default', servers?: FakeServers): AgentSession => {
    tools = new FakeTools();
    sent = [];
    return claudeProvider({
      command: () => 'claude',
      connect: (options) => {
        line = options;
        return { send: (m) => sent.push(m as Raw) > 0, stop: () => undefined };
      },
    }).start({
      cwd: '/work',
      mode,
      tools,
      ...(servers === undefined ? {} : { servers }),
      onSession: () => undefined,
      emit: (e) => events.push(e),
    });
  };
  const settle = () => new Promise((done) => setTimeout(done, 0));
  /** `sdk`は、この起動で渡したMCP。 */
  const own = (tool: string, input: Raw, source = 'sdk'): Raw => {
    const message = ask(tool, input);
    const request = { ...(message['request'] as Raw), mcp_server: { source } };
    return { ...message, request };
  };
  const decision = (): unknown =>
    ((reply() as Raw | undefined)?.['hookSpecificOutput'] as Raw | undefined)?.[
      'permissionDecision'
    ];

  it('設定ファイルを書き換えず、起動の引数と初めの指示でツールを渡す', () => {
    start();
    const config = line.args[line.args.indexOf('--mcp-config') + 1] ?? '';
    expect(JSON.parse(config)).toEqual({
      mcpServers: { 'task-messaging': { type: 'sdk', name: 'task-messaging' } },
    });
    expect(sent[0]).toMatchObject({ request: { sdkMcpServers: ['task-messaging'] } });
  });

  it('CLIから届いたMCPの1通に答え、通知にも返事を返す', async () => {
    start();
    const call = (message: Raw): Raw => ({
      ...{ type: 'control_request', request_id: 'm1' },
      request: { subtype: 'mcp_message', server_name: 'task-messaging', message },
    });
    receive(call({ id: 7, method: 'tools/list' }));
    await settle();
    expect(reply()).toEqual({ mcp_response: { jsonrpc: '2.0', id: 7, result: {} } });
    receive(call({ method: 'notifications/initialized' }));
    await settle();
    expect(reply()).toEqual({ mcp_response: { jsonrpc: '2.0', id: 0, result: {} } });
    expect(tools.handled).toHaveLength(2);
  });

  it('都度起動のMCPサーバーも同じ入出力で渡し、届いた1通を名前で振り分ける', async () => {
    const servers = new FakeServers(['browser', 'graph']);
    start('default', servers);
    const config = line.args[line.args.indexOf('--mcp-config') + 1] ?? '';
    expect(JSON.parse(config)).toEqual({
      mcpServers: {
        'task-messaging': { type: 'sdk', name: 'task-messaging' },
        browser: { type: 'sdk', name: 'browser' },
        graph: { type: 'sdk', name: 'graph' },
      },
    });
    const names = ['task-messaging', 'browser', 'graph'];
    expect(sent[0]).toMatchObject({ request: { sdkMcpServers: names } });
    const call = (server_name: string): Raw => ({
      ...{ type: 'control_request', request_id: server_name },
      request: { subtype: 'mcp_message', server_name, message: { id: 7, method: 'tools/list' } },
    });
    receive(call('graph'));
    await settle();
    expect(reply()).toMatchObject({ mcp_response: { id: 7, result: { name: 'graph' } } });
    expect(servers.handled).toEqual([{ name: 'graph', message: { id: 7, method: 'tools/list' } }]);
    expect(tools.handled).toEqual([]);
    receive(call('task-messaging'));
    await settle();
    expect([tools.handled.length, servers.handled.length]).toEqual([1, 1]);
    // 知らない名前を、会話間のツールに答えさせない
    receive(call('other'));
    await settle();
    expect(reply()).toMatchObject({ mcp_response: { id: 7, error: { code: -32601 } } });
    expect([tools.handled.length, servers.handled.length]).toEqual([1, 1]);
  });

  it('都度起動のMCPサーバーの道具は、利用者の登録と同じに聞き、計画中は止める', () => {
    start('default', new FakeServers());
    receive(own('mcp__browser__send_message', ARGS));
    expect(events.at(-1)).toMatchObject({
      ...{ type: 'permission', title: 'mcp__browser__send_message' },
    });
    expect(events.at(-1)).not.toHaveProperty('isSpeaking');
    receive(hook('mcp__browser__browser_click', {}, 'default'));
    expect(decision()).toBeUndefined();
    start('plan', new FakeServers());
    receive(hook('mcp__browser__browser_click', {}));
    expect(decision()).toBe('ask');
  });

  it('送信は利用者に聞き、許可したときだけ、CLIへ返す前に1回分を通す', () => {
    const chat = start();
    receive(own(SEND, ARGS));
    expect(events.at(-1)).toMatchObject({
      ...{ type: 'permission', title: '別の会話へ送る: 相手', detail: '型を変えた' },
      isSpeaking: true,
    });
    chat.answer('toolu_1', { kind: 'permission', allow: false });
    expect([tools.permits, reply()]).toMatchObject([[], { behavior: 'deny' }]);
    receive(own(SEND, ARGS));
    chat.answer('toolu_1', { kind: 'permission', allow: true });
    expect([tools.permits, reply()]).toMatchObject([[ARGS], { behavior: 'allow' }]);
  });

  it('送信のほかのツールと、許してある送信は、聞かずに通す', () => {
    start();
    receive(own('mcp__task-messaging__list_sessions', {}));
    expect(reply()).toMatchObject({ behavior: 'allow' });
    tools.isAllowed = true;
    receive(own(SEND, ARGS));
    expect(reply()).toMatchObject({ behavior: 'allow' });
    expect([events, tools.permits]).toEqual([[], []]);
  });

  it('利用者の設定にある同じ名前のMCPは、ふつうの操作として聞く', () => {
    start();
    const before = sent.length;
    receive(own('mcp__task-messaging__list_sessions', {}, 'user'));
    expect(events).toHaveLength(1);
    expect(events[0]).not.toHaveProperty('isSpeaking');
    expect(sent).toHaveLength(before);
  });

  it('CLIの設定で許してあっても、初めの送信は必ず聞かせる', () => {
    start();
    receive(hook(SEND, ARGS, 'default'));
    expect(decision()).toBe('ask');
    receive(hook('SendMessage', { to: 'other', message: 'a' }, 'default'));
    expect(decision()).toBe('ask');
    receive(hook('mcp__task-messaging__list_sessions', {}, 'default'));
    expect(decision()).toBeUndefined();
    tools.isAllowed = true;
    for (const [name, input] of [
      [SEND, ARGS],
      ['SendMessage', { to: 'other' }],
    ] as const) {
      receive(hook(name, input, 'default'));
      expect(decision()).toBeUndefined();
    }
  });

  it('CLIの本体の送信は、計画中は許してあっても断り、下位のエージェント宛ては止めない', () => {
    start('plan');
    tools.isAllowed = true;
    receive(hook('SendMessage', { to: 'other', message: 'a' }));
    expect(decision()).toBe('deny');
    start();
    receive(
      assistant('m1', { type: 'tool_use', id: 't1', name: 'Agent', input: { name: 'reader' } }),
    );
    // 始まるまでは、同じ名前の別の会話かもしれない
    receive(hook('SendMessage', { to: 'reader', message: 'a' }, 'default'));
    expect(decision()).toBe('ask');
    const started = { type: 'system', subtype: 'task_started', task_type: 'local_agent' };
    receive({ ...started, task_id: 'a1', tool_use_id: 't1' });
    for (const to of ['reader', 'a1', 'main']) {
      receive(hook('SendMessage', { to, message: 'a' }, 'default'));
      expect([to, decision()]).toEqual([to, undefined]);
    }
  });

  it('CLIの本体の送信を聞くときも、「この会話の間は許可」を選べる', () => {
    start();
    receive(ask('SendMessage', { to: 'other', message: 'a' }));
    expect(events.at(-1)).toMatchObject({ type: 'permission', isSpeaking: true });
  });

  it('動いている会話に、流れに残さずに質問する', async () => {
    const chat = start();
    const answered = chat.ask?.('型は？');
    const asked = sent.at(-1);
    expect(asked).toMatchObject({ request: { subtype: 'side_question', question: '型は？' } });
    const respond = (more: Raw): Raw => ({
      type: 'control_response',
      response: { request_id: asked?.['request_id'], ...more },
    });
    receive(respond({ subtype: 'success', response: { response: 'Peer型' } }));
    expect(await answered).toBe('Peer型');
    const failed = chat.ask?.('型は？');
    const id = sent.at(-1)?.['request_id'];
    receive({
      type: 'control_response',
      response: { subtype: 'error', request_id: id, error: 'no' },
    });
    await expect(failed).rejects.toThrow('no');
    const cut = chat.ask?.('型は？');
    chat.stop();
    await expect(cut).rejects.toThrow('止めた');
    expect(events).toEqual([]);
  });

  it('別のプロセスでの質問は、取りやめの知らせで止め、その理由を投げる', async () => {
    const stop = vi.fn();
    const asked = claudeProvider({
      command: () => 'claude',
      connect: () => ({ send: () => true, stop }),
    });
    const closing = new AbortController();
    const query = { cwd: '/work', ref: 's1', question: '型は？', signal: closing.signal };
    const answer = asked.ask?.(query);
    expect(stop).not.toHaveBeenCalled();
    closing.abort(new Error('閉じた'));
    await expect(answer).rejects.toThrow('閉じた');
    expect(stop).toHaveBeenCalledTimes(1);
    await expect(asked.ask?.(query)).rejects.toThrow('閉じた');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('動いていない会話には、記録を残さない別のプロセスで質問する', async () => {
    const provider = claudeProvider({
      command: () => 'claude',
      connect: (options) => {
        line = options;
        const send = (message: unknown): boolean => {
          const { request_id, request } = message as { request_id: string; request: Raw };
          const response = request['subtype'] === 'side_question' ? { response: 'Peer型' } : {};
          const body = { subtype: 'success', request_id, response };
          queueMicrotask(() => options.onMessage({ type: 'control_response', response: body }));
          return true;
        };
        return { send, stop: () => undefined };
      },
    });
    expect(await provider.ask?.({ cwd: '/work', ref: 's1', question: '型は？' })).toBe('Peer型');
    expect(line.args).toEqual(
      expect.arrayContaining(['--no-session-persistence', '--resume', 's1']),
    );
  });
});

describe('Claude Codeの使った量', () => {
  const result = (output: number, own: number): Raw => ({
    ...{ type: 'result', subtype: 'success', result: '' },
    modelUsage: { haiku: { inputTokens: 1, outputTokens: output, costUSD: output } },
    usage: { input_tokens: 0, output_tokens: own },
  });
  const outputs = (): unknown[] =>
    events.flatMap((each) =>
      each.type === 'spent' ? each.models.map((m) => ('output' in m ? m.output : '不明')) : [],
    );

  it('応答の終わりごとに、増えた分を、終わりより先に知らせる', () => {
    receive(result(10, 10), result(15, 5));
    expect(events.map(({ type }) => type)).toEqual(['spent', 'end', 'spent', 'end']);
    expect(events[0]).toEqual({
      type: 'spent',
      models: [
        { ...{ model: 'haiku', input: 1, cacheRead: 0, cacheWrite: 0 }, output: 10, costUsd: 10 },
      ],
    });
    expect(outputs()).toEqual([10, 5]);
  });

  it('再開したら、渡された前の累計から数え、新しい累計を返す', () => {
    const onTotals = vi.fn();
    const before = { haiku: { input: 1, cacheRead: 0, cacheWrite: 0, output: 10, costUsd: 10 } };
    const begin = (more: object): void =>
      void provider.start({
        ...{ cwd: '/work', mode: 'default', resume: 's1', onSession: () => undefined },
        ...{ onTotals, emit: (event) => void events.push(event) },
        ...more,
      });
    begin({ totals: before });
    // 本体の分は4で、残りは脇の質問など
    receive(result(15, 4));
    expect(outputs()).toEqual([5]);
    expect(onTotals).toHaveBeenCalledWith({
      haiku: { input: 1, cacheRead: 0, cacheWrite: 0, output: 15, costUsd: 15 },
    });
  });

  it('数えたことの無い会話を再開したら、拡張機能が数え始める前の分を入れない', () => {
    provider.start({
      ...{ cwd: '/work', mode: 'default', resume: 's1', onSession: () => undefined },
      emit: (event) => void events.push(event),
    });
    receive(result(20, 3), result(24, 4));
    expect(outputs()).toEqual([3, 4]);
  });

  it('使った分が無ければ、無いと知らせる。中断して累計が増えなければ、分からないので知らせない', () => {
    receive(result(10, 10), result(10, 0), { ...result(10, 0), modelUsage: {} });
    const spent = () => events.filter(({ type }) => type === 'spent');
    expect(spent().slice(1)).toEqual([
      { type: 'spent', models: [] },
      { type: 'spent', models: [] },
    ]);
    const halt = (output: number): void => {
      session.send('頼む', 'plan');
      session.interrupt();
      receive({ ...result(output, 0), subtype: 'error_during_execution', is_error: true });
    };
    halt(10);
    expect(spent()).toHaveLength(3);
    halt(12);
    expect(outputs()).toEqual([10, 2]);
  });
});
