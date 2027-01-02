/** Claude Codeの会話のAIが、Codexに画像を作らせる。 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { AgentProvider } from '../../src/core/agent';
import type { Conversation } from '../../src/core/conversation';
import { ImageDesk } from '../../src/core/image/desk';
import { drawCodex } from '../../src/core/image/draw';
import { OldRecords } from '../../src/core/lineage/old';
import { ConversationStore } from '../../src/core/store';
import type { UsageEntry } from '../../src/core/usageLog';
import { ConversationHub } from '../../src/host/hub';
import { CLI_NAMES, type CliId } from '../../src/shared/model';
import { FAKE_KEY, FakeProvider, itemsOf, temporaryDir } from './helpers';
import { done, FakeCodex, picture } from './imageLab';

type Args = Record<string, unknown>;
const TOOL = 'generate_image';
const MB = 1024 * 1024;

let root: string;
let cwd: string;
let codex: FakeCodex;
let clis: Record<CliId, FakeProvider>;
let hub: ConversationHub;
let blocked: string | undefined;
let spent: UsageEntry[];

beforeEach(() => {
  spent = [];
  [root, cwd, codex, blocked] = [temporaryDir(), temporaryDir(), new FakeCodex(), undefined];
  clis = {
    claude: new FakeProvider('claude'),
    codex: Object.assign(new FakeProvider('codex'), { blocked: () => blocked }),
    antigravity: new FakeProvider('antigravity'),
  };
  const providers = new Map<CliId, AgentProvider>(Object.values(clis).map((cli) => [cli.id, cli]));
  hub = new ConversationHub(new ConversationStore(root), providers, {
    ...{ onReveal: () => undefined, onUndelivered: () => undefined },
    openDocument: () => undefined,
    old: new OldRecords(root),
    images: new ImageDesk({
      ...{ command: () => 'codex', connect: codex.connect },
      spend: (entry) => void spent.push(entry),
    }),
  });
  onTestFinished(() => hub.dispose());
});
afterEach(() => void vi.useRealTimers());

function open(cli: CliId = 'claude'): Conversation {
  const chat = hub.create(cli, cwd);
  chat.send('絵を描いて', 'default');
  clis[cli].starts.at(-1)?.onSession(`ref-${clis[cli].starts.length}`);
  return chat;
}
/** 最後に開いた会話のCLIから、ツールを呼ぶ。 */
async function ask(method: string, params: Args, cli: CliId = 'claude'): Promise<Args> {
  const message = { jsonrpc: '2.0', id: 1, method, params };
  const answer = await clis[cli].starts.at(-1)?.tools?.handle(message);
  return answer?.['result'] as Args;
}
async function draw(args: Args = {}) {
  const given = { prompt: '青い丸', ...args };
  const result = await ask('tools/call', { name: TOOL, arguments: given });
  const [part] = result['content'] as { text: string }[];
  return { text: part?.text ?? '', isError: result['isError'] === true };
}
const folderOf = (chat: Conversation): string => join(root, 'conversations', chat.info.id);
const pictures = (chat: Conversation) => itemsOf(chat.allItems, 'image');
/** 引き継がせて、引き継ぎ先と、そのAIへ届いた始めの文を返す。 */
async function pass(parent: Conversation): Promise<{ child: Conversation; opening: string }> {
  const { length } = clis.claude.starts;
  clis.claude.emit({ type: 'end', interrupted: false });
  expect(parent.handoff.reserve()).toBeUndefined();
  await vi.waitFor(() => expect(clis.claude.starts).toHaveLength(length + 1));
  const child = hub.open(parent.info.handoff?.heir ?? '');
  if (child === undefined) throw new Error('引き継ぎ先が無い');
  clis.claude.starts.at(-1)?.onSession(`ref-${length + 1}`);
  const opening = clis.claude.sent.findLast((each) => each.type === 'send');
  return { child, opening: opening?.text ?? '' };
}
/** Codexへ発言が届くまで待つ。 */
const sent = (count = 1): Promise<void> =>
  vi.waitFor(() => {
    expect(codex.runs).toHaveLength(count);
    codex.params('turn/start');
  });
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('画像を作るツールを出す会話', () => {
  it.each(Object.keys(CLI_NAMES) as CliId[])('%s', async (cli) => {
    open(cli);
    const { tools } = await ask('tools/list', {}, cli);
    const names = (tools as { name: string }[]).map(({ name }) => name);
    expect(names).toContain('send_message');
    expect(names.includes(TOOL)).toBe(cli === 'claude');
  });
});

