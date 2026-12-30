import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Conversation, INTERRUPT_MS } from '../../src/core/conversation';
import { ToolServer } from '../../src/core/peers/server';
import { createTools } from '../../src/core/peers/tools';
import { forgottenPlan } from '../../src/core/plan/forgotten';
import { SETTLE_MS } from '../../src/core/plan/freeze';
import { takeBase } from '../../src/core/snapshot';
import { ConversationStore } from '../../src/core/store';
import { findDocument } from '../../src/core/viewer/document';
import type { Item, Mode } from '../../src/shared/model';
import { FAKE_KEY, FakeProvider, itemsOf, temporaryDir } from './helpers';

const PLAN = '# 名前を直す\n\n## 結論\nAをBに変える。\n\n## 進め方\n1. a.txtを直す\n2. 確かめる';
const ASKED = '## 計画\n- a.txtを直す\n- 確かめる\n\nこの計画で進めてよいですか？';

let cwd: string;
let cli: FakeProvider;
let chat: Conversation;
let store: ConversationStore;
let opened: { id: string; path: string }[];

function start(isGit = false): void {
  cwd = temporaryDir();
  if (isGit) execFileSync('git', ['init', '-q'], { cwd });
  writeFileSync(join(cwd, 'a.txt'), 'before\n');
  cli = new FakeProvider('claude');
  opened = [];
  store = new ConversationStore(temporaryDir());
  const server = new ToolServer();
  chat = Conversation.create(
    { cli: 'claude', cwd },
    {
      ...{ store, provider: cli, owner: 'a', onChange: () => undefined, onPlan: () => undefined },
      ...(isGit ? { takeBase } : {}),
      makeTools: (speaker) =>
        createTools(speaker, {
          ...{ store, server, blocked: () => undefined },
          catalog: () => Promise.resolve({ models: [] }),
          openDocument: (id, path) => void opened.push({ id, path }),
        }),
    },
  );
  onTestFinished(() => {
    chat.dispose();
    server.dispose();
  });
}
async function call(name: string, args: Record<string, unknown>): Promise<string> {
  const params = { name, arguments: args };
  const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params };
  const said = (await cli.starts.at(-1)?.tools?.handle(message)) as {
    result: { content: { text: string }[]; isError?: boolean };
  };
  return `${said.result.isError === true ? '断った: ' : ''}${said.result.content[0]?.text ?? ''}`;
}
const ask = (plan = PLAN): Promise<string> => call('request_plan_approval', { plan });
const begin = (mode: Mode = 'edit'): void => void chat.send('名前を直して', mode);
const end = (interrupted = true): void => cli.emit({ type: 'end', interrupted });
const plan = () => itemsOf(chat.allItems, 'plan').at(-1);
const decide = (approve: boolean, comment = ''): void =>
  void chat.answer(plan()?.id ?? '', { kind: 'plan', approve, comment });
const sends = () => cli.sent.filter((sent) => sent.type === 'send');
const notices = (): string =>
  itemsOf(chat.allItems, 'notice')
    .map(({ text }) => text)
    .join('\n');
const settled = (): Promise<unknown> => vi.advanceTimersByTimeAsync(SETTLE_MS);

describe('ふつうの会話での計画の承認', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    start();
  });
  afterEach(() => void vi.useRealTimers());

  it('計画にして変更を止め、止まったと確かめてから、承認を前の権限で1回だけ送る', async () => {
    begin();
    expect(await ask()).toContain('受け付けた');
    expect(cli.freezes).toBe(1);
    expect(plan()).toMatchObject({ state: 'waiting', version: 1, title: '名前を直す' });
    // 応答が止まる前に決めても、前の作業と混ぜない
    decide(true);
    chat.poll();
    expect(sends()).toHaveLength(1);
    end();
    chat.poll();
    expect(sends(), '止まったと確かめる前に送った').toHaveLength(1);
    await settled();
    chat.poll();
    expect(sends()).toHaveLength(2);
    expect(sends()[1]).toMatchObject({ mode: 'edit', text: expect.stringContaining('承認する') });
    expect(notices()).not.toContain('中断した');
  });

  it('差し戻すと、計画モードで出し直させる', async () => {
    begin();
    await ask();
    end();
    await settled();
    decide(false, '手順を分けて');
    expect(sends()[1]).toMatchObject({
      mode: 'plan',
      text: expect.stringContaining('手順を分けて'),
    });
  });

  it('積んだ指示は、決定と、その応答の後に送る', async () => {
    begin();
    chat.send('次の指示', 'edit');
    await ask();
    end();
    await settled();
    chat.poll();
    expect(sends()).toHaveLength(1);
    decide(true);
    expect(sends()).toHaveLength(2);
    end(false);
    expect(sends()[2]).toMatchObject({ text: expect.stringContaining('次の指示') });
  });

  it('待っていた許可は閉じる。計画モードと、空の計画は断る', async () => {
    begin('plan');
    expect(await ask()).toContain('断った: 計画モードの間は使えない');
    expect(cli.freezes).toBe(0);
    start();
    begin();
    cli.emit({ type: 'permission', requestId: 'p', title: 'Bash', detail: 'rm a.txt' });
    expect(await ask('  ')).toContain('断った');
    await ask();
    expect(itemsOf(chat.allItems, 'permission')[0]?.state).toBe('expired');
  });

  it('応答が終わらなければ、CLIごと止める', async () => {
    begin();
    await ask();
    await vi.advanceTimersByTimeAsync(INTERRUPT_MS);
    expect(cli.stops).toBe(1);
    await settled();
    decide(true);
    expect(sends()).toHaveLength(2);
    expect(cli.starts).toHaveLength(2);
  });

  it('止めた後に始まった道具が動いたら、CLIを止めて知らせる。前から動いていた物では止めない', async () => {
    begin();
    cli.emit({ type: 'tool', id: 'old', title: 'npm test', status: 'running' });
    await ask();
    cli.emit({ type: 'tool', id: 'old', title: 'npm test', status: 'done' });
    expect(cli.stops).toBe(0);
    cli.emit({ type: 'tool', id: 'new', title: 'Write: a.txt', status: 'done' });
    expect(cli.stops).toBe(1);
    expect(notices()).toContain('待つ間に動いた操作がある');
    expect(plan()?.state).toBe('waiting');
  });

  it('ツールを呼び忘れて本文で承認を求めたら、本文を計画にする。認証情報は伏せる', async () => {
    begin();
    cli.emit({ type: 'text', id: 't', text: `${ASKED}\n${FAKE_KEY}`, part: 'full' });
    end(false);
    expect(plan()).toMatchObject({ state: 'waiting' });
    expect(cli.freezes).toBe(1);
    expect(JSON.stringify(store.readPlan(chat.info.id, 1))).not.toContain(FAKE_KEY);
    await settled();
    decide(true);
    expect(sends()).toHaveLength(2);
  });
});

