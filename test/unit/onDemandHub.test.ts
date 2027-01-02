import { spawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { AgentStart, ServerLink } from '../../src/core/agent';
import { REST_MS, type Conversation } from '../../src/core/conversation';
import { OldRecords } from '../../src/core/lineage/old';
import { RELAUNCHED } from '../../src/core/onDemand/link';
import type { OnDemandServer } from '../../src/core/onDemand/servers';
import { ConversationStore } from '../../src/core/store';
import { ConversationHub } from '../../src/host/hub';
import { FakeMcp } from '../fakeMcp';
import { FakeProvider, itemsOf, temporaryDir } from './helpers';

// 本物のプロセスを動かす
vi.setConfig({ testTimeout: 20_000 });

let root: string;
let cwd: string;
let fake: FakeMcp;
let cli: FakeProvider;
let servers: OnDemandServer[];
beforeEach(() => {
  [root, cwd] = [temporaryDir(), temporaryDir()];
  fake = new FakeMcp(temporaryDir());
  cli = new FakeProvider();
  servers = [{ name: 'fake', env: {}, ...fake.entry() }];
  onTestFinished(() => {
    for (const pid of fake.alive) process.kill(pid, 'SIGKILL');
  });
});

function window(provider = cli): ConversationHub {
  const hub = new ConversationHub(new ConversationStore(root), new Map([['claude', provider]]), {
    onReveal: () => undefined,
    onUndelivered: () => undefined,
    openDocument: () => undefined,
    old: new OldRecords(join(root, 'old')),
    onDemandServers: () => servers,
  });
  onTestFinished(() => hub.dispose());
  return hub;
}
function talked(hub: ConversationHub): Conversation {
  const chat = hub.create('claude', cwd);
  chat.send('頼む', 'edit');
  cli.emit({ type: 'text', id: 't', text: '次は測る。', part: 'full' });
  cli.emit({ type: 'end', interrupted: false });
  return chat;
}
const given = (): ServerLink => {
  const link = cli.starts.at(-1)?.servers;
  if (link === undefined) throw new Error('サーバーが渡っていない');
  return link;
};
const use = async (name: string, link = given()): Promise<string[]> => {
  const params = { name, arguments: {} };
  const answer = await link.handle('fake', { id: 1, method: 'tools/call', params });
  const { content = [] } = (answer?.['result'] ?? {}) as { content?: { text: string }[] };
  return content.map(({ text }) => text);
};
const until = async (isDone: () => boolean): Promise<void> => {
  for (const limit = Date.now() + 8_000; !isDone();) {
    if (Date.now() > limit) throw new Error('待っても起きない');
    await new Promise((done) => setTimeout(done, 20));
  }
};
const noneLeft = (): Promise<void> => until(() => fake.alive.length === 0);

describe('会話に渡す都度起動のMCPサーバー', () => {
  it('使わない会話では本体を起動せず、呼んだ会話だけに1つずつ起動する', async () => {
    const hub = window();
    talked(hub);
    expect(given().names).toEqual(['fake']);
    const first = given();
    talked(hub);
    expect(fake.starts).toEqual([]);
    expect(await use('count_calls')).toEqual(['calls: 1']);
    expect(await use('count_calls', first)).toEqual(['calls: 1']);
    expect(fake.alive).toHaveLength(2);
  });

  it('設定が空なら渡さず、変えた設定は、次にCLIを起動するときから効く', async () => {
    const all = servers;
    servers = [];
    const chat = talked(window());
    expect(cli.starts[0]).not.toHaveProperty('servers');
    servers = all;
    chat.send('続けて', 'edit');
    expect(cli.starts).toHaveLength(1);
    chat.halt();
    chat.send('続けて', 'edit');
    expect(given().names).toEqual(['fake']);
    servers = [];
    expect(await use('count_calls')).toEqual(['calls: 1']);
  });

  it('HTTPの受け口は、会話間のツールと同じ所に開く', async () => {
    talked(window());
    const tools = await (cli.starts[0] as Required<AgentStart>).tools.endpoint();
    const { url, token } = await given().endpoint('fake');
    expect([url, token]).toEqual([`${tools.url}/fake`, tools.token]);
    const post = (to: string) =>
      fetch(to, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }).then((response) => response.text());
    expect(await post(url)).toContain('count_calls');
    expect(await post(tools.url)).toContain('list_sessions');
  });

  it('30分使わずにCLIを止めると、本体も止める。続けると起動し直し、そう伝える', async () => {
    const chat = talked(window());
    await use('spawn_child');
    expect(fake.alive).toHaveLength(2);
    const { now } = Date;
    Date.now = () => now() + REST_MS;
    try {
      chat.poll();
    } finally {
      Date.now = now;
    }
    expect(cli.stops).toBe(1);
    await noneLeft();
    chat.send('続けて', 'edit');
    expect(await use('count_calls')).toEqual([RELAUNCHED, 'calls: 1']);
  });

  it('ウィンドウを開き直しても、同じ会話なら、前の状態が無いと伝える', async () => {
    const hub = window();
    const { id } = talked(hub).info;
    await use('count_calls');
    hub.dispose();
    await noneLeft();
    const again = window().open(id);
    again?.send('続けて', 'edit');
    expect(await use('count_calls')).toEqual([RELAUNCHED, 'calls: 1']);
    // 新しい会話には、前の状態が無い
    talked(window());
    expect(await use('count_calls')).toEqual(['calls: 1']);
  });

  it.each([
    ['会話を閉じる', (hub: ConversationHub, chat: Conversation) => hub.close(chat.info.id)],
    ['作業を止める', (_: ConversationHub, chat: Conversation) => chat.halt()],
    ['CLIが落ちる', () => cli.emit({ type: 'failure', message: '落ちた', fatal: true })],
    ['拡張機能を終える', (hub: ConversationHub) => hub.dispose()],
  ])('%sと、本体を止める', async (_, end) => {
    const hub = window();
    const chat = talked(hub);
    await use('count_calls');
    expect(fake.alive).toHaveLength(1);
    end(hub, chat);
    await noneLeft();
  });

  it('引き継ぎでは、前の会話の本体と子孫がいなくなってから、引き継ぎ先を始める', async () => {
    const chat = talked(window());
    await use('spawn_child');
    expect(fake.alive).toHaveLength(2);
    const seen: number[][] = [];
    const start = cli.start.bind(cli);
    cli.start = (options) => {
      seen.push(fake.alive);
      return start(options);
    };
    expect(chat.handoff.reserve()).toBeUndefined();
    await until(() => cli.starts.length === 2);
    expect(seen).toEqual([[]]);
    expect(await use('count_calls')).toEqual(['calls: 1']);
  });

  it('応答を中断すると、動いている呼び出しを取り消す', async () => {
    const chat = talked(window());
    chat.send('続けて', 'edit');
    const asked = use('slow');
    const isSeen = (method: string) => fake.messages.some((each) => each['method'] === method);
    await until(() => isSeen('tools/call'));
    chat.interrupt();
    expect(await asked).toEqual([]);
    await until(() => isSeen('notifications/cancelled'));
    // CLIごと止めて、やめさせたのではない
    expect([cli.stops, fake.alive.length]).toEqual([0, 1]);
  });

  it('一覧を取れないと、会話に1行で知らせる', async () => {
    servers = [{ name: 'fake', env: {}, ...fake.entry({ broken: 'no browser' }) }];
    const chat = talked(window());
    await given().handle('fake', { id: 1, method: 'tools/list' });
    const told = itemsOf(chat.allItems, 'notice').map(({ text }) => text);
    expect(told).toEqual([expect.stringMatching(/MCP「fake」.*no browser/)]);
  });

  it('サーバーのお知らせは、CLIを動かし直しても、同じ会話では1度だけ出す', () => {
    const chat = talked(window());
    given().tellOnce('登録がある');
    given().tellOnce('登録がある');
    chat.halt();
    chat.send('続けて', 'edit');
    given().tellOnce('登録がある');
    given().tellOnce('別の登録がある');
    const told = itemsOf(chat.allItems, 'notice').map(({ level, text }) => `${level}: ${text}`);
    expect(told).toEqual(['info: 登録がある', 'info: 別の登録がある']);
  });

  it('記録に書けないと、本体を起動したことを残せないと、画面に知らせる', async () => {
    const hub = window();
    const chat = talked(hub);
    const shown: string[] = [];
    hub.listen(chat.info.id, {
      onChange: (items) => shown.push(...itemsOf(items, 'notice').map(({ text }) => text)),
      onClose: () => undefined,
    });
    const link = given();
    rmSync(root, { recursive: true });
    writeFileSync(root, '');
    onTestFinished(() => rmSync(root));
    expect(await use('count_calls', link)).toEqual(['calls: 1']);
    await until(() => shown.length > 0);
    expect(shown).toEqual([expect.stringMatching(/MCP「fake」を起動したことを記録できない/)]);
  });
});

it('拡張機能が強く止められても、殻をはさんで起動した本体は、入力が閉じて終わる', async () => {
  const folder = temporaryDir();
  const outfile = join(folder, 'host.mjs');
  const shelled = JSON.stringify({ name: 'fake', env: {}, ...fake.shelled() });
  buildSync({
    stdin: {
      contents: `import { Body } from './src/core/onDemand/body';
        const body = new Body(${shelled}, { cwd: ${JSON.stringify(cwd)}, onLeave: () => undefined });
        void body.ready.then(() => process.stdout.write('ready'));`,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    ...{ outfile, bundle: true, format: 'esm', platform: 'node', logLevel: 'error' },
    banner: {
      js: "import { createRequire } from 'node:module';const require = createRequire(import.meta.url);",
    },
  });
  const host = spawn(process.execPath, [outfile], { stdio: ['ignore', 'pipe', 'inherit'] });
  onTestFinished(() => void host.kill('SIGKILL'));
  await new Promise((done) => host.stdout.once('data', done));
  expect(fake.alive).toHaveLength(1);
  host.kill('SIGKILL');
  await noneLeft();
});