describe('画像を作る', () => {
  it('できた画像を会話の保存領域へ写し、画面に出し、場所と実際の説明を返す', async () => {
    const chat = open();
    const made = await draw();
    const [item] = pictures(chat);
    expect(made.isError).toBe(false);
    expect(item).toMatchObject({ title: '青い丸の絵' });
    const path = item?.path ?? '';
    expect(dirname(path)).toBe(join(folderOf(chat), 'generated'));
    expect(readFileSync(path)).toEqual(picture());
    expect(made.text).toContain(path);
    expect(made.text).toContain('青い丸の絵');
    expect(codex.run.isStopped).toBe(true);
  });

  it('残らない会話を、書き込みと許可の無い囲いで開き、ほかの道具を全部止める', async () => {
    const chat = open();
    await draw();
    const { permissions } = codex.params('thread/start');
    expect(permissions).toMatch(/^agent-sessions-draw-[0-9a-f]{16}$/);
    expect(codex.params('thread/start')).toEqual({
      cwd: codex.run.cwd,
      ephemeral: true,
      permissions,
      approvalPolicy: 'never',
      config: {
        // 頼む文に書いた場所の画像を、Codexが自分で読んで送らないようにする
        permissions: {
          [String(permissions)]: { filesystem: { [codex.run.cwd]: 'read' } },
        },
        mcp_servers: { mine: { enabled: false } },
        web_search: 'disabled',
        agents: { enabled: false },
        tools: { view_image: false },
        features: { plugins: false, apps: false, hooks: false, shell_tool: false },
      },
    });
    const { effort, input, threadId } = codex.params('turn/start');
    expect({ effort, threadId }).toEqual({ effort: 'low', threadId: 'th1' });
    expect(input).toEqual([expect.objectContaining({ type: 'text' })]);
    const [said] = input as { text: string }[];
    expect(said?.text).toContain('exactly one image');
    expect(said?.text).toContain('青い丸');
    // 利用者のリポジトリでなく、会話の保存領域の中の、終わると消える場所で動かす
    expect(dirname(codex.run.cwd)).toBe(folderOf(chat));
    expect(codex.run.mode).toBe(0o700);
    expect(existsSync(codex.run.cwd)).toBe(false);
  });

  it('渡した画像は、確かめた中身を写した物を送る。前に作った画像も渡せる', async () => {
    const chat = open();
    writeFileSync(join(cwd, 'a.png'), picture('jpg', 'mine'));
    await draw();
    const before = pictures(chat)[0]?.path ?? '';
    expect((await draw({ images: ['a.png', before] })).isError).toBe(false);
    const { inputs, cwd: work } = codex.run;
    expect(inputs).toEqual([
      { path: join(work, '1.jpg'), data: picture('jpg', 'mine') },
      { path: join(work, '2.png'), data: picture() },
    ]);
  });

  it('順番を待つ間に差し替えた画像は送らない', async () => {
    open();
    codex.items = [];
    writeFileSync(join(cwd, 'a.png'), picture('png', 'old'));
    const all = [draw(), draw({ images: ['a.png'] })];
    await sent();
    writeFileSync(join(cwd, 'a.png'), picture('png', 'new'));
    await settle();
    codex.item(done());
    await sent(2);
    await settle();
    expect(codex.run.inputs.map(({ data }) => data)).toEqual([picture('png', 'old')]);
    codex.item(done());
    await Promise.all(all);
  });

  it('中身が届かなければ、Codexが置いたファイルを写す', async () => {
    const chat = open();
    const savedPath = join(temporaryDir(), 'x.png');
    writeFileSync(savedPath, picture('webp'));
    codex.items = [done({ result: '', savedPath })];
    expect((await draw()).isError).toBe(false);
    expect(readFileSync(pictures(chat)[0]?.path ?? '')).toEqual(picture('webp'));
  });

  it('2枚届いても、最初の1枚だけを使う', async () => {
    const chat = open();
    codex.items = [done(), done({ id: 'ig2', result: picture('png', 'b').toString('base64') })];
    await draw();
    expect(pictures(chat)).toHaveLength(1);
    expect(readFileSync(pictures(chat)[0]?.path ?? '')).toEqual(picture());
  });

  it('実際の説明にある認証情報は、AIにも記録にも渡さない', async () => {
    const chat = open();
    codex.items = [done({ revisedPrompt: `鍵は ${FAKE_KEY}` })];
    expect((await draw()).text).not.toContain(FAKE_KEY);
    expect(JSON.stringify(chat.allItems)).not.toContain(FAKE_KEY);
  });
});