it(
  '計画より前に変わったファイルを、コマンドの分も含めて知らせる',
  { timeout: 20_000 },
  async () => {
    start(true);
    writeFileSync(join(cwd, 'old.txt'), 'old\n');
    begin();
    await vi.waitFor(() => expect(sends()).toHaveLength(1), 5_000);
    writeFileSync(join(cwd, 'a.txt'), 'after\n');
    cli.emit({ type: 'text', id: 't', text: ASKED, part: 'full' });
    end(false);
    await vi.waitFor(() => expect(notices()).toContain('変わったファイル: a.txt'), 5_000);
    expect(notices()).not.toContain('old.txt');
  },
);

describe('本文の計画の見分け', () => {
  const said = (...texts: string[]): Item[] =>
    texts.map((text, at) => ({ id: String(at), kind: 'text', text, done: true }));
  it.each([
    ['見出しと手順がある', [ASKED]],
    ['言い換え', ['方針:\n1. 直す\n2. 試す\n\nこの方針で着手しても問題ないでしょうか']],
    ['承認を待つ', ['## 進め方\n1. 直す\n2. 試す\n\n承認をお待ちします。']],
    [
      '承認を求める文が分かれている',
      ['## 実装計画\n- 直す\n- 試す', 'この内容で進めていいですか？'],
    ],
    ['英語', ['## Plan\n1. Fix\n2. Test\n\nShall I proceed?']],
  ])('計画とみなす: %s', (_, texts) =>
    expect(forgottenPlan(said(...texts))).toBe(texts.join('\n\n')),
  );
  it.each([
    [
      '承認の後の報告で、依頼の言葉を引いた',
      [
        '計画どおりに直した。\n\n- a.txt: 「承認を待たずに」の指示だったが、計画の承認の後に作った。\n- 裏の作業: 再開していない。',
      ],
    ],
    [
      '前の承認に触れた',
      ['## 計画との差\n- 直した\n- 試した\n\n承認を求めた計画から変えた所は無い。'],
    ],
    ['手順が無い', ['この計画で進めてよいですか？']],
    ['終わった報告', ['## 計画との差\n- 直した\n- 試した\n\n承認された計画のとおりに終えた。']],
    ['計画の話ではない', ['変えた所:\n- a.txt\n- b.txt\n\nコミットしてよいですか？']],
    ['途中で触れただけ', [`${ASKED}\n\n答えを受けて直した。\n全部通った。\n残りは無い。`]],
  ])('計画とみなさない: %s', (_, texts) => expect(forgottenPlan(said(...texts))).toBeUndefined());
});

describe('AIが開く資料', () => {
  it('作業場の中の資料を、作った会話の物として開く', async () => {
    start();
    mkdirSync(join(cwd, 'out'));
    writeFileSync(join(cwd, 'out/report.html'), '<p>結果</p>');
    begin();
    expect(await call('open_document', { path: 'out/report.html' })).toContain('開いた');
    expect(opened).toEqual([{ id: chat.info.id, path: join(cwd, 'out/report.html') }]);
    expect(await call('open_document', { path: 'out/none.html' })).toContain('断った');
    expect(opened).toHaveLength(1);
  });
  it('作業場と一時フォルダーの外、リンクの先が外、HTMLでない物は断る', () => {
    const work = temporaryDir();
    const outside = mkdtempSync(join(homedir(), '.cache', 'as-outside-'));
    onTestFinished(() => rmSync(outside, { recursive: true }));
    writeFileSync(join(outside, 'x.html'), 'x');
    symlinkSync(join(outside, 'x.html'), join(work, 'link.html'));
    writeFileSync(join(work, 'a.txt'), 'a');
    mkdirSync(join(work, 'dir.html'));
    utimesSync(join(work, 'a.txt'), 1, 1);
    const refused = [join(outside, 'x.html'), 'link.html', 'a.txt', 'dir.html', ''];
    for (const path of refused) expect(findDocument(path, work), path).toHaveProperty('refusal');
  });
});
