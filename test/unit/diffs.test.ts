/** 許可の前の差分と会話の全変更を、会話と画面につなぐ所。 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { Conversation } from '../../src/core/conversation';
import type { Edit } from '../../src/core/edits';
import { takeBase, type Base } from '../../src/core/snapshot';
import { ConversationStore } from '../../src/core/store';
import { startApp } from '../../src/host/app';
import { RECONCILE_MS } from '../../src/host/hub';
import type { ToChat } from '../../src/shared/model';
import * as mock from '../mocks/vscode';
import { FakeProvider, itemsOf, temporaryDir } from './helpers';

let work: string;
let cli: FakeProvider;
beforeEach(() => {
  work = temporaryDir();
  cli = new FakeProvider();
});
const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 0));
const toNew = (path: string): Edit[] => [{ path, change: { kind: 'write', content: 'new\n' } }];

describe('会話とのつなぎ', () => {
  const BASE: Base = { root: '/r', commit: 'c', at: '2026-01-01T00:00:00.000Z' };
  let store: ConversationStore;
  let taken: { isLate: boolean; done(base: Base): void }[];
  beforeEach(() => {
    store = new ConversationStore(temporaryDir());
    taken = [];
  });
  function begin(): Conversation {
    const silent = { onChange: () => undefined, onPlan: () => undefined };
    const wait = (_cwd: string, _id: string, isLate: boolean): Promise<Base> =>
      new Promise((done) => taken.push({ isLate, done }));
    const options = { store, provider: cli, owner: 'a', ...silent, takeBase: wait };
    const chat = Conversation.create({ cli: 'claude', cwd: work }, options);
    chat.send('1つ目', 'default');
    return chat;
  }

  it('控えを取り終えてから、最初の発言を渡す。2つ目からは取らない', async () => {
    const chat = begin();
    expect(chat.status).toBe('running');
    expect(cli.sent).toEqual([]);
    taken[0]?.done(BASE);
    await settle();
    expect(cli.sent).toHaveLength(1);
    expect(store.readMeta(chat.info.id)?.base).toEqual(BASE);
    cli.emit({ type: 'end', interrupted: false });
    chat.send('2つ目', 'default');
    expect(cli.sent).toHaveLength(2);
    expect(taken.map(({ isLate }) => isLate)).toEqual([false]);
  });

  it('控えを取る間に中断すると、CLIへ渡さず、発言を失わせない', async () => {
    const chat = begin();
    chat.interrupt();
    expect(chat.status).toBe('idle');
    taken[0]?.done(BASE);
    await settle();
    expect(cli.sent).toEqual([]);
    expect(JSON.stringify([chat.allItems, chat.queue])).toContain('1つ目');
  });

  it('許可の要求の前と後を、許可する前に残す。残せなければ理由を出す', async () => {
    const path = join(work, 'a.txt');
    writeFileSync(path, 'old\n');
    const chat = begin();
    taken[0]?.done(BASE);
    await settle();
    const ask = { type: 'permission', title: 'Write', detail: '', edits: toNew('a.txt') } as const;
    cli.emit({ ...ask, requestId: 'r1' });
    writeFileSync(path, '後から変わった\n');
    const [item] = itemsOf(chat.allItems, 'permission');
    expect(item?.files).toEqual([{ name: 'a.txt' }]);
    const kept = store.edits.read(chat.info.id, item?.id ?? '', 0);
    expect(kept).toEqual({ path, before: 'old\n', after: 'new\n' });
    vi.spyOn(store.edits, 'write').mockImplementation(() => {
      throw new Error('空きが無い');
    });
    cli.emit({ ...ask, requestId: 'r2' });
    const last = itemsOf(chat.allItems, 'permission').at(-1);
    expect(last?.files).toEqual([{ name: 'a.txt', problem: '残せなかった: 空きが無い' }]);
  });
});

describe('画面から開く', () => {
  let storage: string;
  const opened = () => vi.mocked(vscode.commands.executeCommand).mock.calls;
  function run(command: string): void {
    const { calls } = vi.mocked(vscode.commands.registerCommand).mock;
    calls.findLast(([name]) => name === command)?.[1]();
  }
  function panel(): mock.FakePanel {
    const found = mock.panels.at(-1);
    if (found === undefined) throw new Error('タブが無い');
    return found;
  }
  beforeEach(async () => {
    vi.clearAllMocks();
    // OSの見張りの知らせを待たず、定期の照合で「いま」を新しくする
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => void vi.useRealTimers());
    mock.panels.length = 0;
    mock.workspace.workspaceFolders = [{ uri: mock.Uri.file(work) }];
    storage = temporaryDir();
    execFileSync('git', ['init', '-q'], { cwd: work });
    writeFileSync(join(work, 'a.txt'), 'old\n');
    const subscriptions: { dispose(): unknown }[] = [];
    onTestFinished(() => subscriptions.forEach((s) => s.dispose()));
    const uris = { extensionUri: mock.Uri.file('/ext'), globalStorageUri: mock.Uri.file(storage) };
    const context = { ...uris, subscriptions } as unknown as vscode.ExtensionContext;
    startApp(context, new Map([['claude', cli]]), takeBase);
    run('agentSessions.newChat');
    panel().receive({ type: 'ready' });
    panel().receive({ type: 'send', text: '直して', cli: 'claude', mode: 'default', choice: {} });
    await vi.waitFor(() => expect(cli.sent).toHaveLength(1));
  });

  const last = <K extends ToChat['type']>(type: K) =>
    (panel().posted as ToChat[]).findLast(
      (m): m is Extract<ToChat, { type: K }> => m.type === type,
    );
  function textOf(uri: unknown): Promise<string> {
    const { calls } = vi.mocked(vscode.workspace.registerTextDocumentContentProvider).mock;
    const [, provider] = calls.at(-1) ?? [];
    return (
      provider as unknown as { provideTextDocumentContent(uri: unknown): Promise<string> }
    ).provideTextDocumentContent(uri);
  }
  /** ファイルを書く許可を求め、その項目の番号を返す。 */
  function askEdit(path: string): string {
    const ask = { type: 'permission', title: 'Write', detail: '' } as const;
    cli.emit({ ...ask, requestId: path, edits: toNew(path) });
    const root = join(storage, 'v2');
    const [id = ''] = readdirSync(join(root, 'conversations'));
    const items = new ConversationStore(root).readItems(id);
    return itemsOf(items, 'permission').at(-1)?.id ?? '';
  }

  it('許可の要求の前と後を開く。出せなければ理由を出す', async () => {
    panel().receive({ type: 'openEdit', itemId: askEdit('a.txt'), index: 0 });
    await settle();
    const [command, before, after] = opened().at(-1) ?? [];
    expect(command).toBe('vscode.diff');
    expect([await textOf(before), await textOf(after)]).toEqual(['old\n', 'new\n']);
    writeFileSync(join(work, 'b.bin'), Buffer.from([0]));
    panel().receive({ type: 'openEdit', itemId: askEdit('b.bin'), index: 0 });
    await settle();
    expect(last('refused')?.text).toContain('文字のファイルではない');
    expect(opened()).toHaveLength(1);
  });

  it('「いま」からも、許可の要求の前と後を開ける', async () => {
    const itemId = askEdit('a.txt');
    vi.advanceTimersByTime(RECONCILE_MS);
    run('agentSessions.openNow');
    panel().receive({ type: 'ready' });
    type Shown = { type: string; view?: { card?: { row: { key: string } } } };
    const key = () =>
      (panel().posted as Shown[]).findLast((m) => m.view?.card)?.view?.card?.row.key;
    await vi.waitFor(() => expect(key()).toBeDefined());
    panel().receive({ type: 'openEdit', key: key(), itemId, index: 0 });
    await settle();
    expect(opened().at(-1)?.[0]).toBe('vscode.diff');
  });

  it('全変更を読み、1つでも全部でも開ける。一覧に無いパスは開かない', async () => {
    writeFileSync(join(work, 'a.txt'), 'new\n');
    writeFileSync(join(work, 'b.txt'), 'b\n');
    panel().receive({ type: 'changes' });
    await vi.waitFor(() => expect(last('changes')?.changes?.files).toHaveLength(2));
    panel().receive({ type: 'openChange', path: '/etc/hostname' });
    await settle();
    expect(opened()).toHaveLength(0);
    const [a = '', b = ''] = (last('changes')?.changes?.files ?? []).map(({ path }) => path);
    panel().receive({ type: 'openChange', path: a });
    await settle();
    const [command, before, after] = opened().at(-1) ?? [];
    expect(command).toBe('vscode.diff');
    expect(await textOf(before)).toBe('old\n');
    expect(after).toEqual(mock.Uri.file(a));
    panel().receive({ type: 'openChange' });
    await settle();
    const [all, , rows] = opened().at(-1) ?? [];
    expect(all).toBe('vscode.changes');
    const [uriA, uriB] = [mock.Uri.file(a), mock.Uri.file(b)];
    expect(rows).toEqual([
      [uriA, before, uriA],
      [uriB, undefined, uriB],
    ]);
  });

  it('変更を読めなければ、0件にせず理由を出す', async () => {
    rmSync(join(work, '.git'), { recursive: true });
    panel().receive({ type: 'changes' });
    await vi.waitFor(() => expect(last('changes')?.problem).toBeDefined());
    expect(last('changes')).not.toHaveProperty('changes');
  });
});

it('製品の入口は、控えを取る形で組み立てる', () => {
  const entry = readFileSync(join(process.cwd(), 'src/extension.ts'), 'utf8');
  expect(entry).toMatch(/startApp\(.*, takeBase\)/);
});
