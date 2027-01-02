import { beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeProvider } from '../../src/core/adapters/claude';
import { outsideOf, toAction, TRUST_ON, whyNoBox } from '../../src/core/adapters/claudeTrust';
import type { AgentEvent, AgentSession } from '../../src/core/agent';
import type { LineProcessOptions } from '../../src/core/lineProcess';
import { review, type Action, type Verdict } from '../../src/core/review/review';
import type { Mode } from '../../src/shared/model';
import { CHECKED, FakeCheck, FakeServers, FakeTools } from './helpers';
import { Lab } from './publishLab';

// 届く行の形は、Claude Code 2.1.358の実際の応答から取った
type Raw = Record<string, unknown>;
let sent: Raw[];
let events: AgentEvent[];
let line: LineProcessOptions;
let session: AgentSession;
let stops: number;
let isAuto: boolean;
let doubts: (string | undefined)[];
/** 事前に許した公開の確かめ。無ければ、確かめずに聞く。 */
let check: { offer(action: Action, verdict: Verdict, at: string): Verdict } | undefined;

const receive = (message: Raw): void => line.onMessage(message);
const requests = (subtype: string): Raw[] =>
  sent.filter((m) => (m['request'] as Raw | undefined)?.['subtype'] === subtype);
const settingsSent = (): unknown[] =>
  requests('apply_flag_settings').map((m) => (m['request'] as Raw)['settings']);
const userTexts = (): Raw[] => sent.filter((m) => m['type'] === 'user');
const reply = (id: string): unknown =>
  sent
    .map((m) => m['response'] as Raw | undefined)
    .find((response) => response?.['request_id'] === id)?.['response'];
const kinds = (): string[] => events.map((event) => event.type);

/** まだ答えていない指示へ、順に成功を返す。設定を聞かれたら、effectiveを返す。 */
const settled = new Set<unknown>();
function succeed(effective: Raw = TRUST_ON): void {
  for (let i = 0; i < sent.length; i += 1) {
    const message = sent[i];
    if (message?.['type'] !== 'control_request' || settled.has(message['request_id'])) continue;
    settled.add(message['request_id']);
    const isSettings = (message['request'] as Raw)['subtype'] === 'get_settings';
    receive({
      type: 'control_response',
      response: {
        ...{ subtype: 'success', request_id: message['request_id'] },
        response: isSettings ? { effective, applied: { model: 'm', effort: 'low' } } : {},
      },
    });
  }
}

function open(mode: Mode, tools?: FakeTools, servers?: FakeServers): void {
  [sent, events, stops, isAuto, doubts, check] = [[], [], 0, false, [], undefined];
  settled.clear();
  session = claudeProvider({
    command: () => 'claude',
    connect: (options) => {
      line = options;
      return { send: (m) => sent.push(m as Raw) > 0, stop: () => void (stops += 1), pid: 1 };
    },
  }).start({
    ...{ cwd: '/work', mode, onSession: () => undefined },
    ...(tools === undefined ? {} : { tools }),
    ...(servers === undefined ? {} : { servers }),
    review: (action, doubt) => {
      doubts.push(doubt);
      const found = review(action, '/work', isAuto, doubt);
      return check?.offer(action, found, '/work') ?? found;
    },
    emit: (event) => {
      if (event.type !== 'profile') events.push(event);
    },
  });
}
/** 「確認を省く」権限で話しかけ、囲いが効いたと確かめ終える。 */
function trust(tools?: FakeTools, servers?: FakeServers): void {
  open('trust', tools, servers);
  session.send('頼む', 'trust');
  succeed();
}

const hook = (id: string, tool_name: string, tool_input: Raw, more: Raw = {}): void =>
  receive({
    type: 'control_request',
    request_id: `h-${id}`,
    request: {
      subtype: 'hook_callback',
      callback_id: 'plan-guard',
      input: {
        ...{ hook_event_name: 'PreToolUse', permission_mode: 'acceptEdits' },
        ...{ tool_name, tool_input, tool_use_id: id, ...more },
      },
    },
  });
const ask = (id: string, tool_name: string, input: Raw, more: Raw = {}): void =>
  receive({
    type: 'control_request',
    request_id: `c-${id}`,
    request: { subtype: 'can_use_tool', tool_name, input, tool_use_id: id, ...more },
  });
