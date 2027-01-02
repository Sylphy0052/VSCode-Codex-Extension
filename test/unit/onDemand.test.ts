import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Ledger } from '../../src/core/onDemand/ledger';
import { OnDemandLink, RELAUNCHED } from '../../src/core/onDemand/link';
import { Listings } from '../../src/core/onDemand/listings';
import { keyOf, readServers, type OnDemandServer } from '../../src/core/onDemand/servers';
import { ToolServer } from '../../src/core/peers/server';
import { waitGone, type Family } from '../../src/core/processGroup';
import { FakeMcp, type FakeMode } from '../fakeMcp';
import { FAKE_KEY, temporaryDir } from './helpers';

type Raw = Record<string, unknown>;
interface Place {
  link: OnDemandLink;
  leaving: Family[];
  notices: string[];
  launched: string[];
  endpoint(): Promise<{ url: string; token: string }>;
}

// 本物のプロセスを動かす
vi.setConfig({ testTimeout: 20_000 });

/** 偽の本体が持つ道具の数。 */
const TOOLS = 9;

let folder: string;
let cwd: string;
let fake: FakeMcp;
let listings: Listings;
let server: ToolServer;
beforeEach(() => {
  folder = temporaryDir();
  cwd = temporaryDir();
  fake = new FakeMcp(temporaryDir());
  listings = new Listings(new Ledger(join(folder, 'mcp')));
  server = new ToolServer();
  onTestFinished(() => {
    server.dispose();
    for (const pid of fake.alive) process.kill(pid, 'SIGKILL');
  });
});

const serverOf = (mode: FakeMode = {}, more: Partial<OnDemandServer> = {}): OnDemandServer => ({
  ...{ name: 'fake', env: {} },
  ...fake.entry(mode),
  ...more,
});
/** 会話の1つ。launchedを渡すと、CLIを動かし直した同じ会話になる。 */
function placeWith(
  servers: OnDemandServer[],
  launched: string[] = [],
  onLaunch = (name: string): void => void launched.push(name),
): Place {
  const door = server.open(() => Promise.resolve({ own: true }));
  const place = { leaving: [] as Family[], notices: [] as string[], launched };
  const link = new OnDemandLink(servers, listings, {
    ...{ cwd, door },
    onLeave: (family) => void place.leaving.push(family),
    notice: (text) => void place.notices.push(text),
    tellOnce: (text) => void place.notices.push(text),
    launched: () => launched,
    onLaunch,
  });
  onTestFinished(() => link.close());
  return { ...place, link, endpoint: () => door.endpoint() };
}
let count = 0;
const ask = async (
  { link }: Place,
  method: string,
  params: Raw = {},
  signal?: AbortSignal,
): Promise<Raw> => {
  const id = (count += 1);
  return (await link.handle('fake', { jsonrpc: '2.0', id, method, params }, signal)) ?? {};
};
const use = (place: Place, name: string, signal?: AbortSignal): Promise<Raw> =>
  ask(place, 'tools/call', { name, arguments: {} }, signal);
const resultOf = (answer: Raw): { content: Raw[]; isError?: boolean } =>
  answer['result'] as { content: Raw[]; isError?: boolean };
const textsOf = (answer: Raw): unknown[] => resultOf(answer).content.map((part) => part['text']);
const until = async (isDone: () => boolean): Promise<void> => {
  for (const limit = Date.now() + 8_000; !isDone();) {
    if (Date.now() > limit) throw new Error('待っても起きない');
    await new Promise((done) => setTimeout(done, 20));
  }
};
const received = (method: string): Raw[] =>
  fake.messages.filter((message) => message['method'] === method);

