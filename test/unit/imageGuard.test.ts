/** 画像を作ってよいか、いつ止めるか、後に何を残すか。 */
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { AgentProvider } from '../../src/core/agent';
import type { Conversation } from '../../src/core/conversation';
import { ImageDesk } from '../../src/core/image/desk';
import { OldRecords } from '../../src/core/lineage/old';
import { ConversationStore } from '../../src/core/store';
import { ConversationHub } from '../../src/host/hub';
import type { CliId } from '../../src/shared/model';
import { FakeProvider, itemsOf, temporaryDir } from './helpers';
import { done, FakeCodex, picture } from './imageLab';

type Args = Record<string, unknown>;
let root: string;
let cwd: string;
let codex: FakeCodex;
let claude: FakeProvider;
let peer: FakeProvider;
let hub: ConversationHub;

function window(images: ImageDesk, place = root): ConversationHub {
  const providers = new Map<CliId, AgentProvider>([
    ['claude', claude],
    ['codex', peer],
  ]);
  const opened = new ConversationHub(new ConversationStore(place), providers, {
    ...{ onReveal: () => undefined, onUndelivered: () => undefined },
    ...{ openDocument: () => undefined, old: new OldRecords(place), images },
  });
  onTestFinished(() => opened.dispose());
  return opened;
}
beforeEach(() => {
  [root, cwd, codex] = [temporaryDir(), temporaryDir(), new FakeCodex()];
  [claude, peer] = [new FakeProvider('claude'), new FakeProvider('codex')];
  hub = window(new ImageDesk({ command: () => 'codex', connect: codex.connect }));
});

function open(mode: 'default' | 'plan' = 'default'): Conversation {
  const chat = hub.create('claude', cwd);
  chat.send('絵を描いて', mode);
  return chat;
}
async function call(name: string, args: Args, by = claude) {
  const message = {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name, arguments: args },
  };
  const answer = await by.starts.at(-1)?.tools?.handle(message);
  const result = answer?.['result'] as { content: { text: string }[]; isError?: boolean };
  return { text: result.content[0]?.text ?? '', isError: result.isError === true };
}
const draw = (args: Args = {}) => call('generate_image', { prompt: '青い丸', ...args });
const sent = (count = 1): Promise<void> =>
  vi.waitFor(() => {
    expect(codex.runs).toHaveLength(count);
    codex.params('turn/start');
  });
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const folderOf = (chat: Conversation): string => join(root, 'conversations', chat.info.id);
const pictures = (chat: Conversation) => itemsOf(chat.allItems, 'image');
const drawings = (folder: string): string[] =>
  readdirSync(folder).filter((name) => name.startsWith('drawing-'));

describe('計画が承認されるまで', () => {
  it('計画モードでは作らない', async () => {
    open('plan');
    const { isError, text } = await draw();
    expect([isError, text]).toEqual([true, expect.stringContaining('計画が承認されるまで')]);
    expect(codex.runs).toEqual([]);
  });

  it('順番を待つ間に計画の承認を求めたら、待っていた分を作らない', async () => {
    open();
    codex.items = [];
    const all = [draw(), draw()];
    await sent();
    expect((await call('request_plan_approval', { plan: '# 計画\n絵を足す' })).isError).toBe(false);
    codex.item(done());
    expect((await all[0])?.isError).toBe(false);
    expect((await all[1])?.text).toContain('計画が承認されるまで');
    expect(codex.runs).toHaveLength(1);
  });
});

