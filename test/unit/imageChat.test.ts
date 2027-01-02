/** CLIが自分で作った画像を、会話の記録と画面に出す。 */
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { makeOpening } from '../../src/core/handoff/opening';
import { picturesIn } from '../../src/core/image/mentions';
import { voicesOf } from '../../src/core/lineage/chain';
import { ConversationStore } from '../../src/core/store';
import { startApp } from '../../src/host/app';
import type { ToChat } from '../../src/shared/model';
import * as mock from '../mocks/vscode';
import { FakeProvider, itemsOf, temporaryDir } from './helpers';
import { picture } from './imageLab';

let storage: string;
let cli: FakeProvider;
let panel: mock.FakePanel;
/** ウィンドウを開く。 */
let launch: () => void;

beforeEach(() => {
  vi.clearAllMocks();
  mock.panels.length = 0;
  mock.workspace.workspaceFolders = [{ uri: mock.Uri.file(temporaryDir()) }];
  [storage, cli] = [temporaryDir(), new FakeProvider('codex')];
  const subscriptions: { dispose(): unknown }[] = [];
  onTestFinished(() => subscriptions.forEach((each) => each.dispose()));
  const context = {
    extensionUri: vscode.Uri.file('/ext'),
    globalState: new mock.FakeMemento(),
    globalStorageUri: vscode.Uri.file(storage),
    subscriptions,
  };
  launch = () => startApp(context as unknown as vscode.ExtensionContext, new Map([['codex', cli]]));
  launch();
  const calls = vi.mocked(vscode.commands.registerCommand).mock.calls;
  calls.findLast(([name]) => name === 'agentSessions.newChat')?.[1]();
  const opened = mock.panels.at(-1);
  if (opened === undefined) throw new Error('タブが無い');
  panel = opened;
  panel.receive({ type: 'ready' });
  panel.receive({ type: 'send', text: '描いて', cli: 'codex', mode: 'default', choice: {} });
});

const store = () => new ConversationStore(join(storage, 'v2'));
const idOf = (): string => store().list().conversations[0]?.id ?? '';
const items = () => store().readItems(idOf());
const pictures = () => itemsOf(items(), 'image');
const told = <K extends ToChat['type']>(type: K) =>
  (panel.posted as ToChat[]).filter((m): m is Extract<ToChat, { type: K }> => m.type === type);
const made = (data = picture(), title = '青い丸'): void =>
  cli.emit({ type: 'image', id: 'i1', source: { data }, title });