describe('引き継ぎ先の会話', () => {
  it('何回引き継いでも、前の会話で作った画像の場所を知り、直せる', async () => {
    const first = open();
    codex.items = [done({ result: picture('png', 'first').toString('base64') })];
    await draw();
    // 場所は、利用者の最後の発言より前の物も渡す
    clis.claude.emit({ type: 'end', interrupted: false });
    first.send('ありがとう', 'default');
    const second = await pass(first);
    codex.items = [done({ result: picture('png', 'second').toString('base64') })];
    await draw();
    const third = await pass(second.child);

    const paths = [first, second.child].map((chat) => pictures(chat)[0]?.path ?? '');
    expect(second.opening).toContain(`- ${paths[0]}: 青い丸の絵`);
    for (const path of paths) expect(third.opening).toContain(`- ${path}: 青い丸の絵`);

    expect((await draw({ images: paths })).isError).toBe(false);
    expect(codex.run.inputs.map(({ data }) => data)).toEqual([
      picture('png', 'first'),
      picture('png', 'second'),
    ]);
  });

  it('前の会話の、控え以外のファイルと、外へのリンクと、ほかの会話の画像は断る', async () => {
    const other = open();
    await draw();
    const parent = open();
    await draw();
    const made = pictures(parent)[0]?.path ?? '';
    const { child } = await pass(parent);
    const folder = folderOf(parent);
    const generated = join(folder, 'generated');
    const name = (letter: string): string => `${letter.repeat(32)}.png`;
    const put = (...place: string[]): string => {
      const path = join(...place);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, picture());
      return path;
    };
    const outside = put(temporaryDir(), name('a'));
    symlinkSync(outside, join(generated, name('b')));
    codex.runs.length = 0;
    const refused = async (path: string): Promise<void> => {
      const answer = await draw({ images: [path] });
      expect(answer).toEqual({ isError: true, text: expect.stringContaining('外にある') });
    };
    await refused(pictures(other)[0]?.path ?? '');
    await refused(put(folder, 'images', name('c')));
    await refused(put(folder, name('c')));
    await refused(put(generated, 'deep', name('c')));
    await refused(put(generated, 'note.png'));
    await refused(join(generated, name('b')));
    await refused(join(generated, '..', '..', other.info.id, 'generated', basename(made)));
    // 控えのフォルダーごと、外へのリンクに替わった
    rmSync(generated, { recursive: true });
    symlinkSync(dirname(outside), generated);
    await refused(join(generated, name('a')));
    expect(codex.runs).toEqual([]);
    expect(pictures(child)).toEqual([]);
  });

  it('旧版の記録にある番号を、この版の会話の番号としては使わない', async () => {
    const other = open();
    await draw();
    codex.runs.length = 0;
    const chat = open();
    clis.claude.starts.at(-1)?.onSession('ref-old');
    expect(chat.info.sessionRef).toBe('ref-old');
    mkdirSync(join(root, 'handoff', 'sessions'), { recursive: true });
    const link = { kind: 'handoffIn', provider: 'claude', at: 1, parent: other.info.id };
    writeFileSync(join(root, 'handoff', 'sessions', 'ref-old.jsonl'), JSON.stringify(link));
    const { text } = await draw({ images: [pictures(other)[0]?.path ?? ''] });
    expect(text).toContain('外にある');
    expect(codex.runs).toEqual([]);
  });

  it('引き継ぎ元からは、引き継ぎ先の画像を使えない', async () => {
    const parent = open();
    const { child } = await pass(parent);
    await draw();
    const path = pictures(child)[0]?.path ?? '';
    const { box, id } = { box: hub.store.pictures, id: parent.info.id };
    expect(() => box.pick(id, cwd, path)).toThrow('外にある');
  });
});