describe('利用者の発言1つにつき10枚まで', () => {
  const full = async (): Promise<void> => {
    const { text, isError } = await draw();
    expect([isError, text]).toEqual([true, expect.stringContaining('次の発言まで作れない')]);
  };
  const end = () => claude.emit({ type: 'end', interrupted: false });

  it('失敗した分も数え、次の発言で数え直す。起こす前に断った分は数えない', async () => {
    const chat = open();
    await draw({ images: ['none.png'] });
    codex.items = [done({ result: '' })];
    for (let at = 0; at < 3; at++) expect((await draw()).isError).toBe(true);
    codex.items = [done()];
    for (let at = 0; at < 7; at++) expect((await draw()).isError).toBe(false);
    await full();
    expect(codex.runs).toHaveLength(10);
    // 会話ごとに数える
    open();
    expect((await draw()).isError).toBe(false);
    hub.open(chat.info.id);
    claude.starts.push(claude.starts[0]!);
    claude.starts[0]?.emit({ type: 'end', interrupted: false });
    chat.send('もう1枚', 'default');
    expect((await draw()).isError).toBe(false);
  });

  it('応答の途中へ伝えた発言は、届いてから数え直す', async () => {
    const chat = open();
    for (let at = 0; at < 10; at++) await draw();
    chat.send('あと1枚', 'default');
    chat.editQueue({ op: 'tell', id: chat.queue?.entries[0]?.id ?? '' });
    await full();
    const told = claude.sent.findLast((each) => each.type === 'tell');
    claude.emit({ type: 'told', id: told?.id ?? '', isRead: true });
    expect((await draw()).isError).toBe(false);
  });

  it('別の会話から届いた文では、数え直さない', async () => {
    const chat = open();
    for (let at = 0; at < 10; at++) await draw();
    end();
    const other = hub.create('codex', cwd);
    other.send('伝えて', 'default');
    const args = { to: chat.info.id, body: 'もっと描いて', expectReply: false };
    peer.starts.at(-1)?.tools?.permit(args);
    expect((await call('send_message', args, peer)).isError).toBe(false);
    await vi.waitFor(() => {
      const users = itemsOf(chat.allItems, 'user');
      expect(users.at(-1)?.from).toBeDefined();
    });
    claude.emit({ type: 'text', id: 't', text: '読んだ', part: 'full' });
    expect(itemsOf(chat.allItems, 'user').at(-1)?.delivery).toBe('sent');
    await full();
  });
});

describe('使ってよい画像', () => {
  it('作業場所が記録の場所を含んでいても、記録の中は控えだけを使う', async () => {
    const other = open();
    await draw();
    cwd = root;
    const chat = open();
    await draw();
    codex.runs.length = 0;
    const put = (folder: string): string => {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'a.png'), picture());
      return join(folder, 'a.png');
    };
    const mine = put(join(folderOf(chat), 'images'));
    for (const path of [pictures(other)[0]?.path, mine, put(join(root, 'images'))]) {
      expect((await draw({ images: [path] })).text).toContain('外にある');
    }
    expect(codex.runs).toEqual([]);
    expect((await draw({ images: [pictures(chat)[0]?.path] })).isError).toBe(false);
  });
});