describe('設定', () => {
  it('CLIと同じ形で書いた物を読み、書いていない欄を補う', () => {
    const value = {
      codegraph: { command: ' codegraph ', args: ['serve', '--mcp'] },
      'my_Server-1': { type: 'stdio', command: 'x', env: { A: 'b' } },
    };
    expect(readServers(value)).toEqual({
      servers: [
        { name: 'codegraph', command: 'codegraph', args: ['serve', '--mcp'], env: {} },
        { name: 'my_Server-1', command: 'x', args: [], env: { A: 'b' } },
      ],
      problems: [],
    });
    expect(readServers(undefined)).toEqual({ servers: [], problems: [] });
  });

  it.each([
    ['名前に使えない文字', { 'a b': { command: 'x' } }, '英数字'],
    ['長すぎる名前', { ['a'.repeat(65)]: { command: 'x' } }, '64字'],
    ['URLでつなぐ物', { a: { url: 'http://127.0.0.1/' } }, 'URL'],
    ['種類がURLの物', { a: { type: 'http', command: 'x' } }, 'URL'],
    ['知らない欄', { a: { command: 'x', cwd: '/' } }, 'cwd'],
    ['コマンドが無い物', { a: { args: [] } }, 'command'],
    ['空のコマンド', { a: { command: ' ' } }, 'command'],
    ['文字でない引数', { a: { command: 'x', args: [1] } }, 'args'],
    ['並びでない引数', { a: { command: 'x', args: 'y' } }, 'args'],
    ['途中で切れる文字', { a: { command: 'x', args: ['a\0b'] } }, 'args'],
    ['組でない物', { a: 'x' }, 'command'],
  ])('%sは使わず、理由を返す', (_, value, reason) => {
    const { servers, problems } = readServers({ ...value, fine: { command: 'y' } });
    expect(servers.map(({ name }) => name)).toEqual(['fine']);
    expect(problems).toEqual([expect.stringContaining(reason)]);
  });

  it('環境変数の形が違っても、値は見せない', () => {
    for (const value of [12345678, 'hidden\0value']) {
      const { problems } = readServers({ a: { command: 'x', env: { TOKEN: value } } });
      expect(problems).toEqual([expect.stringContaining('TOKEN')]);
      expect(problems.join()).not.toMatch(/12345678|hidden/);
    }
    expect(readServers([]).problems).toHaveLength(1);
  });

  it('会話間のツールの道具と、見分けの付かない名前を断る', () => {
    for (const name of [
      'task-messaging',
      'task_messaging',
      'task-messaging_',
      'task-messaging__x',
    ]) {
      expect(readServers({ [name]: { command: 'x' } }).servers).toEqual([]);
    }
    expect(readServers({ 'task-messaging2': { command: 'x' } }).servers).toHaveLength(1);
  });
});