describe('送る前に断る', () => {
  const refused = async (args: Args, reason: string): Promise<void> => {
    const answer = await draw(args);
    expect(answer).toEqual({ isError: true, text: expect.stringContaining(reason) });
    expect(codex.runs).toEqual([]);
  };
  const file = (name: string, data: Uint8Array): string => {
    const path = join(cwd, name);
    writeFileSync(path, data);
    return path;
  };

  it.each([
    ['説明が無い', { prompt: ' ' }, 'promptに、作る画像'],
    ['説明が長い', { prompt: 'あ'.repeat(4_001) }, '今は4001字'],
    ['認証情報がある', { prompt: `${FAKE_KEY} と書いた看板` }, '認証情報'],
    ['画像が並びでない', { images: 'a.png' }, '3枚まで'],
    ['画像が多い', { images: ['a', 'b', 'c', 'd'] }, '3枚まで'],
    ['場所が文でない', { images: [1] }, '場所を文で'],
    ['場所に何も無い', { images: ['none.png'] }, 'ファイルが無い'],
    ['ほかの機械', { images: ['//host/a.png'] }, 'ほかの機械'],
    ['場所が作業場所そのもの', { images: ['.'] }, '外にある'],
  ])('%s', async (_, args, reason) => {
    open();
    await refused(args, reason);
  });

  it('説明は4,000字まで受け取る', async () => {
    open();
    expect((await draw({ prompt: 'あ'.repeat(4_000) })).isError).toBe(false);
  });

  it('作業場所の外の画像は、リンク経由でも使わない', async () => {
    open();
    const outside = join(temporaryDir(), 'a.png');
    writeFileSync(outside, picture());
    await refused({ images: [outside] }, '外にある');
    symlinkSync(outside, join(cwd, 'link.png'));
    await refused({ images: ['link.png'] }, '外にある');
    symlinkSync(dirname(outside), join(cwd, 'folder'));
    await refused({ images: ['folder/a.png'] }, '外にある');
  });

  it('ほかの会話の画像は使わない', async () => {
    const other = open();
    await draw();
    codex.runs.length = 0;
    open();
    await refused({ images: [pictures(other)[0]?.path] }, '外にある');
  });

  it('中身が画像でない物と、使えない種類は送らない', async () => {
    open();
    await refused({ images: [file('a.png', Buffer.from('社外秘の文'))] }, '中身が画像ではない');
    await refused({ images: [file('b.png', picture('gif'))] }, '中身が画像ではない');
    mkdirSync(join(cwd, 'c.png'));
    await refused({ images: ['c.png'] }, 'ふつうのファイルではない');
  });

  it('30MBを超える画像は送らない。ちょうどなら送る', async () => {
    open();
    const path = file('a.png', picture());
    truncateSync(path, 30 * MB + 1);
    await refused({ images: [path] }, '30MBまで');
    // 読み込む前に、大きさで断る
    truncateSync(path, 3_000 * MB);
    await refused({ images: [path] }, '30MBまで');
    truncateSync(path, 30 * MB);
    expect((await draw({ images: [path] })).isError).toBe(false);
  });

  it('Codexを使えなければ、理由を返す', async () => {
    open();
    blocked = 'codex が見つからない';
    await refused({}, 'codex が見つからない');
  });

  it('手元のモデルだけで動かした会話からは送らない', async () => {
    open();
    const local = JSON.stringify({ entries: { 'claude.ref-1': {} } });
    writeFileSync(join(root, 'local-inference-sessions.json'), local);
    await refused({}, '手元のモデル');
  });
});