describe('後に残す物', () => {
  it('作業場所を消せなくても、できた画像を返す', async () => {
    const chat = open();
    codex.items = [];
    const answer = draw();
    await sent();
    const locked = join(codex.run.cwd, 'locked');
    mkdirSync(locked);
    writeFileSync(join(locked, 'a'), 'x');
    chmodSync(locked, 0o500);
    onTestFinished(() => chmodSync(locked, 0o700));
    codex.item(done());
    expect((await answer).isError).toBe(false);
    expect(pictures(chat)).toHaveLength(1);
    expect(existsSync(locked)).toBe(true);
  });

  it('控えへ写せなければ、理由を返し、書きかけを残さない', async () => {
    const chat = open();
    await draw();
    const path = pictures(chat)[0]?.path ?? '';
    rmSync(path);
    mkdirSync(path);
    const { isError, text } = await draw();
    expect([isError, text]).toEqual([true, expect.stringMatching(/画像を作れなかった: .*EISDIR/)]);
    expect(readdirSync(dirname(path)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('Codexがいなくなるのを待ってから、作業場所を消して返す', async () => {
    // 止めるよう頼まれても、しばらく作業場所へ書き続けるCodex
    const folder = temporaryDir();
    const script = join(folder, 'codex.mjs');
    const item = JSON.stringify(done());
    writeFileSync(
      script,
      `#!${process.execPath}
import { mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
writeFileSync(${JSON.stringify(join(folder, 'pid'))}, String(process.pid));
const say = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const opened = { thread: { id: 't' }, activePermissionProfile: { id: 'agent-sessions-draw' } };
process.on('SIGTERM', () => setTimeout(() => {
  mkdirSync(process.cwd(), { recursive: true });
  writeFileSync(process.cwd() + '/late', 'x');
  writeFileSync(${JSON.stringify(join(folder, 'late'))}, 'x');
  process.exit();
}, 300));
setInterval(() => {}, 1000);
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  say({ id, result: method === 'thread/start' ? opened : {} });
  if (method === 'turn/start') {
    say({ method: 'item/completed', params: { threadId: 't', item: ${item} } });
  }
});
`,
    );
    chmodSync(script, 0o755);
    const place = temporaryDir();
    hub = window(new ImageDesk({ command: () => script }), place);
    const chat = open();
    expect(await draw()).toMatchObject({ isError: false });
    expect(existsSync(join(folder, 'late'))).toBe(true);
    expect(drawings(join(place, 'conversations', chat.info.id))).toEqual([]);
  });
});

describe('止めると、Codexも作業場所も残らない', () => {
  const cancel = (): void => {
    const params = { requestId: 7 };
    void claude.starts.at(-1)?.tools?.handle({ method: 'notifications/cancelled', params });
  };
  const stops: [string, (chat: Conversation) => void][] = [
    ['応答を中断した', (chat) => chat.interrupt()],
    ['CLIを手放した', (chat) => chat.halt()],
    ['会話を閉じた', (chat) => void hub.close(chat.info.id)],
    ['ウィンドウを閉じた', () => hub.dispose()],
    ['CLIが取り消しを知らせた', cancel],
  ];
  it.each(stops)('%s', async (_, stop) => {
    const chat = open();
    codex.items = [];
    const all = [draw(), draw()];
    await sent();
    expect(drawings(folderOf(chat))).toHaveLength(1);
    stop(chat);
    for (const { isError, text } of await Promise.all(all)) {
      expect([isError, text]).toEqual([true, expect.stringContaining('中断された')]);
    }
    await vi.waitFor(() => expect(drawings(folderOf(chat))).toEqual([]));
    await settle();
    expect(codex.runs).toHaveLength(1);
    expect(codex.run.isStopped).toBe(true);
    expect(pictures(chat)).toEqual([]);
  });

  it('作っている途中で引き継ぎを予約しても、作り終えて応答が終わってから移る', async () => {
    const chat = open();
    codex.items = [];
    const answer = draw();
    await sent();
    expect(chat.handoff.reserve()).toBeUndefined();
    await settle();
    expect(codex.run.isStopped).toBe(false);
    codex.item(done());
    expect((await answer).isError).toBe(false);
    claude.emit({ type: 'end', interrupted: false });
    await vi.waitFor(() => expect(claude.starts).toHaveLength(2));
    const opening = claude.sent.findLast((each) => each.type === 'send')?.text;
    expect(opening).toContain(pictures(chat)[0]?.path);
    expect(drawings(folderOf(chat))).toEqual([]);
  });
});

it.each([
  ['手放した', (chat: Conversation) => chat.halt()],
  ['閉じた', (chat: Conversation) => void hub.close(chat.info.id)],
])('応答の途中で%sときも、CLIが溜めていた画像を出す', (_, stop) => {
  const chat = open();
  const path = join(cwd, 'a.png');
  writeFileSync(path, picture());
  claude.onBeforeStop = () => claude.emit({ type: 'image', id: 'i1', source: { path } });
  stop(chat);
  expect(pictures(chat)).toHaveLength(1);
});

it('読める場所を絞れないCodexには、頼まない', async () => {
  open();
  codex.replies = { 'thread/start': { thread: { id: 'th1' }, activePermissionProfile: null } };
  const { isError, text } = await draw();
  expect([isError, text]).toEqual([true, expect.stringContaining('絞れなかった')]);
  expect(codex.run.calls.map(({ method }) => method)).not.toContain('turn/start');
});
