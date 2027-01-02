/** 使ったトークンの量の記録と集計。CLIごとの数え方は、それぞれのCLIのテストにもある。 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { codexProvider } from '../../src/core/adapters/codex';
import { countClaude } from '../../src/core/adapters/claudeUsage';
import type { AgentProvider } from '../../src/core/agent';
import { Conversation } from '../../src/core/conversation';
import { OldRecords } from '../../src/core/lineage/old';
import { ConversationStore } from '../../src/core/store';
import {
  dayBefore,
  sweepUsage,
  UsageLog,
  usageLines,
  type UsageEntry,
} from '../../src/core/usageLog';
import { readUsage, summarize } from '../../src/core/usageReport';
import { startApp } from '../../src/host/app';
import { ConversationHub } from '../../src/host/hub';
import type { CliId, ToClis } from '../../src/shared/model';
import type { Spent, Totals } from '../../src/shared/spent';
import * as mock from '../mocks/vscode';
import { FakeProvider, temporaryDir } from './helpers';

const tokens = (input: number, cacheRead = 0, cacheWrite = 0, output = 0) => ({
  ...{ input, cacheRead, cacheWrite, output },
});

describe('Claude Codeの累計から、増えた分を出す', () => {
  type Row = [input: number, read: number, write: number, output: number, cost?: number];
  const result = (models: Record<string, Row>, [input, read, write, output]: Row) => ({
    modelUsage: Object.fromEntries(
      Object.entries(models).map(([model, [i, r, w, o, costUSD]]) => [
        model,
        {
          ...{ inputTokens: i, cacheReadInputTokens: r, cacheCreationInputTokens: w },
          ...{ outputTokens: o, ...(costUSD === undefined ? {} : { costUSD }) },
        },
      ]),
    ),
    usage: {
      ...{ input_tokens: input, cache_read_input_tokens: read },
      ...{ cache_creation_input_tokens: write, output_tokens: output },
    },
  });
  const count = (given: object, before?: Totals, isResumed = before !== undefined) =>
    countClaude(given as Record<string, unknown>, { before, isResumed });

  // 数は、2.1.358の実際の応答から取った
  const first = result({ haiku: [2, 0, 36750, 81, 0.5] }, [2, 0, 36750, 81]);
  const second = result({ haiku: [418, 73581, 37012, 88, 0.75] }, [2, 36831, 181, 3]);
  const third = result({ haiku: [420, 110593, 37325, 91, 1] }, [2, 37012, 313, 3]);

  it('新しい会話は累計をそのまま、続きは差を数える。再開した後も、保存した累計から続ける', () => {
    const one = count(first);
    expect(one?.spent).toEqual([{ model: 'haiku', ...tokens(2, 0, 36750, 81), costUsd: 0.5 }]);
    const two = count(second, one?.totals);
    expect(two?.spent).toEqual([{ model: 'haiku', ...tokens(416, 73581, 262, 7), costUsd: 0.25 }]);
    const three = count(third, two?.totals, true);
    expect(three?.spent).toEqual([{ model: 'haiku', ...tokens(2, 37012, 313, 3), costUsd: 0.25 }]);
  });

  it('累計のどれかが前より減ったときだけ、0から数え直されたとみなす', () => {
    const before = { haiku: { ...tokens(100, 100, 100, 100), costUsd: 9 } };
    // 出力だけが減った。ほかの欄は、前より大きい
    const given = result({ haiku: [500, 500, 500, 99, 0.5] }, [5, 5, 5, 6]);
    expect(count(given, before)?.spent).toEqual([
      { model: 'haiku', ...tokens(500, 500, 500, 99), costUsd: 0.5 },
    ]);
    // 応答の本体の分より差が小さくても、減っていなければ続き。累計の全体を、もう1度足さない
    const short = result({ haiku: [500, 500, 500, 100, 9.5] }, [5, 5, 5, 6]);
    expect(count(short, before)?.spent).toEqual([
      { model: 'haiku', ...tokens(400, 400, 400, 0), costUsd: 0.5 },
    ]);
  });

  // 数は、2.1.358で中断し、通信を切り、ログインを外した実際の応答から取った。どれも`usage`は0で届く
  it('中断した応答も、累計の差を数える。差が無ければ、使った分は無い', () => {
    const before = { haiku: { ...tokens(2, 0, 36750, 46), costUsd: 1 } };
    const none: Row = [0, 0, 0, 0];
    const halted = result({ haiku: [4, 36750, 36992, 242, 1.5] }, none);
    expect(count(halted, before)?.spent).toEqual([
      { model: 'haiku', ...tokens(2, 36750, 242, 196), costUsd: 0.5 },
    ]);
    const offline = result({ haiku: [2, 0, 36750, 46, 1] }, none);
    expect(count(offline, before)).toEqual({ totals: before, spent: [] });
    expect(count(result({}, none), before)).toEqual({ spent: [] });
  });

  it('前の累計に金額が無ければ、増えた金額を付けない', () => {
    const given = result({ haiku: [3, 0, 0, 3, 7] }, [1, 0, 0, 1]);
    expect(count(given, { haiku: tokens(2, 0, 0, 2) })?.spent).toEqual([
      { model: 'haiku', ...tokens(1, 0, 0, 1) },
    ]);
  });

  it('モデルが増えても、合わせて見て続きとみなし、モデルごとに差を出す', () => {
    const before = { haiku: { ...tokens(10, 0, 0, 10), costUsd: 1 } };
    const given = result({ haiku: [11, 0, 0, 12, 1.5], opus: [20, 0, 0, 30, 2] }, [20, 0, 0, 30]);
    expect(count(given, before)?.spent).toEqual([
      { model: 'haiku', ...tokens(1, 0, 0, 2), costUsd: 0.5 },
      { model: 'opus', ...tokens(20, 0, 0, 30), costUsd: 2 },
    ]);
  });

  it('数えたことの無い会話を再開したら、その応答の分だけにし、次からは差を数える', () => {
    const one = count(second, undefined, true);
    expect(one?.spent).toEqual([{ model: 'haiku', ...tokens(2, 36831, 181, 3) }]);
    expect(count(third, one?.totals)?.spent).toEqual([
      { model: 'haiku', ...tokens(2, 37012, 313, 3), costUsd: 0.25 },
    ]);
    const mixed = result({ a: [9, 0, 0, 9], b: [9, 0, 0, 9] }, [1, 0, 0, 1]);
    expect(count(mixed, undefined, true)?.spent).toEqual([{ model: '', ...tokens(1, 0, 0, 1) }]);
  });

  it('累計が付いていなければ、分からないとし、前の累計を変えない', () => {
    expect(count({}, { haiku: tokens(1) })).toBeUndefined();
  });
});

const NOON = new Date(2027, 0, 2, 12);
const entry = (change: Partial<UsageEntry> = {}): UsageEntry => ({
  ...{ at: NOON, cli: 'claude', conversation: 'c1' },
  models: [{ model: 'm', ...tokens(1, 2, 3, 4), costUsd: 0.5 }],
  ...change,
});
const linesIn = (folder: string, day: string): unknown[] =>
  readFileSync(join(folder, `${day}.jsonl`), 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as unknown);

describe('使用量の記録のファイル', () => {
  it('1モデルを1行にし、目的と金額は、あるときだけ付ける。全部0の行は書かない', () => {
    const head = { v: 1, at: NOON.toISOString(), cli: 'claude', conversation: 'c1' };
    expect(
      usageLines(
        entry({
          purpose: 'title',
          models: [
            { model: 'a', ...tokens(1, 2, 3, 4), costUsd: 0.5 },
            { model: 'zero', ...tokens(0), costUsd: 0 },
            { model: 'b', ...tokens(0, 0, 0, 5) },
          ],
        }),
      ),
    ).toEqual([
      { ...head, model: 'a', purpose: 'title', ...tokens(1, 2, 3, 4), costUsd: 0.5 },
      { ...head, model: 'b', purpose: 'title', ...tokens(0, 0, 0, 5) },
    ]);
    expect(usageLines(entry())[0]).not.toHaveProperty('purpose');
  });

  it('量が分からない1件は、0とは書かない', () => {
    const [line] = usageLines(
      entry({ purpose: 'image', models: [{ model: 'm', isUnknown: true }] }),
    );
    expect(line).toMatchObject({ purpose: 'image', model: 'm', unknown: true });
    expect(line).not.toHaveProperty('input');
  });

  it('このPCの日付のファイルへ、前の行を残して足す', async () => {
    const folder = join(temporaryDir(), 'usage');
    const warn = vi.fn();
    const log = new UsageLog(folder, warn);
    log.add(entry({ at: new Date(2027, 0, 1, 23, 59, 59, 999), conversation: '前の日' }));
    log.add(entry({ at: new Date(2027, 0, 2), conversation: 'a' }));
    log.add(entry({ conversation: 'b' }));
    await log.settled();
    expect(linesIn(folder, '2027-01-01')).toMatchObject([{ conversation: '前の日' }]);
    expect(linesIn(folder, '2027-01-02')).toMatchObject([
      { conversation: 'a' },
      { conversation: 'b' },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('書きかけで終わったファイルには、改行を足してから書く。空行は作らない', async () => {
    const folder = temporaryDir();
    const file = join(folder, `${dayBefore(NOON, 0)}.jsonl`);
    const log = new UsageLog(folder, vi.fn());
    const write = async (before: string): Promise<string[]> => {
      writeFileSync(file, before);
      log.add(entry());
      await log.settled();
      return readFileSync(file, 'utf8').split('\n');
    };
    expect(await write('{"v":1,"書きかけ')).toEqual([
      ...['{"v":1,"書きかけ', expect.stringContaining('"c1"') as string, ''],
    ]);
    expect(await write('{}\n')).toEqual(['{}', expect.stringContaining('"c1"') as string, '']);
    expect(await write('')).toEqual([expect.stringContaining('"c1"') as string, '']);
  });

  it('日付が変わった最初の書き込みで、古い記録を消す。同じ日には繰り返さない', async () => {
    const folder = temporaryDir();
    const log = new UsageLog(folder, vi.fn());
    const old = join(folder, '2020-01-01.jsonl');
    const addOn = (date: number): Promise<void> => {
      writeFileSync(old, '');
      log.add(entry({ at: new Date(2027, 0, date) }));
      return log.settled();
    };
    await addOn(2);
    await vi.waitFor(() => expect(existsSync(old)).toBe(false));
    await addOn(2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(existsSync(old)).toBe(true);
    await addOn(3);
    await vi.waitFor(() => expect(existsSync(old)).toBe(false));
  });

  it('今日を含む90日より古い記録だけを消し、ほかの名前のファイルには触れない', async () => {
    const folder = temporaryDir();
    const limit = dayBefore(NOON, 89);
    const old = dayBefore(NOON, 90);
    const others = ['memo.txt', `${old}.jsonl.bak`, `x${old}.jsonl`, '2020-1-1.jsonl'];
    for (const name of [`${limit}.jsonl`, `${old}.jsonl`, '2020-01-01.jsonl', ...others])
      writeFileSync(join(folder, name), '');
    await sweepUsage(folder, NOON);
    expect(readdirSync(folder).sort()).toEqual([`${limit}.jsonl`, ...others].sort());
    await expect(sweepUsage(join(folder, 'none'), NOON)).resolves.toBeUndefined();
  });
});

describe('使用量の集計', () => {
  const textOf = (...entries: UsageEntry[]): string =>
    entries
      .flatMap(usageLines)
      .map((line) => `${JSON.stringify(line)}\n`)
      .join('');
  const spent = (model: string, input: number, costUsd?: number): Spent => ({
    ...{ model, ...tokens(input, 1, 2, 3) },
    ...(costUsd === undefined ? {} : { costUsd }),
  });

  it('今日を含む1日・7日・30日に分ける', () => {
    const days = [0, 1, 6, 7, 29, 30].map((back) => ({
      day: dayBefore(NOON, back),
      text: textOf(entry({ models: [spent(`${back}日前`, 1)] })),
    }));
    const { tables } = summarize(days, NOON);
    const models = (period: keyof typeof tables) =>
      tables[period].claude?.rows.map(({ model }) => model);
    expect(models('today')).toEqual(['0日前']);
    expect(models('week')).toEqual(['0日前', '1日前', '6日前']);
    expect(models('month')).toEqual(['0日前', '1日前', '6日前', '7日前', '29日前']);
    expect(tables.month.codex).toBeUndefined();
  });

  it('CLIとモデルごとに足し、多い順に並べる。裏で頼んだ分は、目的で分けて合計も出す', () => {
    const text = textOf(
      entry({ models: [spent('a', 10, 0.5), spent('b', 100)] }),
      entry({ models: [spent('a', 20, 0.25)], purpose: 'title' }),
      entry({ models: [spent('a', 5)], purpose: 'ask' }),
      entry({ cli: 'codex', models: [spent('g', 7)], purpose: 'image' }),
      ...([undefined, undefined, 'title', 'ask', 'ask', 'image'] as const).map((purpose) =>
        entry({
          ...{ cli: 'codex', models: [{ model: 'g', isUnknown: true }] },
          ...(purpose === undefined ? {} : { purpose }),
        }),
      ),
    );
    const { today } = summarize([{ day: dayBefore(NOON, 0), text }], NOON).tables;
    expect(today.claude).toEqual({
      rows: [
        { model: 'b', ...tokens(100, 1, 2, 3) },
        { model: 'a', ...tokens(35, 3, 6, 9), costUsd: 0.75, isCostPartial: true },
      ],
      asked: { ...tokens(25, 2, 4, 6), costUsd: 0.25 },
    });
    expect(today.codex).toEqual({
      rows: [{ model: 'g', ...tokens(7, 1, 2, 3) }],
      drawn: tokens(7, 1, 2, 3),
      unknown: { answers: 2, asked: 3, drawn: 1 },
    });
  });

  it('壊れた行は飛ばして数を出し、残りを数える。空行は数えない', () => {
    const [line] = usageLines(entry({ models: [spent('a', 10)] }));
    const broken = [
      '{"v":1,"cli":',
      'null',
      ...[{ v: 2 }, { cli: 'other' }, { model: 1 }, { input: -1 }, { output: '3' }].map((change) =>
        JSON.stringify({ ...line, ...change }),
      ),
    ];
    const text = [...broken, JSON.stringify(line), ''].join('\n');
    const days = [0, 6, 29].map((back) => ({ day: dayBefore(NOON, back), text }));
    const { tables, broken: counts } = summarize(days, NOON);
    expect(tables.today.claude?.rows).toEqual([{ model: 'a', ...tokens(10, 1, 2, 3) }]);
    expect(counts).toEqual({ today: 7, week: 14, month: 21 });
  });

  it('記録が無ければ空にし、読めなければ理由を返す', async () => {
    const folder = temporaryDir();
    expect(await readUsage(join(folder, 'none'), NOON)).toEqual({
      tables: { today: {}, week: {}, month: {} },
      broken: { today: 0, week: 0, month: 0 },
    });
    writeFileSync(join(folder, `${dayBefore(NOON, 29)}.jsonl`), textOf(entry()));
    expect(await readUsage(folder, NOON)).toMatchObject({ tables: { week: {}, month: {} } });
    const read = await readUsage(folder, NOON);
    expect('tables' in read && read.tables.month.claude?.rows).toHaveLength(1);
    mkdirSync(join(folder, `${dayBefore(NOON, 3)}.jsonl`));
    expect(await readUsage(folder, NOON)).toEqual({
      problem: expect.stringContaining('EISDIR') as string,
    });
  });
});

describe('会話から使用量の記録へ渡す物', () => {
  let cli: FakeProvider & { ask?: unknown };
  let entries: UsageEntry[];
  const create = (): Conversation =>
    Conversation.create(
      { cli: 'claude', cwd: '/work' },
      {
        ...{ store: new ConversationStore(temporaryDir()), provider: cli, owner: 'a' },
        onChange: () => undefined,
        onPlan: () => undefined,
        spend: (each) => void entries.push(each),
      },
    );
  beforeEach(() => {
    cli = new FakeProvider();
    entries = [];
  });

  it('会話の番号と目的を付け、分からないモデルは、今使っている物にする', () => {
    const chat = create();
    chat.send('頼む', 'default');
    cli.emit({ type: 'spent', models: [{ model: '', ...tokens(1) }] });
    cli.emit({ type: 'profile', model: 'opus' });
    cli.emit({
      ...{ type: 'spent', purpose: 'title' },
      models: [
        { model: '', ...tokens(1) },
        { model: 'haiku', ...tokens(1) },
      ],
    });
    const named = entries.map(({ models }) => models.map(({ model }) => model));
    expect(named).toEqual([[''], ['opus', 'haiku']]);
    expect(entries[0]).toMatchObject({ cli: 'claude', conversation: chat.info.id });
    expect(entries.map(({ purpose }) => purpose)).toEqual([undefined, 'title']);
  });

  it('使った量だけでは、発言を受け取った証しにも、会話が動いた印にもしない', () => {
    const chat = create();
    vi.useFakeTimers({ now: NOON });
    onTestFinished(() => void vi.useRealTimers());
    chat.send('頼む', 'default');
    const before = chat.info.lastActiveAt;
    vi.advanceTimersByTime(1_000);
    cli.emit({ type: 'spent', models: [{ model: 'm', ...tokens(1) }] });
    expect(chat.info.lastActiveAt).toBe(before);
    expect(entries).toHaveLength(1);
  });

  it('累計を会話に保存し、CLIを起動し直すときに渡す', () => {
    const chat = create();
    chat.send('頼む', 'default');
    expect(cli.starts[0]).not.toHaveProperty('totals');
    const totals = { haiku: tokens(1, 2, 3, 4) };
    cli.starts[0]?.onTotals?.(totals);
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    chat.send('続けて', 'default');
    expect(cli.starts[1]?.totals).toEqual(totals);
  });
});

describe('量の知らせを1度も受けずに終わった作業', () => {
  let cli: FakeProvider;
  let entries: UsageEntry[];
  let chat: Conversation;
  let options: Parameters<typeof Conversation.create>[1];
  const UNKNOWN = { models: [{ isUnknown: true }] };
  beforeEach(() => {
    cli = new FakeProvider();
    entries = [];
    options = {
      ...{ store: new ConversationStore(temporaryDir()), provider: cli, owner: 'a' },
      onChange: () => undefined,
      onPlan: () => undefined,
      spend: (each) => void entries.push(each),
    };
    chat = Conversation.create({ cli: 'claude', cwd: '/work' }, options);
    onTestFinished(() => chat.dispose());
    chat.send('頼む', 'default');
  });
  const reply = () => cli.emit({ type: 'text', id: 't', text: '書いた。', part: 'full' });
  const end = (interrupted = false) => cli.emit({ type: 'end', interrupted });
  const spend = () => cli.emit({ type: 'spent', models: [{ model: 'm', ...tokens(1) }] });

  it.each<[string, () => void]>([
    ['終わり', () => end()],
    ['中断', () => end(true)],
    ['応答の途中の失敗', () => cli.emit({ type: 'failure', message: '切れた', fatal: false })],
    ['CLIの停止', () => cli.emit({ type: 'failure', message: '落ちた', fatal: true })],
    ['会話を閉じる', () => chat.dispose()],
  ])('%sのとき、分からない1件を残す', (_, finish) => {
    reply();
    finish();
    expect(entries).toMatchObject([UNKNOWN]);
    expect(entries[0]?.purpose).toBeUndefined();
    chat.dispose();
    expect(entries).toHaveLength(1);
  });

  it('1度でも届けば残さない。使った分が無いという知らせも同じ', () => {
    reply();
    spend();
    end();
    chat.send('次', 'default');
    cli.emit({ type: 'spent', models: [] });
    end();
    chat.dispose();
    expect(entries.flatMap(({ models }) => models)).toEqual([{ model: 'm', ...tokens(1) }]);
  });

  it('裏で頼んだ分が届いても、応答の分が届いたことにはしない', () => {
    reply();
    cli.emit({ type: 'spent', purpose: 'title', models: [{ model: 'm', ...tokens(1) }] });
    end(true);
    expect(entries).toMatchObject([{ purpose: 'title' }, UNKNOWN]);
  });

  it('前の作業で届いていても、次の作業は別に数える', () => {
    spend();
    end();
    chat.send('次', 'default');
    reply();
    end(true);
    expect(entries).toMatchObject([{ models: [{ model: 'm' }] }, UNKNOWN]);
  });

  it('ほかのウィンドウが引き取ったら、手放したウィンドウが1件を残す', () => {
    reply();
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    onTestFinished(() => kill.mockRestore());
    const taken: UsageEntry[] = [];
    const other = Conversation.load(chat.info.id, {
      ...{ ...options, owner: 'b', spend: (each: UsageEntry) => void taken.push(each) },
    });
    onTestFinished(() => other?.dispose());
    other?.poll();
    chat.poll();
    expect(chat.isRemote).toBe(true);
    expect(entries).toMatchObject([UNKNOWN]);
    expect(taken).toEqual([]);
  });

  it('発言を読む前に届いた量は、その作業の分にしない', () => {
    cli.hasUnread = true;
    spend();
    cli.hasUnread = false;
    end(true);
    expect(entries).toMatchObject([{ models: [{ model: 'm' }] }, UNKNOWN]);
  });

  it('渡す前に閉じた発言と、起動の失敗は数えない', () => {
    cli.hasUnread = true;
    chat.dispose();
    cli.failToStart = new Error('起動できない');
    const failed = Conversation.create({ cli: 'claude', cwd: '/work' }, options);
    failed.send('頼む', 'default');
    failed.dispose();
    expect(entries).toEqual([]);
  });

  it('AIに頼む前の失敗と、読まれなかった発言は数えない', () => {
    cli.emit({ type: 'failure', message: 'ログインしていない', fatal: false });
    chat.send('次', 'default');
    cli.emit({ type: 'unread' });
    end();
    expect(entries).toEqual([]);
  });
});

it('引き継ぎの判定のために聞いた分を、目的を付けて記録する', async () => {
  const cli = new FakeProvider();
  const entries: UsageEntry[] = [];
  const root = temporaryDir();
  const hub = new ConversationHub(new ConversationStore(root), new Map([['claude', cli]]), {
    ...{ onReveal: () => undefined, onUndelivered: () => undefined },
    openDocument: () => undefined,
    isAutoHandoff: () => true,
    old: new OldRecords(root),
    spend: (each) => void entries.push(each),
  });
  onTestFinished(() => hub.dispose());
  cli.ask = (query: Parameters<NonNullable<AgentProvider['ask']>>[0]) => {
    query.onSpent?.([{ model: 'm', ...tokens(3) }]);
    return Promise.resolve('');
  };
  const chat = hub.create('claude', '/work');
  chat.send('頼む', 'edit');
  cli.emit({ type: 'text', id: 't', text: '次は測る。', part: 'full' });
  cli.emit({ type: 'end', interrupted: false });
  cli.emit({ type: 'context', used: 90, compactAt: 100 });
  const asked = () => entries.find(({ purpose }) => purpose === 'ask');
  await vi.waitFor(() => expect(asked()).toBeDefined());
  expect(asked()).toMatchObject({
    ...{ purpose: 'ask', conversation: chat.info.id, models: [{ model: 'm', input: 3 }] },
  });
});

describe('画面からの使用量の記録', () => {
  function start(codex: AgentProvider = new FakeProvider('codex'), path = '/none/x') {
    vi.clearAllMocks();
    mock.panels.length = 0;
    const storage = temporaryDir();
    const subscriptions: { dispose(): unknown }[] = [];
    onTestFinished(() => subscriptions.forEach((each) => void each.dispose()));
    mock.workspace.workspaceFolders = [{ uri: mock.Uri.file(storage) }];
    const context = {
      extensionUri: vscode.Uri.file('/ext'),
      globalState: new mock.FakeMemento(),
      globalStorageUri: vscode.Uri.file(storage),
      subscriptions,
    } as unknown as vscode.ExtensionContext;
    const folder = join(storage, 'v2', 'usage');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, '2020-01-01.jsonl'), '');
    const cli = new FakeProvider();
    const clis = new Map<CliId, AgentProvider>([
      ['claude', cli],
      ['codex', codex],
    ]);
    const close = startApp(context, clis, undefined, () => path);
    const calls = vi.mocked(vscode.commands.registerCommand).mock.calls;
    const command = (name: string): void =>
      void calls.findLast(([each]) => each === `agentSessions.${name}`)?.[1]();
    return { folder, cli, command, close };
  }
  const ask = (command: (name: string) => void, cli: CliId = 'claude'): void => {
    command('newChat');
    const panel = mock.panels.at(-1);
    panel?.receive({ type: 'ready' });
    panel?.receive({ type: 'send', cli, mode: 'default', text: '頼む', choice: {} });
  };
  const usages = () =>
    (mock.panels.at(-1)?.posted as ToClis[]).filter((each) => each.type === 'usage');

  it('起動すると古い記録を消す。使った量を書き、開いたときと確かめ直したときに読む', async () => {
    const { folder, cli, command } = start();
    await vi.waitFor(() => expect(readdirSync(folder)).toEqual([]));
    ask(command);
    cli.emit({ type: 'spent', models: [{ model: 'm', ...tokens(1, 2, 3, 4) }] });
    command('openClis');
    mock.panels.at(-1)?.receive({ type: 'ready' });
    await vi.waitFor(() => expect(usages()).toHaveLength(1));
    const rowsOf = (input: number) => ({
      usage: {
        tables: {
          today: {
            claude: { rows: [{ model: 'm', ...tokens(input, 2 * input, 3 * input, 4 * input) }] },
          },
        },
      },
    });
    expect(usages()[0]).toMatchObject(rowsOf(1));
    cli.emit({ type: 'spent', models: [{ model: 'm', ...tokens(1, 2, 3, 4) }] });
    mock.panels.at(-1)?.receive({ type: 'refresh' });
    await vi.waitFor(() => expect(usages()).toHaveLength(2));
    expect(usages()[1]).toMatchObject(rowsOf(2));
  });

  it('応答の途中でウィンドウを閉じたら、分からない1件を、書き終えてから閉じる', async () => {
    const { folder, cli, command, close } = start();
    await vi.waitFor(() => expect(readdirSync(folder)).toEqual([]));
    ask(command);
    cli.emit({ type: 'text', id: 't', text: '書いた。', part: 'full' });
    await close();
    expect(linesIn(folder, dayBefore(new Date(), 0))).toMatchObject([{ unknown: true }]);
  });

  /** 応答を始めたまま終わらず、止めるよう頼まれても、少し後までいなくならないCodex。 */
  const stuckCodex = () => {
    const folder = temporaryDir();
    const [path, turn, gone] = [
      join(folder, 'codex.mjs'),
      join(folder, 'turn'),
      join(folder, 'gone'),
    ];
    const source = `#!${process.execPath}
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const say = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
process.on('SIGTERM', () => setTimeout(() => {
  writeFileSync(${JSON.stringify(gone)}, '');
  process.exit();
}, 300));
setInterval(() => {}, 1000);
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const thread = { thread: { id: 't' }, activePermissionProfile: { id: params?.permissions } };
  say({ id, result: method.startsWith('thread/') ? thread : {} });
  if (method !== 'turn/start') return;
  say({ method: 'turn/started', params: { threadId: 't', turn: { id: 't1' } } });
  writeFileSync(${JSON.stringify(turn)}, '');
});
`;
    writeFileSync(path, source, { mode: 0o755 });
    const begun = async (): Promise<void> => {
      await vi.waitFor(() => expect(existsSync(turn)).toBe(true), 4_000);
      // 始まった知らせが、こちらへ届くまで
      await new Promise((done) => setTimeout(done, 100));
    };
    return { path, gone, begun };
  };

  it('画像を作る途中で閉じたら、Codexを止め、分からない1件を書き終えてから閉じる', async () => {
    const codex = stuckCodex();
    const { folder, cli, command, close } = start(undefined, codex.path);
    await vi.waitFor(() => expect(readdirSync(folder)).toEqual([]));
    ask(command);
    const call = { name: 'generate_image', arguments: { prompt: '青い丸' } };
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: call };
    void cli.starts[0]?.tools?.handle(message);
    await codex.begun();
    cli.emit({ type: 'spent', models: [] });
    await close();
    expect(existsSync(codex.gone)).toBe(true);
    expect(linesIn(folder, dayBefore(new Date(), 0))).toMatchObject([
      { cli: 'codex', purpose: 'image', unknown: true },
    ]);
  });

  it('裏の質問の途中で閉じたら、質問のCLIを止め、分からない1件を書き終えてから閉じる', async () => {
    const codex = stuckCodex();
    const real = codexProvider({ folder: temporaryDir(), hook: '', command: () => codex.path });
    const cli = Object.assign(new FakeProvider('codex'), { ask: real.ask });
    const { folder, command, close } = start(cli);
    await vi.waitFor(() => expect(readdirSync(folder)).toEqual([]));
    ask(command, 'codex');
    cli.emit({ type: 'text', id: 't', text: '次は測る。', part: 'full' });
    cli.emit({ type: 'spent', models: [] });
    cli.emit({ type: 'end', interrupted: false });
    cli.emit({ type: 'context', used: 90, compactAt: 100 });
    await codex.begun();
    await close();
    expect(existsSync(codex.gone)).toBe(true);
    expect(linesIn(folder, dayBefore(new Date(), 0))).toMatchObject([
      { cli: 'codex', purpose: 'ask', unknown: true },
    ]);
  });

  it('書けなければ、理由を1回だけ知らせる', async () => {
    const { folder, cli, command } = start();
    await vi.waitFor(() => expect(readdirSync(folder)).toEqual([]));
    mkdirSync(join(folder, `${dayBefore(new Date(), 0)}.jsonl`));
    ask(command);
    for (const model of ['a', 'b']) cli.emit({ type: 'spent', models: [{ model, ...tokens(1) }] });
    const show = vi.mocked(vscode.window.showWarningMessage);
    await vi.waitFor(() => expect(show).toHaveBeenCalled());
    await new Promise((done) => setTimeout(done, 20));
    expect(show).toHaveBeenCalledTimes(1);
    expect(show.mock.calls[0]?.[0]).toMatch(/使用量の記録を書けない.*EISDIR/);
  });
});