describe('CLIが作った画像', () => {
  it('保存領域へ写して記録し、元のファイルが消えても読み直せる', () => {
    const path = join(temporaryDir(), 'a.png');
    writeFileSync(path, picture());
    cli.emit({ type: 'image', id: 'i1', source: { path }, title: '青い丸' });
    rmSync(path);
    const [item] = pictures();
    expect(item).toMatchObject({ kind: 'image', title: '青い丸' });
    expect(dirname(item?.path ?? '')).toBe(join(storage, 'v2/conversations', idOf(), 'generated'));
    expect(readFileSync(item?.path ?? '')).toEqual(picture());
  });

  it('同じ画像は、もう1度届いても1回だけ出す', () => {
    made();
    cli.emit({ type: 'image', id: 'i2', source: { data: picture() } });
    cli.emit({ type: 'image', id: 'i3', source: { data: picture('png', 'b') } });
    expect(pictures()).toHaveLength(2);
    expect(readdirSync(dirname(pictures()[0]?.path ?? ''))).toHaveLength(2);
  });

  it('写せなければ、理由を会話に出す', () => {
    made(Buffer.from('text'));
    cli.emit({ type: 'image', id: 'i2', source: { path: '/no/such.png' } });
    expect(pictures()).toEqual([]);
    const notices = itemsOf(items(), 'notice');
    expect(notices).toHaveLength(2);
    expect(notices[0]).toMatchObject({ level: 'error' });
    expect(notices[0]?.text).toContain('中身が画像ではない');
  });

  it('画面が頼むと中身を渡し、押すとVS Codeで開く', async () => {
    made();
    const [item] = pictures();
    const itemId = item?.id ?? '';
    panel.receive({ type: 'picture', itemId });
    await vi.waitFor(() => expect(told('picture')).toHaveLength(1));
    const [{ data, ...rest } = { data: undefined }] = told('picture');
    expect(rest).toEqual({ type: 'picture', itemId, mime: 'image/png' });
    // Bufferのままだと、VS Codeが1バイトずつのJSONにする
    const read = await store().pictures.read(idOf(), item?.path ?? '');
    expect(Buffer.isBuffer(read.data)).toBe(false);
    expect(Buffer.from(data ?? [])).toEqual(picture());
    panel.receive({ type: 'openPicture', itemId });
    const { calls } = vi.mocked(vscode.commands.executeCommand).mock;
    expect(calls.filter(([name]) => name === 'vscode.open')).toEqual([
      ['vscode.open', expect.objectContaining({ fsPath: item?.path })],
    ]);
  });

  it('控えが無ければ、読めない理由を返し、開かない', async () => {
    made();
    const [item] = pictures();
    const itemId = item?.id ?? '';
    rmSync(item?.path ?? '');
    panel.receive({ type: 'picture', itemId });
    panel.receive({ type: 'openPicture', itemId });
    await vi.waitFor(() => expect(told('picture')).toHaveLength(1));
    expect(told('picture')).toEqual([{ type: 'picture', itemId, problem: '残っていない' }]);
    expect(told('refused').map(({ text }) => text)).toEqual(['画像を開けない: 残っていない']);
    const { calls } = vi.mocked(vscode.commands.executeCommand).mock;
    expect(calls.filter(([name]) => name === 'vscode.open')).toEqual([]);
  });

  it('控えを読めないだけなら、無いとは言わない', async () => {
    made();
    const [item] = pictures();
    const [itemId, folder] = [item?.id ?? '', dirname(item?.path ?? '')];
    chmodSync(folder, 0);
    onTestFinished(() => chmodSync(folder, 0o700));
    panel.receive({ type: 'picture', itemId });
    await vi.waitFor(() => expect(told('picture')).toHaveLength(1));
    expect(JSON.stringify(told('picture'))).toContain('EACCES');
    expect(JSON.stringify(told('picture'))).not.toContain('残っていない');
  });

  it('確かめられなかった画像は、理由を会話に出す', () => {
    cli.emit({ type: 'imageLost', reason: 'EACCES: 読めない' });
    const notices = itemsOf(items(), 'notice').map(({ text }) => text);
    expect(notices).toContain('AIが作った画像を出せない: EACCES: 読めない');
  });

  it('ウィンドウを開いたとき、1時間より古い作業場所だけを消す', () => {
    made();
    const folder = join(storage, 'v2/conversations', idOf());
    const old = join(folder, 'drawing-old');
    for (const path of [old, join(folder, 'drawing-new'), join(folder, 'other')]) {
      mkdirSync(path);
      writeFileSync(join(path, '1.png'), picture());
    }
    const minutes = (count: number): Date => new Date(Date.now() - count * 60_000);
    utimesSync(old, minutes(61), minutes(61));
    utimesSync(join(folder, 'drawing-new'), minutes(59), minutes(59));
    utimesSync(join(folder, 'other'), minutes(61), minutes(61));
    launch();
    const left = readdirSync(folder);
    expect(left).not.toContain('drawing-old');
    expect(left).toEqual(expect.arrayContaining(['drawing-new', 'other', 'generated']));
  });

  it('画像でない項目の中身は渡さない', async () => {
    cli.emit({ type: 'text', id: 'm', text: '文', part: 'full' });
    for (const { id } of items()) panel.receive({ type: 'picture', itemId: id });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(told('picture')).toEqual([]);
  });

  it('画面は、本体が渡した中身の画像だけを描ける', () => {
    expect(panel.webview.html).toContain('img-src data: blob:;');
  });

  it('経緯と引き継ぎの文では、場所だけの1行にする', () => {
    made();
    const voices = items().flatMap((item) => voicesOf(store(), idOf(), item));
    const line = `画像: ${pictures()[0]?.path}`;
    expect(voices.map(({ text }) => text)).toEqual(['描いて', line]);
    const opening = makeOpening({ title: '題', voices, files: [], isCut: false });
    expect(opening.text.split('\n')).toContain(line);
  });
});

