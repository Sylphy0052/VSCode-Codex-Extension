import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { Conversation, INTERRUPT_MS } from '../../src/core/conversation';
import { ConversationStore } from '../../src/core/store';
import {
  localTime,
  WorkLog,
  workLine,
  type WorkEntry,
  type WorkLine,
} from '../../src/core/workLog';
import { startApp } from '../../src/host/app';
import { workLogPlace } from '../../src/host/settings';
import type { CliId, ToChat } from '../../src/shared/model';
import * as mock from '../mocks/vscode';
import { FAKE_KEY, FakeProvider, itemsOf, temporaryDir } from './helpers';

const entry = (change: Partial<WorkEntry> = {}): WorkEntry => ({
  at: new Date('2027-01-02T03:04:05.678Z'),
  ...{ cli: 'claude', cwd: '/work', sessionRef: 's-1', kind: 'prompt', text: '頼む' },
  ...change,
});
const textOf = (change: Partial<WorkEntry>) => workLine(entry(change))?.text;
const edited = (...paths: string[]): Partial<WorkEntry> => ({ kind: 'result', text: '', paths });

describe('日報の記録の1行', () => {
  it.each([
    ['claude', 'claude-code'],
    ['codex', 'codex'],
    ['antigravity', 'antigravity'],
  ] as const)('%sの発言を、旧版と同じ欄にする', (cli, source) => {
    const line = workLine(entry({ cli, text: ' 1行目\n\n  2行目\t終わり ' }));
    expect(line).toEqual({
      ts: localTime(entry().at),
      ...{ source, cwd: '/work', text: '1行目 2行目 終わり' },
      ...{ ref: 'vscode', session_id: 's-1', kind: 'prompt' },
    });
  });

  it('時刻は、時差を付けたこのPCの時刻にする。日付もその時刻で変わる', () => {
    const late = new Date('2027-01-01T14:59:59.999Z');
    expect(localTime(late, -540)).toBe('2027-01-01T23:59:59+09:00');
    expect(localTime(new Date(late.getTime() + 1), -540)).toBe('2027-01-02T00:00:00+09:00');
    expect(localTime(late, 210)).toBe('2027-01-01T11:29:59-03:30');
    expect(localTime(late, 0)).toBe('2027-01-01T14:59:59+00:00');
  });

  it('切る所をまたぐ認証情報も、切る前に伏せる', () => {
    const before = 'あ'.repeat(190);
    const text = textOf({ text: `${before} ${FAKE_KEY}` });
    expect(text).toBe(`${before} [伏せた認証情報]`.slice(0, 200));
  });

  it('200字で切り、絵文字の半分は残さない', () => {
    expect(textOf({ text: 'あ'.repeat(200) })).toHaveLength(200);
    expect(textOf({ text: 'あ'.repeat(201) })).toHaveLength(200);
    expect(textOf({ text: `${'あ'.repeat(199)}😀` })).toBe('あ'.repeat(199));
  });

  it('変えたファイルを、作業場所からの相対で5件まで付ける', () => {
    expect(textOf({ ...edited('/work/src/a.ts', 'b.ts', '/work/b.ts'), text: '直した' })).toBe(
      '直した [edit: src/a.ts, b.ts]',
    );
    const many = ['1', '2', '3', '4', '5'].map((name) => `/work/${name}`);
    expect(textOf(edited(...many))).toBe('[edit: 1, 2, 3, 4, 5]');
    expect(textOf(edited(...many, '/work/6', '/work/7'))).toBe('[edit: 1, 2, 3, 4, 5 +2]');
  });

  it('付けた長さも含めて200字にし、本文の側を削る', () => {
    const text = textOf({ ...edited('/work/a.ts'), text: 'い'.repeat(300) });
    expect(text).toBe(`${'い'.repeat(187)} [edit: a.ts]`);
    expect(textOf(edited(`/work/${'x'.repeat(300)}`))).toHaveLength(200);
  });

  it('ファイルの名前も伏せる', () => {
    expect(textOf(edited(`/work/${FAKE_KEY}.txt`))).toBe('[edit: [伏せた認証情報].txt]');
  });

  it('本文も変えたファイルも無ければ、書かない', () => {
    expect(workLine(entry({ text: ' \n ' }))).toBeUndefined();
    expect(workLine(entry({ ...edited(), text: '' }))).toBeUndefined();
  });
});