const bash = (command: string): Raw => ({ command });
/** 公開を含むコマンドを通すときの中身と、見張りの返事。 */
const outside = (input: Raw): Raw => ({ ...input, dangerouslyDisableSandbox: true });
const passedOutside = (input: Raw): Raw => ({
  hookSpecificOutput: {
    ...{ hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    updatedInput: outside(input),
  },
});
const denied = (reason: string): Raw => ({
  hookSpecificOutput: {
    ...{ hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    permissionDecisionReason: reason,
  },
});
const REFUSED = '利用者がこの操作を許可しなかった。';
const PUSH = bash('git push origin main');
const BOX = TRUST_ON['sandbox'] as Raw;

describe('囲いの入れ外し', () => {
  it('囲いが効いたと確かめてから、発言を渡す', () => {
    open('trust');
    session.send('頼む', 'trust');
    expect(settingsSent()).toEqual([TRUST_ON]);
    expect(userTexts()).toEqual([]);
    succeed();
    expect(userTexts()).toHaveLength(1);
    // 同じ権限のままなら、入れ直さない
    session.send('続き', 'trust');
    expect(settingsSent()).toHaveLength(1);
  });

  it.each([
    ['囲いが入っていない', { ...TRUST_ON, sandbox: { enabled: false, failIfUnavailable: true } }],
    ['作れなくても動かす設定になっている', { ...TRUST_ON, sandbox: { enabled: true } }],
    ['認証情報を隠せていない', { ...TRUST_ON, sandbox: { ...BOX, credentials: {} } }],
    ['囲いの外のコマンドを聞かせられない', { ...TRUST_ON, permissions: { ask: ['Bash(rm *)'] } }],
  ])('%sなら、発言を渡さずに止める', (_, effective) => {
    open('trust');
    session.send('頼む', 'trust');
    succeed(effective);
    expect(userTexts()).toEqual([]);
    expect(stops).toBe(1);
    expect(events).toEqual([
      expect.objectContaining({ type: 'failure', fatal: true, message: expect.any(String) }),
    ]);
  });

  it.each(['get_settings', 'apply_flag_settings'])('%sを断られたら、発言を渡さずに止める', (of) => {
    open('trust');
    session.send('頼む', 'trust');
    const refused = requests(of).at(-1)?.['request_id'];
    receive({
      type: 'control_response',
      response: { subtype: 'error', request_id: refused, error: '受け付けない' },
    });
    expect(userTexts()).toEqual([]);
    expect(stops).toBe(1);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'failure',
        message: expect.stringContaining('受け付けない'),
      }),
    ]);
  });

  it('囲いを確かめている間に権限を替えても、次の発言が渡る', () => {
    open('trust');
    session.send('頼む', 'trust');
    session.send('やめて編集だけ', 'edit');
    succeed();
    expect(userTexts()).toHaveLength(1);
    session.send('やっぱり任せる', 'trust');
    session.send('編集', 'edit');
    session.send('任せる', 'trust');
    succeed();
    expect(userTexts()).toHaveLength(2);
    hook('t', 'Bash', PUSH);
    expect(kinds()).toEqual(['permission']);
  });

  it('CLIが今の権限を知らせてきても、確認を省く権限のまま審査する', () => {
    trust();
    receive({ type: 'system', subtype: 'status', permissionMode: 'acceptEdits' });
    hook('t', 'Bash', PUSH);
    expect(kinds()).toEqual(['permission']);
    // CLIの側で別の権限になったら、そちらに従う
    receive({ type: 'system', subtype: 'status', permissionMode: 'default' });
    hook('u', 'Bash', PUSH);
    expect(reply('h-u')).toEqual({});
  });

  it('利用者の設定で囲いの外になるコマンドは、渡した文の中まで見る', () => {
    open('trust');
    session.send('頼む', 'trust');
    const excludedCommands = [...(BOX['excludedCommands'] as string[]), 'python3 *'];
    succeed({ ...TRUST_ON, sandbox: { ...BOX, excludedCommands } });
    const inside = `-c "import os; os.system('git push')"`;
    hook('in', 'Bash', bash(`node ${inside}`));
    expect(reply('h-in')).toEqual({});
    hook('out', 'Bash', bash(`python3 ${inside}`));
    expect(kinds()).toEqual(['permission']);
  });

  it('ほかの権限へ戻すと囲いを外し、また選ぶと入れ直して確かめる', () => {
    trust();
    session.send('次', 'edit');
    succeed({});
    expect(settingsSent()).toEqual([TRUST_ON, { permissions: null, sandbox: null }]);
    session.send('また', 'trust');
    expect(settingsSent().at(-1)).toEqual(TRUST_ON);
    expect(userTexts()).toHaveLength(2);
    succeed();
    expect(userTexts()).toHaveLength(3);
  });

  it('計画の承認で選んだときも、作業の始まりより先に囲いを入れる', () => {
    open('plan');
    session.send('計画して', 'plan');
    succeed({});
    ask('p', 'ExitPlanMode', { plan: '# 計画' });
    session.answer('p', { kind: 'plan', approve: true, mode: 'trust', comment: '', text: '' });
    const order = sent.map((m) => (m['request'] as Raw | undefined)?.['settings'] ?? m['response']);
    const boxed = order.findIndex((each) => each === TRUST_ON);
    const approved = order.findIndex((each) => (each as Raw | undefined)?.['request_id'] === 'c-p');
    expect(boxed).toBeGreaterThan(-1);
    expect(approved).toBeGreaterThan(boxed);
    // 確かめ終える前に来た操作も、審査で聞く物は聞く。聞かなくてよい物も、勝手には通さない
    hook('early', 'Bash', PUSH);
    expect(reply('h-early')).toBeUndefined();
    ask('early2', 'Bash', bash('npm test'));
    expect(reply('c-early2')).toBeUndefined();
    expect(kinds()).toEqual(['plan', 'permission', 'permission']);
  });

  it('見張りは、利用者が長く離れていても待てる時間で登録する', () => {
    open('trust');
    const { hooks } = requests('initialize')[0]?.['request'] as { hooks: Raw };
    const [guard] = hooks['PreToolUse'] as { timeout: number }[];
    expect(guard?.timeout).toBeGreaterThanOrEqual(7 * 24 * 60 * 60);
  });
});