describe('一覧の控え', () => {
  it('起動の仕方か作業場所を変えると別の物になり、環境変数の順では変わらない', () => {
    const base = { command: 'x', args: ['a'], env: { A: '1', B: '2' } };
    const key = keyOf(base, '/one');
    expect(keyOf({ ...base, env: { B: '2', A: '1' } }, '/one')).toBe(key);
    const others = [
      keyOf(base, '/two'),
      ...[
        { ...base, command: 'y' },
        { ...base, args: ['a', ''] },
        { ...base, env: { A: '1', B: '3' } },
      ].map((each) => keyOf(each, '/one')),
    ];
    expect(new Set([key, ...others]).size).toBe(5);
  });

  it('別の作業場所で取った一覧は使わず、その場所で起動して取る', async () => {
    await ask(placeWith([serverOf()]), 'tools/list');
    const first = cwd;
    cwd = temporaryDir();
    await ask(placeWith([serverOf()]), 'tools/list');
    expect(fake.starts.map((start) => start['cwd'])).toEqual([first, cwd]);
  });

  it('道具が0個の一覧は残さず、残っていても使わずに取り直す', async () => {
    const empty = serverOf({ isEmpty: true });
    const answer = await ask(placeWith([empty]), 'tools/list');
    expect(answer['result']).toEqual({ tools: [] });
    expect(listings.known(empty, cwd)).toBeUndefined();
    expect(existsSync(join(folder, 'mcp'))).toBe(false);

    const server = serverOf();
    mkdirSync(join(folder, 'mcp'));
    writeFileSync(join(folder, 'mcp', `${keyOf(server, cwd)}.json`), '{"tools":[]}');
    const { tools } = (await ask(placeWith([server]), 'tools/list'))['result'] as { tools: Raw[] };
    expect(tools).toHaveLength(TOOLS);
    // 道具が無くなったら、前の控えも消す
    const ledger = new Ledger(join(folder, 'mcp'));
    expect(ledger.read(server, cwd)).toBeDefined();
    ledger.write(server, cwd, { tools: [] });
    expect(ledger.read(server, cwd)).toBeUndefined();
  });

  it('控えを書くときに、30日使っていない控えだけを消す', () => {
    const inside = join(folder, 'mcp');
    const tools = [{ name: 'a' }];
    const [old, used, fresh] = ['old', 'used', 'fresh'].map((command) => serverOf({}, { command }));
    if (old === undefined || used === undefined || fresh === undefined) throw new Error('無い');
    const pathOf = (server: OnDemandServer): string => join(inside, `${keyOf(server, cwd)}.json`);
    for (const each of [old, used]) listings.keep(each, cwd, { tools });
    writeFileSync(join(inside, 'note.json'), '{}');
    const daysAgo = (path: string, days: number): void => {
      const at = new Date(Date.now() - days * 24 * 60 * 60_000);
      utimesSync(path, at, at);
    };
    for (const path of [pathOf(old), pathOf(used), join(inside, 'note.json')]) daysAgo(path, 31);
    // 読むと、使ったことになる
    expect(listings.known(used, cwd)).toEqual({ tools });
    listings.keep(fresh, cwd, { tools });
    expect([old, used, fresh].map((each) => existsSync(pathOf(each)))).toEqual([false, true, true]);
    expect(existsSync(join(inside, 'note.json'))).toBe(true);
    daysAgo(pathOf(used), 29);
    listings.keep(fresh, cwd, { tools });
    expect(existsSync(pathOf(used))).toBe(true);
  });

  it('控えを書けなくても、取れた一覧を答え、道具も使える', async () => {
    // フォルダーの場所に、ファイルがある
    writeFileSync(join(folder, 'mcp'), '');
    const place = placeWith([serverOf()]);
    const { tools } = (await ask(place, 'tools/list'))['result'] as { tools: Raw[] };
    expect(tools).toHaveLength(TOOLS);
    expect(textsOf(await use(place, 'count_calls'))).toEqual(['calls: 1']);
    expect(place.notices).toEqual([]);
  });

  it('無ければ1回起動して取り、すぐ止める。次からは起動せずに、そのままの定義を答える', async () => {
    const place = placeWith([serverOf({ isPaged: true })]);
    const greeting = { protocolVersion: '2025-06-18' };
    expect(resultOf(await ask(place, 'initialize', greeting))).not.toHaveProperty('instructions');
    expect(fake.starts).toEqual([]);
    const { tools } = (await ask(place, 'tools/list'))['result'] as { tools: Raw[] };
    // 最後のページまでたどる
    expect(tools.map(({ name }) => name)).toEqual(
      expect.arrayContaining(['count_calls', 'mark_file']),
    );
    expect(tools).toHaveLength(TOOLS);
    expect(tools[0]).toMatchObject({ 'x-unknown': { kept: true }, annotations: {} });
    await until(() => fake.alive.length === 0);
    expect(place.leaving).toHaveLength(1);

    const next = placeWith([serverOf({ isPaged: true })]);
    expect((await ask(next, 'initialize'))['result']).toMatchObject({
      instructions: 'How to use fake.',
    });
    expect((await ask(next, 'tools/list'))['result']).toEqual({ tools });
    expect(fake.starts).toHaveLength(1);
  });

  it('環境変数の値を、控えのファイルにも名前にも残さない', async () => {
    const server = serverOf({}, { env: { FAKE_WORD: 'hidden-word' } });
    await ask(placeWith([server]), 'tools/list');
    expect(fake.starts[0]).toMatchObject({ word: 'hidden-word' });
    const files = readdirSync(join(folder, 'mcp'));
    expect(files).toEqual([`${keyOf(server, cwd)}.json`]);
    expect(readFileSync(join(folder, 'mcp', files[0] ?? ''), 'utf8')).not.toContain('hidden-word');
  });

  it.each(['{', '[]', '{"tools":[{"x":1}]}'])('壊れていれば（%s）、取り直す', async (text) => {
    const server = serverOf();
    mkdirSync(join(folder, 'mcp'));
    writeFileSync(join(folder, 'mcp', `${keyOf(server, cwd)}.json`), text);
    const { tools } = (await ask(placeWith([server]), 'tools/list'))['result'] as { tools: Raw[] };
    expect(tools).toHaveLength(TOOLS);
    expect(listings.known(server, cwd)?.tools).toEqual(tools);
  });

  it('同時に頼まれても、起動は1回にまとめる', async () => {
    const places = [0, 1, 2].map(() => placeWith([serverOf({ delayMs: 100 })]));
    const all = await Promise.all(places.map((place) => ask(place, 'tools/list')));
    for (const { result } of all) expect((result as { tools: Raw[] }).tools).toHaveLength(TOOLS);
    expect(fake.starts).toHaveLength(1);
  });

  it('待つ会話の1つが止まっても続け、全部が止まれば、途中でも本体を止める', async () => {
    const [one, two] = [serverOf(), serverOf()].map((each) =>
      placeWith([{ ...each, ...fake.entry({ isMute: true }) }]),
    );
    if (one === undefined || two === undefined) throw new Error('会話が無い');
    const asked = [one, two].map((place) => ask(place, 'tools/list'));
    await until(() => received('initialize').length === 1);
    one.link.close();
    expect(await asked[0]).toHaveProperty('error');
    expect(fake.alive).toHaveLength(1);
    two.link.close();
    expect(await asked[1]).toHaveProperty('error');
    // 後に止まった会話が、いなくなるのを待つ
    expect([one.leaving.length, two.leaving.length]).toEqual([0, 1]);
    expect(await waitGone(two.leaving)).toBe(true);
    expect(fake.alive).toEqual([]);
    expect([...one.notices, ...two.notices]).toEqual([]);
  });

  it('取れなければ、値と認証情報を伏せた理由をCLIへ返し、会話には1回だけ1行で知らせる', async () => {
    const broken = `cannot open hidden-word\n${FAKE_KEY}`;
    const server = serverOf({ broken }, { env: { FAKE_WORD: 'hidden-word' } });
    const place = placeWith([server]);
    const { error } = (await ask(place, 'tools/list')) as { error: { message: string } };
    expect(error.message).toContain('終了コード4');
    expect(error.message).toContain('cannot open');
    expect(error.message).not.toContain('hidden-word');
    expect(error.message).not.toContain(FAKE_KEY);
    await ask(place, 'tools/list');
    expect(place.notices).toEqual([expect.stringContaining('「fake」')]);
    expect(place.notices[0]).not.toMatch(/\n|hidden-word/);
    expect(place.notices[0]).not.toContain(FAKE_KEY);
  });

  it('エラー出力は、終わりの2,000字だけを添える', async () => {
    const place = placeWith([serverOf({ broken: `HEAD${'x'.repeat(5_000)}TAIL` })]);
    const { error } = (await ask(place, 'tools/list')) as { error: { message: string } };
    expect(error.message).toContain('TAIL');
    expect(error.message).not.toContain('HEAD');
    expect(error.message.length).toBeLessThan(2_200);
  });

  it('コマンドが見つからないときと、答えが返らないときも、理由を返して止める', async () => {
    const missing = placeWith([serverOf({}, { command: '/nonexistent/mcp' })]);
    expect(await ask(missing, 'tools/list')).toMatchObject({
      error: { message: expect.stringContaining('見つからない') },
    });
    listings = new Listings(new Ledger(join(folder, 'mcp')), 1_000);
    const mute = placeWith([serverOf({ isMute: true })]);
    expect(await ask(mute, 'tools/list')).toMatchObject({
      error: { message: expect.stringContaining('1秒待っても') },
    });
    expect(fake.starts).toHaveLength(1);
    await until(() => fake.alive.length === 0);
  });
});