const lineOf = (text: string, ts = '2027-01-02T00:00:00+09:00'): WorkLine => ({
  ...{ ts, source: 'codex', cwd: '/work', text, ref: 'vscode', session_id: 's', kind: 'prompt' },
});
const read = (folder: string, day: string): string[] =>
  readFileSync(join(folder, `${day}.jsonl`), 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => (JSON.parse(line) as WorkLine).text);

describe('日報の記録のファイル', () => {
  it('無いフォルダーを作り、発言した日のファイルへ、前の行を残して順に足す', async () => {
    const folder = join(temporaryDir(), 'deep', 'log');
    const warn = vi.fn();
    const log = new WorkLog(() => ({ folder }), warn);
    log.add(lineOf('前の日', '2027-01-01T23:59:59+09:00'));
    for (const text of ['a', 'b', 'c']) log.add(lineOf(text));
    await log.settled();
    expect(read(folder, '2027-01-01')).toEqual(['前の日']);
    expect(read(folder, '2027-01-02')).toEqual(['a', 'b', 'c']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('設定を書くたびに読む', async () => {
    const root = temporaryDir();
    let place: { folder?: string } = {};
    const log = new WorkLog(() => place, vi.fn());
    log.add(lineOf('オフ'));
    await log.settled();
    expect(readdirSync(root)).toEqual([]);
    place = { folder: root };
    log.add(lineOf('オン'));
    await log.settled();
    expect(read(root, '2027-01-02')).toEqual(['オン']);
  });

  it('書けなければ1回だけ知らせ、書けるようになれば続ける', async () => {
    const root = temporaryDir();
    writeFileSync(join(root, 'file'), '');
    let place: { folder?: string; problem?: string } = { folder: join(root, 'file') };
    const warn = vi.fn();
    const log = new WorkLog(() => place, warn);
    log.add(lineOf('a'));
    log.add(lineOf('b'));
    await log.settled();
    place = { problem: '相対の場所' };
    log.add(lineOf('c'));
    await log.settled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EEXIST'));
    place = { folder: root };
    log.add(lineOf('d'));
    await log.settled();
    expect(read(root, '2027-01-02')).toEqual(['d']);
  });
});

describe('日報の記録の設定', () => {
  beforeEach(() => {
    mock.settings.clear();
    vi.stubEnv('DAILY_BUFFER_DIR', undefined);
    onTestFinished(() => {
      mock.settings.clear();
      vi.unstubAllEnvs();
    });
  });
  const oldOn = (dir?: string): void => {
    mock.settings.set('agent.activityLog.enabled', true);
    if (dir !== undefined) mock.settings.set('agent.activityLog.dir', dir);
  };

  it('何も書いていなければ、書かない', () => {
    mock.settings.set('agent.activityLog.dir', '/old');
    expect(workLogPlace()).toEqual({});
  });

  it('新しい設定を書けば、旧版の設定より先に使う', () => {
    oldOn('/old');
    mock.settings.set('workLogFolder', ' /new ');
    expect(workLogPlace()).toEqual({ folder: '/new' });
    mock.settings.set('workLogFolder', '~/log');
    expect(workLogPlace()).toEqual({ folder: join(homedir(), 'log') });
  });

  it('新しい設定を空と書けば、旧版でオンでも書かない', () => {
    oldOn('/old');
    mock.settings.set('workLogFolder', '');
    expect(workLogPlace()).toEqual({});
  });

  it('書いていない間は、旧版の場所、環境変数、旧版の既定の順に使う', () => {
    oldOn();
    expect(workLogPlace()).toEqual({ folder: join(homedir(), 'workspace/dairy/.buffer') });
    vi.stubEnv('DAILY_BUFFER_DIR', '/shared');
    expect(workLogPlace()).toEqual({ folder: '/shared' });
    oldOn('/old');
    expect(workLogPlace()).toEqual({ folder: '/old' });
  });

  it('相対の場所は使わず、どの設定かを知らせる', () => {
    oldOn('old/log');
    expect(workLogPlace()).toEqual({
      problem: expect.stringContaining('agent.activityLog.dir') as string,
    });
    mock.settings.set('workLogFolder', '~someone/log');
    expect(workLogPlace()).toEqual({
      problem: expect.stringContaining('agentSessions.workLogFolder') as string,
    });
  });

  it('開いたリポジトリの設定は使わない', () => {
    const theirs = { workspaceValue: '/evil', workspaceFolderValue: '/evil', defaultValue: '' };
    const settings = vi.spyOn(mock.workspace, 'getConfiguration').mockReturnValue({
      get: () => '/evil',
      inspect: (name: string) =>
        name === 'agent.activityLog.enabled' ? { workspaceValue: true } : theirs,
    } as never);
    onTestFinished(() => settings.mockRestore());
    expect(workLogPlace()).toEqual({});
  });
});

describe('会話から日報へ書く物', () => {
  let root: string;
  let cli: FakeProvider;
  let lines: WorkLine[];
  beforeEach(() => {
    root = temporaryDir();
    cli = new FakeProvider();
    lines = [];
  });
  const options = (owner: string) => ({
    ...{ store: new ConversationStore(root), provider: cli, owner },
    onChange: () => undefined,
    onPlan: () => undefined,
    log: (line: WorkLine) => void lines.push(line),
  });
  const create = () => Conversation.create({ cli: 'claude', cwd: '/work' }, options('a'));
  const open = (chat: Conversation, owner: string): Conversation => {
    const opened = Conversation.load(chat.info.id, options(owner));
    if (opened === undefined) throw new Error('会話が無い');
    return opened;
  };
  const say = (text: string, id = text) => cli.emit({ type: 'text', id, part: 'full', text });
  const end = (interrupted = false) => cli.emit({ type: 'end', interrupted });
  const written = () => lines.map(({ kind, text }) => `${kind}: ${text}`);
  const prompts = () => lines.filter(({ kind }) => kind === 'prompt').map(({ text }) => text);
  const useClock = (): void => {
    vi.useFakeTimers({ now: new Date('2027-01-02T01:00:00Z') });
    onTestFinished(() => void vi.useRealTimers());
  };

  it('直に送った発言を、CLIが反応したときに、送った時刻で1回だけ書く', () => {
    useClock();
    const chat = create();
    const at = new Date();
    chat.send(`頼む ${FAKE_KEY}`, 'default');
    expect(lines).toEqual([]);
    vi.advanceTimersByTime(5_000);
    say('した');
    say('終えた');
    end();
    expect(written()).toEqual(['prompt: 頼む [伏せた認証情報]', 'result: 終えた']);
    expect(lines[0]).toMatchObject({ ts: localTime(at), session_id: 'session-1', cwd: '/work' });
    expect(lines[1]?.ts).toBe(localTime(new Date(at.getTime() + 5_000)));
  });

  it('待ち行列から送った指示を、1件ずつ、渡した後に書く', () => {
    const chat = create();
    chat.send('1つ目', 'default');
    chat.send('2つ目', 'default');
    say('1の答え');
    expect(prompts()).toEqual(['1つ目']);
    end();
    say('2の答え');
    end();
    expect(written()).toEqual([
      ...['prompt: 1つ目', 'result: 1の答え'],
      ...['prompt: 2つ目', 'result: 2の答え'],
    ]);
  });

  it('応答の途中へ伝えた発言を、読まれたときに書く。読まれなければ、送り直した1回だけを書く', () => {
    const chat = create();
    chat.send('始め', 'default');
    say('途中');
    chat.tell('読まれる', 'default');
    chat.tell('読まれない', 'default');
    const [read, unread] = cli.sent.flatMap((sent) => (sent.type === 'tell' ? [sent.id] : []));
    expect(prompts()).toEqual(['始め']);
    cli.emit({ type: 'told', id: read ?? '', isRead: true });
    cli.emit({ type: 'told', id: unread ?? '', isRead: false });
    expect(prompts()).toEqual(['始め', '読まれる']);
    end();
    say('続き');
    expect(prompts()).toEqual(['始め', '読まれる', '読まれない']);
  });

  it('ほかのウィンドウから届いた発言を、動かしているウィンドウだけが1回書く', () => {
    const owner = create();
    owner.send('始め', 'default');
    end();
    const other = open(owner, 'b');
    other.send('隣から', 'default');
    owner.poll();
    say('答え');
    other.tell('隣から途中へ', 'default');
    owner.poll();
    const told = cli.sent.findLast((sent) => sent.type === 'tell');
    cli.emit({ type: 'told', id: told?.type === 'tell' ? told.id : '', isRead: true });
    end();
    other.poll();
    expect(prompts()).toEqual(['始め', '隣から', '隣から途中へ']);
  });

  it('書いた直後に落ちた会話を開き直しても、同じ発言をもう書かない', () => {
    const chat = create();
    const { id } = chat.info;
    chat.send('1つ目', 'default');
    chat.send('2つ目', 'default');
    end();
    say('答え');
    end();
    chat.dispose();
    expect(prompts()).toEqual(['1つ目', '2つ目']);
    // 届いたと残した後、待ち行列の記録から消す前に落ちた形にする
    const sent = itemsOf(chat.allItems, 'user').find(({ text }) => text === '2つ目');
    const given = { id: sent?.id ?? '', text: '2つ目', mode: 'default', createdAt: '2027-01-02' };
    new ConversationStore(root).writeQueue(id, { entries: [], sending: [given] });
    open(chat, 'b').poll();
    expect(new ConversationStore(root).readQueue(id)).toMatchObject({ sending: [] });
    expect(prompts()).toEqual(['1つ目', '2つ目']);
  });

  it('届いたか分からない発言は書かず、利用者が届いたと決めたら、渡した時刻で書く', async () => {
    useClock();
    const chat = create();
    chat.send('1つ目', 'default');
    chat.send('2つ目', 'default');
    end();
    const at = new Date();
    vi.advanceTimersByTime(5_000);
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    expect(prompts()).toEqual(['1つ目']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(prompts()).toEqual(['1つ目']);
    const lost = itemsOf(chat.allItems, 'user').find(({ delivery }) => delivery === 'unknown');
    chat.redeliver(lost?.id ?? '', false);
    expect(prompts()).toEqual(['1つ目', '2つ目']);
    expect(lines.at(-1)?.ts).toBe(localTime(at));
  });

  it('引き継ぎの始めの文は書かず、その応答の終わりは書く', () => {
    const chat = create();
    const { id } = chat.info;
    const opening = { id: 'opening', text: '前の会話の続き', mode: 'default', isOpening: true };
    const entries = [{ ...opening, createdAt: new Date().toISOString() }];
    chat.dispose();
    new ConversationStore(root).writeQueue(id, { entries, sending: [], held: 'carried' });
    const heir = open(chat, 'b');
    heir.takeOver('opening', new Map());
    expect(cli.sent).toHaveLength(1);
    say('続けた');
    end();
    expect(written()).toEqual(['result: 続けた']);
  });

  it('ほかの会話から届いた文は書かず、その応答の終わりは書く', () => {
    const chat = create();
    const store = new ConversationStore(root);
    const from = { id: 'peer', title: '相手', cli: 'codex', cwd: '/peer' } as const;
    const createdAt = new Date().toISOString();
    store.requests.post(chat.info.id, {
      ...{ kind: 'message', id: 'letter', createdAt, text: '別の会話の文', expectReply: false },
      from,
    });
    chat.poll();
    chat.poll();
    expect(cli.sent).toHaveLength(1);
    say('受けた');
    end();
    expect(written()).toEqual(['result: 受けた']);
  });

  it('渡せなかった発言は書かない', () => {
    cli.failToStart = new Error('起動できない');
    const chat = create();
    chat.send('届かない', 'default');
    cli.failToStart = undefined;
    // 後から別の経路で届いた発言への反応を、渡せなかった発言の物とみなさない
    open(chat, 'b').send('届く', 'default');
    chat.poll();
    say('答え');
    expect(prompts()).toEqual(['届く']);
  });

  it('引き取られた後に持ち主へ戻っても、前の発言を、別の発言への反応で書かない', () => {
    const chat = create();
    const { id } = chat.info;
    const store = new ConversationStore(root);
    chat.send('引き取られる前', 'default');
    store.releaseOwner(id, 'a');
    store.claimOwner(id, 'b');
    chat.poll();
    expect(chat.isRemote).toBe(true);
    store.releaseOwner(id, 'b');
    chat.poll();
    expect(chat.isRemote).toBe(false);
    open(chat, 'c').send('戻った後', 'default');
    chat.poll();
    say('答え');
    expect(prompts()).toEqual(['戻った後']);
  });

  it('番号を待つ物は、引き取られて戻った後に番号が決まっても書く', () => {
    cli.hidesSession = true;
    const chat = create();
    const { id } = chat.info;
    const store = new ConversationStore(root);
    chat.send('1つ目', 'default');
    say('答え');
    end();
    store.releaseOwner(id, 'a');
    store.claimOwner(id, 'b');
    chat.poll();
    store.releaseOwner(id, 'b');
    chat.poll();
    cli.hidesSession = false;
    chat.send('2つ目', 'default');
    say('次の答え');
    expect(written()).toEqual(['prompt: 1つ目', 'result: 答え', 'prompt: 2つ目']);
  });

  it('CLIがまだ読んでいない発言は、応答が終わっても書かず、読まれたら書く', () => {
    const chat = create();
    cli.hasUnread = true;
    chat.send('後で読む', 'default');
    say('前の続き');
    end();
    expect(written()).toEqual(['result: 前の続き']);
    cli.hasUnread = false;
    say('答え');
    expect(written()).toEqual(['result: 前の続き', 'prompt: 後で読む']);
  });

  it('応答の途中で失敗しても、そこまでの本文と変えたファイルを1回だけ書く', () => {
    const chat = create();
    chat.send('頼む', 'default');
    cli.emit({ type: 'tool', id: 'a', title: 'Edit', status: 'done', paths: ['/work/a'] });
    cli.emit({ type: 'text', id: 't', part: 'delta', text: '途中まで' });
    cli.emit({ type: 'failure', message: '失敗', fatal: false });
    end(true);
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    expect(written()).toEqual(['prompt: 頼む', 'result: 途中まで [edit: a]']);
  });

  it('応答が終わった後の失敗と、起動の失敗では、応答の終わりを書かない', () => {
    const chat = create();
    chat.send('頼む', 'default');
    say('した');
    end();
    cli.emit({ type: 'failure', message: '落ちた', fatal: true });
    cli.failToStart = new Error('起動できない');
    chat.send('届かない', 'default');
    expect(written()).toEqual(['prompt: 頼む', 'result: した']);
  });

  it('読まれないまま戻った発言は、送り直したときに1回だけ書く', () => {
    const chat = create();
    cli.hasUnread = true;
    chat.send('戻る', 'default');
    chat.halt();
    expect(lines).toEqual([]);
    cli.hasUnread = false;
    chat.editQueue({ op: 'resume' });
    say('答え');
    expect(prompts()).toEqual(['戻る']);
  });

  it('計画への返事は、利用者が書いた指摘だけを書く', () => {
    const chat = create();
    chat.send('案を出す', 'plan');
    const plan = (requestId: string): string => {
      cli.emit({ type: 'plan', requestId, markdown: '# 案' });
      return itemsOf(chat.allItems, 'plan').at(-1)?.id ?? '';
    };
    plan('p1');
    chat.send('ここを直す', 'plan');
    const second = plan('p2');
    chat.answer(second, { kind: 'plan', approve: true, comment: '' });
    say('した');
    expect(prompts()).toEqual(['案を出す', 'ここを直す']);
  });

  it('会話の番号が決まるまで持ち、決まったら、元の時刻と順で書く', () => {
    useClock();
    cli.hidesSession = true;
    const chat = create();
    const at = new Date();
    chat.send('始め', 'default');
    say('答え');
    vi.advanceTimersByTime(3_000);
    end();
    expect(lines).toEqual([]);
    vi.advanceTimersByTime(60_000);
    cli.starts[0]?.onSession('決まった');
    expect(written()).toEqual(['prompt: 始め', 'result: 答え']);
    expect(lines.map(({ ts }) => ts)).toEqual(
      [0, 3_000].map((ms) => localTime(new Date(at.getTime() + ms))),
    );
    expect(lines.map(({ session_id: ref }) => ref)).toEqual(['決まった', '決まった']);
  });

  it('応答の終わりに、その応答で変え終えたファイルだけを付ける', () => {
    const chat = create();
    const tool = (id: string, status: 'running' | 'done' | 'failed') =>
      cli.emit({ type: 'tool', id, title: 'Edit', status, paths: [`/work/${id}`] });
    chat.send('1つ目', 'default');
    tool('a', 'done');
    say('直した');
    end();
    chat.send('2つ目', 'default');
    tool('b', 'done');
    tool('c', 'failed');
    tool('d', 'running');
    end(true);
    expect(written().filter((text) => text.startsWith('result'))).toEqual([
      'result: 直した [edit: a]',
      'result: [edit: b]',
    ]);
  });

  it('中断した応答も、本文があれば書く。無ければ発言だけを書く', () => {
    const chat = create();
    chat.send('1つ目', 'default');
    cli.emit({ type: 'text', id: 't', part: 'delta', text: '途中まで' });
    chat.interrupt();
    end(true);
    chat.send('2つ目', 'default');
    end(true);
    expect(written()).toEqual(['prompt: 1つ目', 'result: 途中まで', 'prompt: 2つ目']);
  });

  it('中断に応じないCLIを止めたときも、読まれた発言を1回だけ書く', () => {
    useClock();
    const chat = create();
    chat.send('頼む', 'default');
    chat.interrupt();
    expect(lines).toEqual([]);
    vi.advanceTimersByTime(INTERRUPT_MS);
    end(true);
    expect(written()).toEqual(['prompt: 頼む']);
  });
});

describe('画面からの日報の記録', () => {
  /** 拡張機能を起動し、新しい会話で1つ頼む。 */
  function ask(cli: FakeProvider): mock.FakePanel {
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
    startApp(context, new Map<CliId, FakeProvider>([['claude', cli]]));
    const calls = vi.mocked(vscode.commands.registerCommand).mock.calls;
    calls.findLast(([name]) => name === 'agentSessions.newChat')?.[1]();
    const panel = mock.panels.at(-1);
    if (panel === undefined) throw new Error('タブが無い');
    panel.receive({ type: 'ready' });
    panel.receive({ type: 'send', cli: 'claude', mode: 'default', text: '頼む', choice: {} });
    return panel;
  }
  beforeEach(() => {
    vi.clearAllMocks();
    mock.panels.length = 0;
    mock.settings.clear();
    onTestFinished(() => mock.settings.clear());
  });

  it('設定したフォルダーへ書く', async () => {
    const folder = temporaryDir();
    mock.settings.set('workLogFolder', folder);
    const cli = new FakeProvider();
    ask(cli);
    cli.emit({ type: 'text', id: 't', part: 'full', text: 'した' });
    cli.emit({ type: 'end', interrupted: false });
    await vi.waitFor(() => {
      const texts = readdirSync(folder).flatMap((name) => read(folder, name.slice(0, 10)));
      expect(texts).toEqual(['頼む', 'した']);
    });
  });

  it('書けなければ、会話を続けたまま、理由を1回だけ知らせる', async () => {
    mock.settings.set('workLogFolder', 'log');
    const cli = new FakeProvider();
    const panel = ask(cli);
    cli.emit({ type: 'text', id: 't', part: 'full', text: 'した' });
    cli.emit({ type: 'end', interrupted: false });
    const show = vi.mocked(vscode.window.showWarningMessage);
    await vi.waitFor(() => expect(show).toHaveBeenCalled());
    await new Promise((done) => setTimeout(done, 20));
    expect(show).toHaveBeenCalledTimes(1);
    expect(show.mock.calls[0]?.[0]).toMatch(/日報の記録を書けない.*相対の場所/);
    expect(JSON.stringify(panel.posted as ToChat[])).toContain('した');
  });
});