describe('道具を使う前の審査', () => {
  beforeEach(() => trust());

  it('聞く物は、返事を待たせて利用者に聞く。断れば、CLIの中で必ず優先される形で断る', () => {
    hook('t', 'Bash', PUSH);
    // `ask`を返すと、PermissionRequestフックが利用者より先に許せてしまう
    expect(reply('h-t')).toBeUndefined();
    expect(events).toEqual([
      expect.objectContaining({
        ...{ type: 'permission', requestId: 't', detail: 'git push origin main' },
        reason: expect.stringContaining('git push'),
      }),
    ]);
    session.answer('t', { kind: 'permission', allow: false });
    expect(reply('h-t')).toEqual(denied(REFUSED));
  });

  it('許した物は、続けて届く許可の要求では聞き直さない。中身が変わっていれば聞く', () => {
    hook('t', 'Bash', PUSH);
    session.answer('t', { kind: 'permission', allow: true });
    expect(reply('h-t')).toEqual({});
    ask('t', 'Bash', PUSH);
    expect(reply('c-t')).toEqual({ behavior: 'allow', updatedInput: PUSH });
    expect(kinds()).toEqual(['permission']);

    hook('u', 'Bash', PUSH);
    session.answer('u', { kind: 'permission', allow: true });
    ask('u', 'Bash', bash('git push --mirror elsewhere'));
    expect(reply('c-u')).toBeUndefined();
    expect(kinds()).toEqual(['permission', 'permission', 'permission']);
  });

  it('1度の許可を、別の呼び出しへ使い回さない', () => {
    hook('t', 'Bash', PUSH);
    session.answer('t', { kind: 'permission', allow: true });
    ask('t', 'Bash', PUSH);
    ask('t', 'Bash', PUSH);
    expect(kinds()).toEqual(['permission', 'permission']);
  });

  it('聞かなくてよい物は、何も言わずに通す', () => {
    hook('t', 'Bash', bash('npm test'));
    expect(reply('h-t')).toEqual({});
    hook('w', 'Write', { file_path: '/work/a.ts', content: '' });
    expect(reply('h-w')).toEqual({});
    expect(events).toEqual([]);
  });

  it('CLIが取り下げたら、聞くのをやめる', () => {
    hook('t', 'Bash', PUSH);
    receive({ type: 'control_cancel_request', request_id: 'h-t' });
    expect(events.at(-1)).toEqual({ type: 'withdrawn', requestId: 't' });
    expect(session.answer('t', { kind: 'permission', allow: true })).toBe(false);
  });

  it('計画の返事を待つために止めるとき、待たせている物も断る', () => {
    hook('t', 'Bash', PUSH);
    session.freeze?.();
    expect(reply('h-t')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
  });

  it('本体の応答が終わったら、答えを待たせていた物を断る。待たせたままにしない', () => {
    hook('t', 'Bash', PUSH, { agent_id: 'sub' });
    ask('u', 'Bash', PUSH);
    receive({ type: 'result', subtype: 'success', is_error: false, result: '' });
    expect(reply('h-t')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(reply('c-u')).toMatchObject({ behavior: 'deny' });
    // 終わった後に聞いてきた物は、答えられる
    hook('v', 'Bash', PUSH, { agent_id: 'sub' });
    expect(session.answer('v', { kind: 'permission', allow: true })).toBe(true);
    expect(reply('h-v')).toEqual({});
  });

  it('質問と計画は、審査に掛けない', () => {
    hook('q', 'AskUserQuestion', { questions: [] });
    expect(reply('h-q')).toEqual({});
    ask('q', 'AskUserQuestion', { questions: [] });
    expect(kinds()).toEqual(['question']);
  });
});

describe('許可の要求の審査', () => {
  beforeEach(() => trust());

  it('囲いの外で動かす頼みでも、聞く物でなければ通す', () => {
    const input = { command: 'docker ps', dangerouslyDisableSandbox: true };
    ask('t', 'Bash', input, { decision_reason_type: 'sandboxOverride' });
    expect(reply('c-t')).toEqual({ behavior: 'allow', updatedInput: input });
    expect(events).toEqual([]);
  });

  it('聞く物は、審査の理由を付けて聞く', () => {
    ask('t', 'Bash', PUSH);
    expect(reply('c-t')).toBeUndefined();
    expect(events).toEqual([
      expect.objectContaining({ reason: expect.stringContaining('git push') }),
    ]);
    session.answer('t', { kind: 'permission', allow: false });
    expect(reply('c-t')).toEqual({ behavior: 'deny', message: REFUSED });
  });

  it('CLIの安全確認が止めた物は、審査で気づかなくても聞く', () => {
    const doubt = { decision_reason_type: 'safetyCheck', decision_reason: '怪しい場所' };
    ask('t', 'Bash', bash('npm test'), doubt);
    expect(doubts).toEqual(['怪しい場所']);
    expect(events).toEqual([expect.objectContaining({ reason: '怪しい場所' })]);
    // 理由の文が無くても聞く
    ask('u', 'Bash', bash('npm test'), { decision_reason_type: 'safetyCheck' });
    expect(kinds()).toEqual(['permission', 'permission']);
  });

  it('ほかの権限では審査せず、CLIが聞いてきた物をそのまま利用者に聞く', () => {
    session.send('次', 'edit');
    succeed({});
    ask('t', 'Bash', bash('npm test'));
    hook('u', 'Bash', PUSH);
    expect(kinds()).toEqual(['permission']);
    expect(reply('h-u')).toEqual({});
    expect(doubts).toEqual([]);
  });
});

describe('Autoモード', () => {
  beforeEach(() => {
    trust();
    isAuto = true;
  });

  it('聞かずに通し、通したことを1回だけ残す', () => {
    hook('t', 'Bash', PUSH);
    // 行き先を確かめていないので、囲いの外へは出さない
    expect(reply('h-t')).toEqual({});
    ask('t', 'Bash', PUSH);
    expect(reply('c-t')).toEqual({ behavior: 'allow', updatedInput: PUSH });
    expect(events).toEqual([
      expect.objectContaining({
        ...{ type: 'waived', detail: 'git push origin main' },
        reason: expect.stringContaining('git push'),
      }),
    ]);
  });

  it('安全確認が止めた物も通し、残す', () => {
    ask('t', 'Bash', bash('npm test'), { decision_reason_type: 'safetyCheck' });
    expect(reply('c-t')).toMatchObject({ behavior: 'allow' });
    expect(kinds()).toEqual(['waived']);
  });

  it('変数が空だと根元から消える物は、人を待たずに断って書き直させる', () => {
    hook('t', 'Bash', bash('rm -rf "$DIR"/*'));
    expect(reply('h-t')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    ask('u', 'Bash', bash('rm -rf "$DIR"/*'));
    expect(reply('c-u')).toMatchObject({ behavior: 'deny' });
    expect(events).toEqual([]);
  });

  it('途中でオフにすると、次の操作から聞く', () => {
    isAuto = false;
    hook('t', 'Bash', PUSH);
    expect(kinds()).toEqual(['permission']);
  });
});

describe('事前に許した公開の確かめ', () => {
  const ASK: Verdict & { reason: string } = {
    ...{ how: 'ask', publishing: 'only', reason: '許した行き先ではない（main）' },
    canLeave: true,
  };
  const isDenied = { hookSpecificOutput: { permissionDecision: 'deny' } };
  let checking: FakeCheck;
  beforeEach(() => {
    trust();
    check = checking = new FakeCheck();
  });

  it('通すと決まるまで待たせ、囲いの外で動かし、行き先を1回だけ残す', async () => {
    hook('t', 'Bash', PUSH, { cwd: '/work/sub' });
    expect(reply('h-t')).toBeUndefined();
    expect(events).toEqual([]);
    // 動く場所は、会話を始めた場所ではなく、見張りに届いた場所
    expect(checking.asked).toMatchObject([{ command: PUSH['command'], at: '/work/sub' }]);
    await checking.settle(CHECKED);
    expect(reply('h-t')).toEqual(passedOutside(PUSH));
    expect(events).toEqual([
      expect.objectContaining({
        ...{ type: 'waived', detail: PUSH['command'], to: 'lab.example/me/appのmain' },
      }),
    ]);
    ask('t', 'Bash', outside(PUSH));
    expect(reply('c-t')).toEqual({ behavior: 'allow', updatedInput: outside(PUSH) });
    expect(kinds()).toEqual(['waived']);
  });

  it('聞くと決まれば、その理由で聞く。利用者が許せば、囲いの外で動かす', async () => {
    hook('t', 'Bash', PUSH);
    await checking.settle(ASK);
    expect(reply('h-t')).toBeUndefined();
    expect(events).toMatchObject([{ type: 'permission', requestId: 't', reason: ASK.reason }]);
    session.answer('t', { kind: 'permission', allow: true });
    expect(reply('h-t')).toEqual(passedOutside(PUSH));
    // 外で動かす指定を足した中身で届く要求も、もう聞かない
    ask('t', 'Bash', outside(PUSH));
    expect(reply('c-t')).toEqual({ behavior: 'allow', updatedInput: outside(PUSH) });
    expect(kinds()).toEqual(['permission']);
  });

  it('直し方が決まれば、聞かずに断って返す', async () => {
    hook('t', 'Bash', PUSH);
    await checking.settle({ how: 'deny', reason: '分けて実行する' });
    expect(reply('h-t')).toEqual(denied('分けて実行する'));
    expect(events).toEqual([]);
  });

  it('並んだ物は、それぞれの答えで決まる', async () => {
    hook('t', 'Bash', PUSH);
    hook('u', 'Bash', bash('git push origin dev'));
    await checking.settle({ how: 'deny', reason: '分けて実行する' }, CHECKED);
    expect(reply('h-t')).toEqual(denied('分けて実行する'));
    expect(reply('h-u')).toEqual(passedOutside(bash('git push origin dev')));
  });

  it('確かめて通した物でも、CLIの安全確認が止めれば聞く', async () => {
    hook('t', 'Bash', PUSH);
    await checking.settle(CHECKED);
    const stopped = { decision_reason_type: 'safetyCheck', decision_reason: '怪しい' };
    ask('t', 'Bash', outside(PUSH), stopped);
    expect(reply('c-t')).toBeUndefined();
    expect(doubts.at(-1)).toBe('怪しい');
    expect(kinds()).toEqual(['waived', 'permission']);
  });

  it('確かめた後に中身が変わっていれば聞く', async () => {
    hook('t', 'Bash', PUSH);
    await checking.settle(CHECKED);
    ask('t', 'Bash', outside(bash('git push origin other')));
    expect(reply('c-t')).toBeUndefined();
    expect(kinds()).toEqual(['waived', 'permission']);
  });

  it.each([
    ['計画の返事を待つために止めた', () => session.freeze()],
    ['応答が終わった', () => receive({ type: 'result', subtype: 'success', result: '' })],
  ])('待つ間に%sら断り、後から出た答えでは動かさない', async (_, stop) => {
    hook('t', 'Bash', PUSH);
    stop();
    expect(reply('h-t')).toMatchObject(isDenied);
    expect(checking.stopped).toBe(1);
    const count = sent.length;
    await checking.settle(CHECKED);
    expect(sent).toHaveLength(count);
    expect(kinds()).not.toContain('waived');
  });

  it('待つ間にCLIが取り下げたら、答えない', async () => {
    hook('t', 'Bash', PUSH);
    receive({ type: 'control_cancel_request', request_id: 'h-t' });
    expect(checking.stopped).toBe(1);
    await checking.settle(CHECKED);
    expect(reply('h-t')).toBeUndefined();
    expect(kinds()).not.toContain('waived');
  });

  it.each([
    ['権限を変えた', () => session.send('次', 'edit')],
    ['利用者が止めた', () => session.interrupt()],
  ])('待つ間に%sら、通さずに聞く', async (_, change) => {
    hook('t', 'Bash', PUSH);
    change();
    await checking.settle(CHECKED);
    expect(reply('h-t')).toBeUndefined();
    expect(kinds()).toEqual(['permission']);
  });

  it('公開と一緒に囲いの外へ出る物は、外で動く物として審査し直す', () => {
    // ホームをまとめて探しても、囲いの中なら、認証情報のファイルは隠れている
    check = undefined;
    hook('t', 'Bash', bash('grep -r x ~'));
    expect(reply('h-t')).toEqual({});
    check = checking;
    hook('u', 'Bash', bash('grep -r x ~ && git push origin main'));
    expect(checking.asked).toEqual([]);
    expect(events).toMatchObject([
      { type: 'permission', reason: expect.stringContaining('認証情報のファイル') as string },
    ]);
  });

  it.each([
    ['echo 送る && git push origin main 2>&1 | tail -3', true],
    // ほかの操作、上書き、リリース、読み方の決まらない書き方、設定で動きの変わるgitが混じれば、外へは出さない
    ['git log -1 && git push origin main 2>&1 | tail -3', false],
    ['printf -v PATH %s x; git push origin main', false],
    ['npm test && git push origin main', false],
    ['git push --force origin main 2>&1 | tail -3', false],
    ['gh release create v1 2>&1 | tail -3', false],
    ['echo `date`; git push origin main', false],
  ])(
    '利用者が許したとき、公開と読むだけの物だけを、そう書いてから外で動かす: %s',
    async (command, isOut) => {
      // 何も許していない設定でも、本物の確かめを通す
      const lab = new Lab();
      lab.allowed = [];
      check = lab.publishing;
      hook('t', 'Bash', bash(command), { cwd: lab.work });
      await vi.waitFor(() => expect(events).toHaveLength(1), 5_000);
      vi.unstubAllEnvs();
      const [event] = events as { reason?: string }[];
      expect(event?.reason?.includes('全体を囲いの外で動かす')).toBe(isOut);
      session.answer('t', { kind: 'permission', allow: true });
      expect(reply('h-t')).toEqual(isOut ? passedOutside(bash(command)) : {});
    },
  );

  it('見張りの後に中身が変わった要求も、見張りに届いた場所で審査する', () => {
    hook('t', 'Bash', bash('npm test'), { cwd: '/home/me/.ssh' });
    session.answer('t', { kind: 'permission', allow: true });
    ask('t', 'Bash', bash('npm run build'));
    expect(reply('c-t')).toBeUndefined();
    expect(events.at(-1)).toMatchObject({
      reason: expect.stringContaining('認証情報のファイル') as string,
    });
  });
});

describe('別の会話への送信', () => {
  const SAY = { to: 'other', message: '頼む' };

  it('CLI本体の送信は、返事を待たせて聞く。この会話で送ってよいと決めてあれば聞かない', () => {
    const tools = new FakeTools();
    trust(tools);
    hook('t', 'SendMessage', SAY);
    expect(reply('h-t')).toBeUndefined();
    expect(events).toEqual([expect.objectContaining({ type: 'permission', isSpeaking: true })]);
    vi.spyOn(tools, 'canSpeak').mockReturnValue(true);
    hook('u', 'SendMessage', SAY);
    expect(reply('h-u')).toEqual({});
  });

  it('下位のエージェントへ話すのは聞かない', () => {
    trust(new FakeTools());
    hook('t', 'SendMessage', { to: 'main', message: '終わった' });
    expect(reply('h-t')).toEqual({});
  });

  it('会話間のツールは、本物かを確かめられる許可の要求まで進ませる', () => {
    const tools = new FakeTools();
    trust(tools);
    hook('t', `mcp__${tools.name}__list_sessions`, {});
    expect(reply('h-t')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } });
    ask('t', `mcp__${tools.name}__list_sessions`, {}, { mcp_server: { source: 'sdk' } });
    expect(reply('c-t')).toMatchObject({ behavior: 'allow' });
    // 同じ名前の、利用者が入れたMCP
    ask('u', `mcp__${tools.name}__start_debate`, {}, { mcp_server: { source: 'user' } });
    expect(kinds()).toEqual(['permission']);
  });
});

describe('操作の読み替え', () => {
  const outside = outsideOf({
    sandbox: { excludedCommands: ['git push *', 'gh:*', 'python3 /tools/cs.py *'] },
  });

  it('囲いの外で動かす決まりの始まりを、利用者の設定の分も読む', () => {
    expect(outside).toEqual(['git push', 'gh', 'python3 /tools/cs.py']);
    expect(outsideOf({})).toEqual([]);
    // 全部を外で動かす設定なら、どのコマンドも囲いの中とはみなさない
    const all = outsideOf({ sandbox: { excludedCommands: ['*'] } });
    expect(toAction('Bash', { command: 'npm test' }, true, all)).toMatchObject({
      isContained: false,
    });
  });

  it.each([
    ['npm test', {}, true],
    ['git push origin $(cat x)', {}, false],
    ['  python3 /tools/cs.py run', {}, false],
    ['npm test', { dangerouslyDisableSandbox: true }, false],
  ])('「%s」(%o)が囲いの中で動くか: %s', (command, more, isContained) => {
    const action = toAction('Bash', { command, ...more }, true, outside);
    expect(action).toEqual({ kind: 'command', command, isContained });
  });

  it.each([
    ['EnterWorktree', { name: 'w' }, true],
    ['ExitWorktree', { action: 'remove' }, true],
    ['ExitWorktree', { action: 'remove', discard_changes: true }, false],
    ['RemoteTrigger', {}, false],
    ['mcp__box__delete_file', {}, false],
  ])('%s(%o)が手元に閉じているか: %s', (name, input, isReading) => {
    expect(toAction(name, input, true)).toEqual({ kind: 'tool', name, isReading });
  });

  it('囲いを作れない計算機では、理由を答える', () => {
    expect(whyNoBox('win32')).toContain('Windows');
    expect(whyNoBox('linux', () => true)).toBeUndefined();
    expect(whyNoBox('linux', (name) => name === 'bwrap')).toContain('socat');
    expect(whyNoBox('darwin', () => false)).toBeUndefined();
  });

  it('都度起動のMCPサーバーの道具は、会話間のツールと違い、利用者の登録と同じに審査する', () => {
    trust(new FakeTools(), new FakeServers());
    hook('t', 'mcp__browser__send_message', { body: 'x' });
    expect(reply('h-t')).toBeUndefined();
    expect(events).toEqual([expect.objectContaining({ title: 'mcp__browser__send_message' })]);
    expect(events[0]).not.toHaveProperty('isSpeaking');
    hook('u', 'mcp__browser__get_page', {});
    expect(reply('h-u')).toEqual({});
    // 同じ入出力で渡した物でも、許可の要求だけで通さない
    ask('v', 'mcp__browser__browser_click', {}, { mcp_server: { source: 'sdk' } });
    expect(reply('c-v')).toBeUndefined();
    expect(kinds()).toEqual(['permission', 'permission']);
  });
});