describe('呼び出し', () => {
  it('一覧を答えるまでは起動せず、初めて呼ばれたときに会話の作業場所で起動し、使い続ける', async () => {
    const server = serverOf();
    listings.keep(server, cwd, { tools: [{ name: 'old' }] });
    const place = placeWith([server]);
    await ask(place, 'initialize');
    expect((await ask(place, 'tools/list'))['result']).toEqual({ tools: [{ name: 'old' }] });
    expect(fake.starts).toEqual([]);
    expect(textsOf(await use(place, 'count_calls'))).toEqual(['calls: 1']);
    expect(fake.starts).toMatchObject([{ cwd }]);
    expect(textsOf(await use(place, 'count_calls'))).toEqual(['calls: 2']);
    expect(fake.starts).toHaveLength(1);
    // 起動するたびに、控えを新しくする
    expect(listings.known(server, cwd)?.tools).toHaveLength(TOOLS);
    expect(received('notifications/initialized')).toHaveLength(1);
    expect(place.launched).toEqual(['fake']);
  });

  it('同時に呼ばれても、起動は1回にまとめる', async () => {
    const place = placeWith([serverOf({ delayMs: 100 })]);
    const all = await Promise.all([0, 1, 2].map(() => use(place, 'count_calls')));
    expect(all.flatMap(textsOf)).toEqual(['calls: 1', 'calls: 2', 'calls: 3']);
    expect(fake.starts).toHaveLength(1);
  });

  it('引数と、画像・エラー・知らない欄を含む結果を、そのまま渡す', async () => {
    const place = placeWith([serverOf()]);
    const params = { name: 'picture', arguments: { a: [1] }, _meta: { progressToken: 5 } };
    expect((await ask(place, 'tools/call', params))['result']).toEqual({
      content: [
        { type: 'text', text: 'shot' },
        { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
      ],
      _meta: { size: 3 },
    });
    expect(received('tools/call')).toMatchObject([{ params }]);
    expect((await use(place, 'failing'))['result']).toEqual({
      // 拡張機能では伏せない
      content: [{ type: 'text', text: ['sk', 'fake0123456789abcdefghij'].join('-') }],
      isError: true,
      structuredContent: { code: 7 },
    });
    expect(await use(place, 'nothing')).toMatchObject({
      error: { code: -32602, message: 'no such tool', data: { name: 'nothing' } },
    });
  });

  it('本体からの頼みを断り、知らない要求とサーバーにも返事を返す', async () => {
    const place = placeWith([serverOf()]);
    expect(textsOf(await use(place, 'ask_client'))).toEqual([expect.stringContaining('-32601')]);
    expect(await ask(place, 'server/discover')).toMatchObject({ error: { code: -32601 } });
    expect(await ask(place, 'ping')).toMatchObject({ result: {} });
    const message = { id: 1, method: 'tools/list' };
    expect(await place.link.handle('other', message)).toMatchObject({ error: { code: -32601 } });
    expect(await place.link.handle('fake', {})).toMatchObject({ error: { code: -32600 } });
    expect(
      await place.link.handle('fake', { method: 'notifications/initialized' }),
    ).toBeUndefined();
  });

  it.each([
    [
      'CLIの知らせ',
      (place: Place) =>
        void place.link.handle('fake', {
          method: 'notifications/cancelled',
          params: { requestId: count },
        }),
    ],
    ['つなぎの切断', (_: Place, gone: AbortController) => gone.abort()],
    ['利用者の中断', (place: Place) => place.link.cancel()],
  ])('%sで取り消すと、本体へ、その番号の取り消しを知らせる', async (_, cancel) => {
    const place = placeWith([serverOf()]);
    const gone = new AbortController();
    const asked = use(place, 'slow', gone.signal);
    await until(() => received('tools/call').length === 1);
    cancel(place, gone);
    expect(await asked).toHaveProperty('error');
    await until(() => received('notifications/cancelled').length === 1);
    expect(received('notifications/cancelled')).toMatchObject([
      { params: { requestId: received('tools/call')[0]?.['id'] } },
    ]);
    // 本体は動き続ける
    expect(textsOf(await use(place, 'count_calls'))).toEqual(['calls: 1']);
    expect(fake.starts).toHaveLength(1);
  });

  it('ほかのサーバーあての取り消しと、利用者の中断では、一覧をやめない', async () => {
    const place = placeWith([serverOf({ delayMs: 200 })]);
    const listed = ask(place, 'tools/list');
    place.link.cancel();
    expect(await listed).toHaveProperty('result');
    const asked = use(place, 'count_calls');
    const params = { requestId: count };
    await place.link.handle('other', { method: 'notifications/cancelled', params });
    expect(textsOf(await asked)).toEqual(['calls: 1']);
  });

  it('本体が落ちたら理由を返し、次の呼び出しで起動し直して、1回だけそう伝える', async () => {
    const place = placeWith([serverOf()]);
    await use(place, 'count_calls');
    const fallen = resultOf(await use(place, 'crash'));
    expect(fallen.isError).toBe(true);
    expect(fallen.content[0]?.['text']).toMatch(/終了コード3[\s\S]*falling down/);
    expect(textsOf(await use(place, 'count_calls'))).toEqual([RELAUNCHED, 'calls: 1']);
    expect(textsOf(await use(place, 'count_calls'))).toEqual(['calls: 2']);
  });

  it('起動できなければ、できなかった理由をAIに返す', async () => {
    const place = placeWith([serverOf({ broken: 'no browser' })]);
    const answer = resultOf(await use(place, 'count_calls'));
    expect(answer.isError).toBe(true);
    expect(answer.content[0]?.['text']).toContain('no browser');
    expect(place.launched).toEqual([]);
  });
});

it('起動したことを記録できなくても、道具は使え、利用者に知らせる', async () => {
  const place = placeWith([serverOf()], [], () => {
    throw new Error('ENOSPC: no space');
  });
  expect(textsOf(await use(place, 'count_calls'))).toEqual(['calls: 1']);
  await until(() => place.notices.length > 0);
  expect(place.notices).toEqual([expect.stringMatching(/「fake」.*記録できない.*ENOSPC/)]);
});

describe('本体の終わり', () => {
  it('CLIを手放すと、別の組で動く子孫まで止め、もう起動しない', async () => {
    const place = placeWith([{ ...serverOf(), ...fake.shelled() }]);
    await use(place, 'spawn_child');
    expect(fake.alive).toHaveLength(2);
    place.link.close();
    expect(place.leaving).toHaveLength(1);
    expect(await waitGone(place.leaving)).toBe(true);
    expect(fake.alive).toEqual([]);
    expect(await use(place, 'count_calls')).toHaveProperty('error');
    expect(await ask(place, 'tools/list')).toHaveProperty('error');
    expect(fake.starts).toHaveLength(1);
  });

  it('起動の途中で手放しても、本体を残さない', async () => {
    const place = placeWith([serverOf({ delayMs: 300 })]);
    const asked = use(place, 'count_calls');
    await until(() => fake.starts.length === 1);
    place.link.close();
    expect(await asked).toHaveProperty('error');
    expect(await waitGone(place.leaving)).toBe(true);
    expect(fake.alive).toEqual([]);
    expect(place.launched).toEqual([]);
  });

  it('本体が先に落ちても、それが起動した物を残さない', async () => {
    const place = placeWith([serverOf()]);
    await use(place, 'spawn_child');
    expect(fake.alive).toHaveLength(2);
    await use(place, 'crash');
    // すぐ後の引き継ぎも、残った子がいなくなるのを待つ
    expect(place.leaving).toHaveLength(1);
    expect(await waitGone(place.leaving)).toBe(true);
    expect(fake.alive).toEqual([]);
  });

  it('起動した物を後から探せないmacOSでも、落ちた本体が、引き継ぎを止め続けない', async () => {
    const { platform } = process;
    onTestFinished(() => void Object.defineProperty(process, 'platform', { value: platform }));
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const place = placeWith([serverOf()]);
    await use(place, 'crash');
    expect(place.leaving).toHaveLength(1);
    expect(await waitGone(place.leaving)).toBe(true);
  });

  it('CLIを動かし直した同じ会話では、初めの結果に、起動し直したと添える', async () => {
    const launched: string[] = [];
    const before = placeWith([serverOf()], launched);
    expect(textsOf(await use(before, 'count_calls'))).toEqual(['calls: 1']);
    before.link.close();
    const after = placeWith([serverOf()], launched);
    // 断られた呼び出しには、添える所が無い
    expect(await use(after, 'nothing')).toHaveProperty('error');
    expect(textsOf(await use(after, 'count_calls'))).toEqual([RELAUNCHED, 'calls: 1']);
    expect(launched).toEqual(['fake']);
  });
});

describe('HTTPの道', () => {
  const send = (url: string, token: string, message: unknown) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const headers = { authorization: `Bearer ${token}` };
      const sending = httpRequest(url, { method: 'POST', headers }, (response) => {
        let text = '';
        response.on('data', (part: Buffer) => (text += part.toString()));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text }));
      });
      sending.on('error', reject);
      sending.end(JSON.stringify(message));
    });
  const LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

  it('会話間のツールと同じ合言葉で、名前の付いた道だけをそのサーバーへ渡す', async () => {
    const place = placeWith([serverOf()]);
    const other = placeWith([]);
    const { url, token } = await place.link.endpoint('fake');
    const door = await place.endpoint();
    expect([url, token]).toEqual([`${door.url}/fake`, door.token]);
    const listed = await send(url, token, LIST);
    expect(listed.status).toBe(200);
    expect(listed.body).toContain('count_calls');
    expect((await send(door.url, token, LIST)).body).toBe('{"own":true}');
    expect((await send(`${door.url}/other`, token, LIST)).status).toBe(404);
    expect((await send(`${url}/more`, token, LIST)).status).toBe(404);
    expect((await send(url, 'x', LIST)).status).toBe(401);
    // ほかの会話の合言葉では、この会話のサーバーに届かない
    expect((await send(url, (await other.endpoint()).token, LIST)).status).toBe(404);
  });

  it('会話間のツールより長い引数も渡す', async () => {
    const place = placeWith([serverOf()]);
    const { url, token } = await place.link.endpoint('fake');
    const params = { name: 'count_calls', arguments: { text: 'x'.repeat(1_500_000) } };
    const answer = await send(url, token, { ...LIST, method: 'tools/call', params });
    expect(answer.status).toBe(200);
    expect(answer.body).toContain('calls: 1');
  });
});
