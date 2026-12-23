/**
 * Antigravityの子の作業を親の会話からたどる（Issue #2713）。
 * 通知と記録の形は、agy 1.6.2とローカルの模擬モデルで取った実測に合わせる。
 */
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shouldResetReportStart } from '../../src/antigravity/acp';
import {
  AntigravityChildRecords,
  type ChildLinks,
  type ChildRecordState,
} from '../../src/antigravity/childRecords';
import { AntigravityTurnLog } from '../../src/antigravity/turnLog';
import { nodeFileSystem } from '../../src/session/nodeFileSystem';
import { runAntigravityTurns } from '../../src/view/antigravityTurns';
import { childActivity, listChildren } from '../../src/webview/missionControl/childActivity';

vi.mock('vscode', () => ({
  EventEmitter: class {
    event = vi.fn();
    fire = vi.fn();
  },
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
  window: {},
}));

const id = (n: number): string => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const PARENT = id(1);
const CHILD_A = id(2);
const CHILD_B = id(3);
const LAUNCH_A = id(12);
const LAUNCH_B = id(13);
const OPERATION = `${CHILD_A}:${id(22)}`;

describe('子の作業の一覧', () => {
  let log: AntigravityTurnLog;
  beforeEach(() => {
    log = new AntigravityTurnLog(() => 1_000);
    log.sent('調べて');
  });

  const say = (text: string): void =>
    log.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }, false);
  const launch = (toolCallId: string, role: string, isReplay = false): void => {
    const common = { toolCallId, name: 'invoke_subagent', kind: 'other' };
    const rawInput = { Prompt: 'p', Role: role, TypeName: 'research' };
    log.update(
      { ...common, sessionUpdate: 'tool_call', status: 'in_progress', rawInput },
      isReplay,
    );
    log.update({ ...common, sessionUpdate: 'tool_call_update', status: 'completed' }, isReplay);
  };
  const operate = (status: string, sessionUpdate = 'tool_call_update'): void =>
    log.update(
      { sessionUpdate, toolCallId: OPERATION, kind: 'execute', title: 'ls -la', status },
      false,
    );
  const turnsOf = async (links?: ChildLinks) => {
    const reply = await runAntigravityTurns(
      { threadId: 'a1', cwd: '/w', limit: 50 },
      () => Promise.resolve(log.source(links)),
      { warn: vi.fn() },
    );
    if (!reply.ok) throw new Error(reply.error);
    return reply.turns;
  };
  const sourceOf = async (links?: ChildLinks, provider = 'antigravity') => ({
    provider,
    key: 'k',
    turns: await turnsOf(links),
    start: 0,
  });
  const linksOf = (a: ChildRecordState, b: ChildRecordState): ChildLinks =>
    new Map([
      [LAUNCH_A, { childId: CHILD_A, state: a }],
      [LAUNCH_B, { childId: CHILD_B, state: b }],
    ]);
  const statusesOf = async (links?: ChildLinks) =>
    listChildren([await sourceOf(links)]).map((c) => [c.ref.id, c.status]);

  it('子2つの起動・状態・操作を、取り違えずに出す', async () => {
    launch(LAUNCH_A, '調査');
    launch(LAUNCH_B, '確認');
    operate('pending', 'tool_call');
    operate('completed');
    const links = linksOf('idle', 'active');
    expect(await statusesOf(links)).toEqual([
      [CHILD_A, 'completed'],
      [CHILD_B, 'running'],
    ]);
    const source = await sourceOf(links);
    const eventsOf = (child: string) =>
      childActivity([source], { provider: 'antigravity', key: 'k', id: child }).events.length;
    expect(eventsOf(CHILD_A)).toBe(2);
    expect(eventsOf(CHILD_B)).toBe(1);
  });

  it('同じ通知が2回届いても1件のままで、終わった操作を実行中へ戻さない', async () => {
    launch(LAUNCH_A, '調査');
    operate('completed');
    const once = await turnsOf(linksOf('idle', 'idle'));
    launch(LAUNCH_A, '調査');
    operate('completed');
    expect(await turnsOf(linksOf('idle', 'idle'))).toHaveLength(once.length);
    operate('in_progress');
    expect(log.source().items.at(-1)?.status).toBe('completed');
  });

  it('同じ子IDを持つほかのCLIの会話と混ざらない', async () => {
    launch(LAUNCH_A, '調査');
    operate('completed');
    const links = linksOf('idle', 'idle');
    const mine = await sourceOf(links);
    const other = await sourceOf(links, 'codex');
    const ref = { provider: 'antigravity', key: 'k', id: CHILD_A };
    expect(childActivity([mine, other], ref)).toEqual(childActivity([mine], ref));
  });

  it('子の操作が親の発言の途中に届いても、親の本文は1つのまま', () => {
    say('前半');
    operate('pending', 'tool_call');
    say('後半');
    const said = log.source().items.filter((item) => item.kind === 'agentMessage');
    expect(said.map((item) => item.text)).toEqual(['前半後半']);
  });

  it('親の操作は、今まで通り親の本文を区切る', () => {
    say('前半');
    log.update({ sessionUpdate: 'tool_call', toolCallId: id(30), kind: 'read' }, false);
    say('後半');
    const said = log.source().items.filter((item) => item.kind === 'agentMessage');
    expect(said.map((item) => item.text)).toEqual(['前半', '後半']);
  });

  it('対応の分からない起動は、状態を推測せず不明にする', async () => {
    launch(LAUNCH_A, '調査');
    expect(await statusesOf()).toEqual([[`agy-tool:${LAUNCH_A}`, 'unknown']]);
  });

  it('対応の分からない起動と子の操作は、推測で結ばず別々に出す', async () => {
    launch(LAUNCH_A, '調査');
    operate('completed');
    const ids = (await statusesOf()).map(([child]) => child);
    expect(ids.sort()).toEqual([CHILD_A, `agy-tool:${LAUNCH_A}`].sort());
  });

  it('起動そのものが失敗したら停止と出す', async () => {
    log.update(
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: LAUNCH_A,
        name: 'invoke_subagent',
        status: 'failed',
      },
      false,
    );
    expect(await statusesOf()).toEqual([[`agy-tool:${LAUNCH_A}`, 'stopped']]);
  });

  it('様子を決められない子は、応答中でも不明と出す', async () => {
    launch(LAUNCH_A, '調査');
    expect(await statusesOf(linksOf('unknown', 'idle'))).toEqual([[CHILD_A, 'unknown']]);
  });

  it('応答が終わった後と履歴の再生では、終わった記録の無い子を進行中にしない', async () => {
    launch(LAUNCH_A, '調査');
    launch(LAUNCH_B, '確認', true);
    const links = linksOf('active', 'active');
    expect(await statusesOf(links)).toEqual([
      [CHILD_A, 'running'],
      [CHILD_B, 'unknown'],
    ]);
    const before = log.revision;
    log.settle();
    expect(log.revision).toBeGreaterThan(before);
    expect(await statusesOf(links)).toEqual([
      [CHILD_A, 'unknown'],
      [CHILD_B, 'unknown'],
    ]);
  });

  it('止めた子は停止と出す', async () => {
    launch(LAUNCH_A, '調査');
    expect(await statusesOf(linksOf('killed', 'idle'))).toEqual([[CHILD_A, 'stopped']]);
  });

  it('最終回答の開始位置は、子の操作では動かさず、親の操作では動かす', () => {
    const update = { sessionUpdate: 'tool_call' };
    expect(shouldResetReportStart({ ...update, toolCallId: OPERATION })).toBe(false);
    expect(shouldResetReportStart({ ...update, toolCallId: LAUNCH_A })).toBe(true);
  });
});