describe('作れなかった理由を返し、頼み直さない', () => {
  const failed = async (reason: string): Promise<string> => {
    const chat = open();
    const answer = await draw();
    expect(answer).toEqual({ isError: true, text: expect.stringContaining(reason) });
    expect(codex.runs).toHaveLength(1);
    expect(codex.run.isStopped).toBe(true);
    expect(pictures(chat)).toEqual([]);
    expect(readdirSync(folderOf(chat)).filter((name) => name.startsWith('drawing-'))).toEqual([]);
    return answer.text;
  };
  /** 応答が終わるまで進める。 */
  const finish = async (turn?: Args): Promise<void> => {
    await sent();
    await settle();
    codex.end(turn);
  };

  it('枠が無い。戻る時刻も返す', async () => {
    const resetsAt = new Date(2027, 0, 2, 15, 30).getTime() / 1_000;
    const failure = { type: 'usageLimitExceeded', limitId: 'image', resetsAt };
    codex.items = [done({ status: 'failed', result: '', failure })];
    await failed('1/2 15:30に戻る');
  });
  it('応答そのものが、枠が無くて失敗した', async () => {
    codex.items = [];
    const answer = failed('利用枠が残っていない');
    const error = { message: 'limit', codexErrorInfo: 'usageLimitExceeded' };
    await finish({ status: 'failed', error });
    await answer;
  });
  it('応答が、ほかの理由で失敗した', async () => {
    codex.items = [];
    const answer = failed('応答が失敗した: too busy');
    await finish({ status: 'failed', error: { message: 'too busy', codexErrorInfo: 'other' } });
    await answer;
  });
  it('ログインしていない。画像を頼む前に分かる', async () => {
    codex.replies = { 'account/read': { account: null, requiresOpenaiAuth: true } };
    await failed('ログインしていない');
    expect(codex.run.calls.map(({ method }) => method)).not.toContain('thread/start');
  });
  it('途中でCLIが止まった', async () => {
    codex.items = [];
    const answer = failed('終了コード1');
    await sent();
    codex.run.exit('終了コード1');
    await answer;
  });
  it('終わったと知らせたのに、画像が無い', async () => {
    codex.items = [done({ result: '', savedPath: '' })];
    await failed('画像が無い');
  });
  it('届いた中身が画像でない', async () => {
    codex.items = [done({ result: Buffer.from('text').toString('base64') })];
    await failed('中身が画像ではない');
  });
  it('届いた画像が大きすぎる', async () => {
    const large = Buffer.concat([picture(), Buffer.alloc(30 * MB)]);
    codex.items = [done({ result: large.toString('base64') })];
    await failed('30MBまで');
  });
  it('画像を作らずに終えたら、認証情報を伏せてから、500字まで返事を返す', async () => {
    // 先に500字で切ると、途中で切れた認証情報が残る
    const text = `${'あ'.repeat(490)}${FAKE_KEY}${'い'.repeat(500)}`;
    codex.items = [{ type: 'agentMessage', id: 'm', text }];
    const answer = failed(`画像を作らずに応答を終えた。Codexの返事: ${'あ'.repeat(490)}`);
    await finish();
    const said = await answer;
    expect(said).not.toContain(FAKE_KEY.slice(0, 6));
    expect(said).not.toContain('い'.repeat(10));
  });
  it('5分たってもできない', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    codex.items = [];
    const answer = failed('5分たっても');
    // 前の会話の記録を読む間は、時計と関係なく進む
    while (codex.runs.length === 0) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(codex.run.isStopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await answer;
  });
});

describe('同時に頼まれた画像', () => {
  it('待っている1件だけを取りやめたら、すぐ返し、動いている物は続ける', async () => {
    open();
    codex.items = [];
    const first = draw();
    await sent();
    const gone = new AbortController();
    const params = { name: TOOL, arguments: { prompt: '赤い丸' } };
    const message = { jsonrpc: '2.0', id: 2, method: 'tools/call', params };
    const second = clis.claude.starts.at(-1)?.tools?.handle(message, gone.signal);
    gone.abort();
    expect(JSON.stringify(await second)).toContain('中断された');
    expect(codex.run.isStopped).toBe(false);
    await settle();
    codex.item(done());
    expect((await first).isError).toBe(false);
    await settle();
    expect(codex.runs).toHaveLength(1);
  });

  it('会話ごとに1件ずつ作る。前が失敗しても次を作る', async () => {
    open();
    codex.items = [];
    const [first, second] = [draw(), draw()];
    await sent();
    await settle();
    expect(codex.runs).toHaveLength(1);
    codex.item(done({ result: '' }));
    expect((await first).isError).toBe(true);
    await sent(2);
    await settle();
    codex.item(done());
    expect((await second).isError).toBe(false);
  });

  it('別の会話は待たせない', async () => {
    open();
    codex.items = [];
    const first = draw();
    await sent();
    await settle();
    open();
    codex.items = [done()];
    expect((await draw()).isError).toBe(false);
    codex.runs[0]?.note('item/completed', { item: done() });
    expect((await first).isError).toBe(false);
  });
});