describe('Antigravityの文から、作った画像の場所を拾う', () => {
  let brain: string;
  const put = (name: string): string => {
    const path = join(brain, 's1', name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, picture('jpg'));
    return path;
  };
  beforeEach(() => void (brain = temporaryDir()));

  const PLAIN = 'cat_1767.jpg';
  const SPACED = '青い 猫_1767.jpg';
  const forms: [string, string, (path: string) => string][] = [
    ['素の場所', PLAIN, (path) => `場所は${path}です。`],
    ['素の場所の、空白と日本語', SPACED, (path) => `保存先: ${path}`],
    ['コードの囲い', SPACED, (path) => `\`${path}\` に保存した`],
    ['file://', PLAIN, (path) => `画像は file://${path} にある`],
    ['file://の、文字の番号', SPACED, (path) => `画像は ${pathToFileURL(path).href} にある`],
    ['file://の、名前の中の%20', 'a%20b_1.png', (path) => `file://${path}`],
    ['Markdownの画像', SPACED, (path) => `![猫 a.png](${pathToFileURL(path).href})`],
    ['Markdownの画像の、囲んだ場所', SPACED, (path) => `![猫](<${path}>)`],
    ['Markdownのリンク', PLAIN, (path) => `[見る](${path})`],
    ['素の場所の、文字の番号', SPACED, (path) => `[見る](${encodeURI(path)})`],
    ['名前の中の%20', 'a%20b_1.png', (path) => `保存先: ${path}`],
    ['名前の中の.png', 'a.png copy.webp', (path) => `保存先: ${path}`],
    ['記号の前の\\', PLAIN, (path) => `保存先: ${path.replaceAll('_', '\\_')}`],
  ];
  it.each(forms)('%s', (_, name, write) => {
    const path = put(name);
    expect(picturesIn(`できました。\n${write(path)}`, brain).paths).toEqual([path]);
  });

  it('~から書いた場所も拾う', () => {
    const path = put(PLAIN);
    const fromHome = relative(homedir(), path);
    // 一時フォルダーはホームの外にあるので、ホームからたどる
    expect(picturesIn(`~/${fromHome}`, brain).paths).toEqual([path]);
  });

  it('1行に並べた物も全部、書いた順に1回ずつ拾う', () => {
    const [first, second] = [put('a.png'), put('b.webp')];
    const text = `${first} と [b](${second})\n![a](${first})`;
    expect(picturesIn(text, brain).paths).toEqual([first, second]);
  });

  it('長い行の先と、試す数の上限より後は見ない', () => {
    const path = put(PLAIN);
    const fill = (length: number): string => 'あ'.repeat(length);
    expect(picturesIn(fill(10_000 - path.length) + path, brain).paths).toEqual([path]);
    expect(picturesIn(fill(10_001 - path.length) + path, brain).paths).toEqual([]);
    const misses = (count: number): string => '/a.png\n'.repeat(count);
    expect(picturesIn(misses(999) + path, brain).paths).toEqual([path]);
    expect(picturesIn(misses(1_000) + path, brain).paths).toEqual([]);
  });

  it('あるかを確かめられなければ、理由を返す。無いだけなら返さない', () => {
    const path = put(PLAIN);
    const plain = join(dirname(path), 'plain');
    writeFileSync(plain, 'x');
    const long = join(brain, `${'a'.repeat(300)}.png`);
    const none = [join(brain, 'none.png'), join(plain, 'a.png'), long].join('\n');
    expect(picturesIn(none, brain)).toEqual({ paths: [] });
    chmodSync(dirname(path), 0);
    onTestFinished(() => chmodSync(dirname(path), 0o700));
    const { paths, problem } = picturesIn(path, brain);
    expect(paths).toEqual([]);
    expect(problem).toContain('EACCES');
  });

  it('フォルダーの外、外へのリンク、無い物、画像でない名前は拾わない', () => {
    const outside = join(temporaryDir(), 'a.png');
    writeFileSync(outside, picture());
    const inside = put(PLAIN);
    symlinkSync(outside, join(brain, 's1', 'link.png'));
    writeFileSync(join(brain, 's1', 'note.txt'), 'x');
    const text = [
      outside,
      join(brain, 's1', 'link.png'),
      join(brain, 's1', 'none.png'),
      join(brain, 's1', 'note.txt'),
      `${brain}/../${relative(dirname(brain), outside)}`,
      `https://example.com${inside}`,
    ].join('\n');
    expect(picturesIn(text, brain).paths).toEqual([]);
  });
});