describe('子の記録の読み取り', () => {
  let home: string;
  let brain: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'agy-child-'));
    brain = join(home, '.gemini', 'antigravity-cli', 'brain');
  });
  afterEach(() => rm(home, { recursive: true, force: true }));

  const put = async (file: string, value: unknown): Promise<void> => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const folder = (conversation: string, name: string): string =>
    join(brain, conversation, '.system_generated', name);
  const at = (second: number): string => new Date(second * 1_000).toISOString();
  const addChild = async (child: string, launchId: string, state = 'ALIVE'): Promise<void> => {
    await put(join(folder(PARENT, 'subagents'), `${child}.json`), {
      conversationId: child,
      state: `SUBAGENT_STATE_${state}`,
    });
    await put(join(folder(child, 'messages'), `${id(40)}.json`), {
      sender: PARENT,
      timestamp: at(10),
      sourceMetadata: { tool: { toolCall: { id: launchId } } },
    });
  };
  const addMessages = (conversation: string, count: number, content = ''): Promise<void[]> =>
    Promise.all(
      Array.from({ length: count }, (_, n) =>
        put(join(folder(conversation, 'messages'), `${id(1_000 + n)}.json`), {
          sender: PARENT,
          timestamp: at(30),
          content,
        }),
      ),
    );
  const notifyIdle = (child: string, second: number): Promise<void> =>
    put(join(folder(PARENT, 'messages'), `${id(50)}.json`), {
      sender: 'system',
      timestamp: at(second),
      content: `Subagent ${child} has gone idle`,
      sourceMetadata: { conversationId: child },
    });
  const read = async () => [
    ...(await new AntigravityChildRecords(nodeFileSystem, home).read(PARENT)),
  ];

  it('起動の呼出しごとに、子と状態を返す', async () => {
    await addChild(CHILD_A, LAUNCH_A);
    await addChild(CHILD_B, LAUNCH_B, 'KILLED');
    expect(await read()).toEqual([
      [LAUNCH_A, { childId: CHILD_A, state: 'active' }],
      [LAUNCH_B, { childId: CHILD_B, state: 'killed' }],
    ]);
    await notifyIdle(CHILD_A, 20);
    expect(await read()).toContainEqual([LAUNCH_A, { childId: CHILD_A, state: 'idle' }]);
  });

  it('手を空けたという連絡は、名指しされた子だけに当てる', async () => {
    await addChild(CHILD_A, LAUNCH_A);
    await addChild(CHILD_B, LAUNCH_B);
    await notifyIdle(CHILD_A, 20);
    expect(await read()).toEqual([
      [LAUNCH_A, { childId: CHILD_A, state: 'idle' }],
      [LAUNCH_B, { childId: CHILD_B, state: 'active' }],
    ]);
  });

  it('起動は、名前の順ではなく最も古い連絡から決める', async () => {
    await addChild(CHILD_A, LAUNCH_A);
    await put(join(folder(CHILD_A, 'messages'), `${id(39)}.json`), {
      sender: PARENT,
      timestamp: at(30),
      sourceMetadata: { tool: { toolCall: { id: id(14) } } },
    });
    expect(await read()).toEqual([[LAUNCH_A, { childId: CHILD_A, state: 'active' }]]);
  });

  it('同じ読み手で読み直しても、後から届いた連絡を反映する', async () => {
    const records = new AntigravityChildRecords(nodeFileSystem, home);
    await addChild(CHILD_A, LAUNCH_A);
    expect((await records.read(PARENT)).get(LAUNCH_A)?.state).toBe('active');
    await notifyIdle(CHILD_A, 20);
    expect((await records.read(PARENT)).get(LAUNCH_A)?.state).toBe('idle');
    expect((await records.read(PARENT)).get(LAUNCH_A)?.state).toBe('idle');
  });

  it('親への連絡が500件を超えたら、子は結び付けたまま、状態を不明にして知らせる', async () => {
    const warn = vi.fn();
    const records = new AntigravityChildRecords(nodeFileSystem, home, warn);
    await addChild(CHILD_A, LAUNCH_A);
    await addChild(CHILD_B, LAUNCH_B, 'KILLED');
    await notifyIdle(CHILD_A, 20);
    await addMessages(PARENT, 500);
    const expected = [
      [LAUNCH_A, { childId: CHILD_A, state: 'unknown' }],
      [LAUNCH_B, { childId: CHILD_B, state: 'killed' }],
    ];
    expect([...(await records.read(PARENT))]).toEqual(expected);
    expect([...(await records.read(PARENT))]).toEqual(expected);
    expect(warn.mock.calls).toEqual([[expect.stringContaining('500件を超える')]]);
  });

  it('親への連絡か子の一覧の記録が壊れている子は、不明にする', async () => {
    const warn = vi.fn();
    const records = new AntigravityChildRecords(nodeFileSystem, home, warn);
    await addChild(CHILD_A, LAUNCH_A);
    await notifyIdle(CHILD_A, 20);
    const unknown = [[LAUNCH_A, { childId: CHILD_A, state: 'unknown' }]];
    const broken = join(folder(PARENT, 'messages'), `${id(51)}.json`);
    await put(broken, '{"sender":');
    expect([...(await records.read(PARENT))]).toEqual(unknown);
    await records.read(PARENT);
    expect(warn).toHaveBeenCalledTimes(1);
    // 別のファイルが壊れたら、それも知らせる
    await rename(broken, join(folder(PARENT, 'messages'), `${id(52)}.json`));
    await records.read(PARENT);
    expect(warn).toHaveBeenCalledTimes(2);

    await rm(join(folder(PARENT, 'messages'), `${id(52)}.json`));
    expect((await records.read(PARENT)).get(LAUNCH_A)?.state).toBe('idle');
    await put(join(folder(PARENT, 'subagents'), `${CHILD_A}.json`), '{"state":');
    expect([...(await records.read(PARENT))]).toEqual(unknown);
  });

  it('大きすぎて読めない連絡が後から届いた子は、手を空けたとみなさず不明にする', async () => {
    await addChild(CHILD_A, LAUNCH_A);
    await notifyIdle(CHILD_A, 20);
    await addMessages(CHILD_A, 1, 'x'.repeat(1024 * 1024));
    expect(await read()).toEqual([[LAUNCH_A, { childId: CHILD_A, state: 'unknown' }]]);
  });

  it('1回で読み切れない量の連絡は、途中までで判断せず、次の読み取りで続きを読む', async () => {
    const warn = vi.fn();
    const records = new AntigravityChildRecords(nodeFileSystem, home, warn);
    await addChild(CHILD_A, LAUNCH_A);
    await addMessages(CHILD_A, 18, 'x'.repeat(1_040_000));
    expect((await records.read(PARENT)).size).toBe(0);
    expect((await records.read(PARENT)).size).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('子は100件までを結び付け、後から増えた結び付かない子も知らせる', async () => {
    const warn = vi.fn();
    const records = new AntigravityChildRecords(nodeFileSystem, home, warn);
    const add = (n: number) => addChild(id(2_000 + n), id(3_000 + n));
    for (let n = 0; n < 101; n += 1) await add(n);
    expect((await records.read(PARENT)).size).toBe(100);
    await records.read(PARENT);
    expect(warn).toHaveBeenCalledTimes(1);
    await add(101);
    expect((await records.read(PARENT)).size).toBe(100);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('連絡が500件を超える子は、一部だけで判断せず結び付けない', async () => {
    const warn = vi.fn();
    const records = new AntigravityChildRecords(nodeFileSystem, home, warn);
    await addChild(CHILD_A, LAUNCH_A);
    await addMessages(CHILD_A, 499);
    expect((await records.read(PARENT)).size).toBe(1);
    expect(warn).not.toHaveBeenCalled();
    await addMessages(CHILD_A, 500);
    expect((await records.read(PARENT)).size).toBe(0);
    await records.read(PARENT);
    // 件数の超過と、結び付かない子とを、1回ずつ知らせる
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('連絡のファイルがほかの場所へのリンクなら読まない', async () => {
    await addChild(CHILD_A, LAUNCH_A);
    const file = join(folder(CHILD_A, 'messages'), `${id(40)}.json`);
    const moved = join(home, 'moved.json');
    await rename(file, moved);
    await symlink(moved, file);
    expect(await read()).toEqual([]);
  });

  it('手を空けた後に新しい連絡が届いた子は、終わったとみなさない', async () => {
    await addChild(CHILD_A, LAUNCH_A);
    await notifyIdle(CHILD_A, 20);
    await put(join(folder(CHILD_A, 'messages'), `${id(41)}.json`), {
      sender: PARENT,
      timestamp: at(30),
      sourceMetadata: { tool: { toolCall: { id: id(14) } } },
    });
    expect(await read()).toEqual([[LAUNCH_A, { childId: CHILD_A, state: 'active' }]]);
  });

  it('記録が無い・壊れている・別の親の連絡しか無い子は、結び付けない', async () => {
    expect(await read()).toEqual([]);
    await addChild(CHILD_A, LAUNCH_A);
    await put(join(folder(CHILD_A, 'messages'), `${id(40)}.json`), '{"sender":');
    await addChild(CHILD_B, LAUNCH_B);
    await put(join(folder(CHILD_B, 'messages'), `${id(40)}.json`), {
      sender: id(9),
      timestamp: at(10),
      sourceMetadata: { tool: { toolCall: { id: LAUNCH_B } } },
    });
    expect(await read()).toEqual([]);
  });

  it('大きすぎる記録と、ほかの場所を指すリンクは読まない', async () => {
    await addChild(CHILD_A, LAUNCH_A);
    await put(join(folder(CHILD_A, 'messages'), `${id(40)}.json`), {
      sender: PARENT,
      timestamp: at(10),
      content: 'x'.repeat(1024 * 1024),
      sourceMetadata: { tool: { toolCall: { id: LAUNCH_A } } },
    });
    await addChild(CHILD_B, LAUNCH_B);
    const moved = join(home, 'moved');
    await rename(folder(CHILD_B, 'messages'), moved);
    await symlink(moved, folder(CHILD_B, 'messages'));
    expect(await read()).toEqual([]);
  });

  it('会話IDの形でない値からは、場所を組み立てない', async () => {
    const records = new AntigravityChildRecords(nodeFileSystem, home);
    expect((await records.read('../..')).size).toBe(0);
  });
});