describe('画像の生成に使った量', () => {
  const used = (turnId: string, input: number): void => {
    const counts = { inputTokens: input, cachedInputTokens: 1, outputTokens: 2 };
    codex.run.note('thread/tokenUsage/updated', {
      ...{ turnId, tokenUsage: { total: counts, last: counts } },
    });
  };
  const head = (chat: Conversation) => ({
    ...{ at: expect.any(Date) as Date, cli: 'codex', conversation: chat.info.id, purpose: 'image' },
  });
  /** 時計を止めたまま、届いた物を処理させる。 */
  const pass = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  /** 画像を届け、応答は終えない所まで進める。 */
  const drawn = async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    [codex.items, codex.isEnding] = [[], false];
    const chat = open();
    const settled = vi.fn();
    const drawing = draw();
    void drawing.then(settled);
    await sent();
    await pass();
    used('old', 900);
    codex.run.note('turn/started', { turn: { id: 't1' } });
    codex.item(done());
    await pass();
    expect(settled).not.toHaveBeenCalled();
    expect(codex.run.isStopped).toBe(false);
    return {
      chat,
      drawing,
      unknown: [{ ...head(chat), models: [{ model: '', isUnknown: true }] }],
    };
  };

  it('画像が届いた後の量の知らせを待ってから止め、頼んだ会話の番号で記録する。応答の前の知らせは数えない', async () => {
    const { chat, drawing } = await drawn();
    used('t1', 901);
    expect((await drawing).isError).toBe(false);
    expect(codex.run.isStopped).toBe(true);
    const counts = { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 };
    expect(spent).toEqual([{ ...head(chat), models: [{ model: '', ...counts }] }]);
  });

  it.each<[string, () => unknown]>([
    ['応答が終わった', () => codex.end()],
    ['10秒たった', () => vi.advanceTimersByTimeAsync(10_000)],
    [
      '2枚目を作り始めた',
      () => codex.run.note('item/started', { item: { type: 'imageGeneration', id: 'ig2' } }),
    ],
    ['CLIが落ちた', () => codex.run.exit('落ちた')],
  ])('量が届かないまま%sら、画像を渡し、量が分からない1件にする', async (how, finish) => {
    const { drawing, unknown } = await drawn();
    await finish();
    await pass();
    if (how !== 'CLIが落ちた') expect(codex.run.isStopped).toBe(true);
    expect((await drawing).isError).toBe(false);
    expect(spent).toEqual(unknown);
  });

  it('画像が届いた直後に中断したら、画像を残さず、量が分からない1件だけを残す', async () => {
    const { chat, drawing, unknown } = await drawn();
    chat.halt();
    await pass();
    expect((await drawing).isError).toBe(true);
    expect(codex.run.isStopped).toBe(true);
    expect(pictures(chat)).toEqual([]);
    expect(spent).toEqual(unknown);
  });

  it('量を待つ間に中断したら、できた画像を返さず、中断の理由を投げる', async () => {
    [codex.items, codex.isEnding] = [[], false];
    const stop = new AbortController();
    const onSpent = vi.fn();
    const drawing = drawCodex(
      { command: () => 'codex', connect: codex.connect },
      { ...{ cwd, prompt: '青い丸', images: [] }, signal: stop.signal, onSpent },
    );
    await sent();
    await pass();
    codex.run.note('turn/started', { turn: { id: 't1' } });
    codex.item(done());
    stop.abort(new Error('中断'));
    await expect(drawing).rejects.toThrow('中断');
    expect(onSpent.mock.calls).toEqual([[{ model: '', isUnknown: true }]]);
  });

  it('10秒たつまでは、量の知らせを待つ', async () => {
    const { drawing } = await drawn();
    await vi.advanceTimersByTimeAsync(9_900);
    expect(codex.run.isStopped).toBe(false);
    used('t1', 901);
    expect((await drawing).isError).toBe(false);
  });

  it('応答を始める前に失敗したら、記録しない', async () => {
    codex.replies = { 'account/read': { account: null, requiresOpenaiAuth: true } };
    open();
    expect((await draw()).isError).toBe(true);
    expect(spent).toEqual([]);
  });
});
