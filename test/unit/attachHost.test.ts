/** 会話のタブと、VS Codeのファイル・エディターの間で、文に付ける物を受け渡す。 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { startApp } from '../../src/host/app';
import { imageIds } from '../../src/shared/images';
import type { ToChat } from '../../src/shared/model';
import * as mock from '../mocks/vscode';
import { FakeProvider, temporaryDir } from './helpers';

const MB = 1024 * 1024;
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const PICTURE = /^［画像 [0-9a-f]{12}\.png］$/;
let work: string;
let storage: string;
let cli: FakeProvider;
beforeEach(() => {
  vi.clearAllMocks();
  mock.panels.length = 0;
  work = temporaryDir();
  mock.workspace.workspaceFolders = [{ uri: mock.Uri.file(work) }];
  storage = temporaryDir();
  cli = new FakeProvider();
  onTestFinished(() => select(undefined));
  boot();
});
function boot(): void {
  const subscriptions: { dispose(): unknown }[] = [];
  onTestFinished(() => subscriptions.forEach((s) => s.dispose()));
  const context = {
    extensionUri: vscode.Uri.file('/ext'),
    globalState: new mock.FakeMemento(),
    globalStorageUri: vscode.Uri.file(storage),
    subscriptions,
  };
  startApp(context as unknown as vscode.ExtensionContext, new Map([['claude', cli]]));
}

function run(command: string): void {
  const calls = vi.mocked(vscode.commands.registerCommand).mock.calls;
  calls.findLast(([name]) => name === command)?.[1]();
}
const lastPanel = (): mock.FakePanel => {
  const panel = mock.panels.at(-1);
  if (panel === undefined) throw new Error('タブが無い');
  return panel;
};
function openChat(): mock.FakePanel {
  run('agentSessions.newChat');
  lastPanel().receive({ type: 'ready' });
  return lastPanel();
}
const told = <K extends ToChat['type']>(panel: mock.FakePanel, type: K) =>
  (panel.posted as ToChat[]).filter((m): m is Extract<ToChat, { type: K }> => m.type === type);
const send = (panel: mock.FakePanel, text: string): void =>
  panel.receive({ type: 'send', text, cli: 'claude', mode: 'default', choice: {} });

/** エディターで選んだことにする。行と桁は0から数える。 */
function select(
  chosen: { path: string; text: string; from: [number, number]; to: [number, number] } | undefined,
): void {
  const editor = chosen && {
    document: {
      uri: mock.Uri.file(chosen.path),
      fileName: chosen.path,
      isUntitled: false,
      languageId: 'typescript',
      getText: () => chosen.text,
    },
    selection: {
      isEmpty: chosen.text === '',
      start: new mock.Position(...chosen.from),
      end: new mock.Position(...chosen.to),
    },
  };
  Object.assign(mock.window, { activeTextEditor: editor });
}

describe('画像の貼り付け', () => {
  it('印を入力欄へ返し、送った後も画面に出せる。CLIには画像を渡す', () => {
    const panel = openChat();
    panel.receive({ type: 'paste', data: PNG.toString('base64') });
    const [inserted] = told(panel, 'insert');
    expect(inserted).toEqual({
      type: 'insert',
      isPasted: true,
      text: expect.stringMatching(PICTURE),
    });
    const [id = ''] = imageIds(inserted?.text ?? '');
    send(panel, `見て ${inserted?.text}`);
    expect(cli.sent).toMatchObject([
      { text: '見て ［画像 1］', images: [{ path: expect.stringContaining(id) }] },
    ]);
    panel.receive({ type: 'image', id });
    expect(told(panel, 'image')).toEqual([
      { type: 'image', id, src: `data:image/png;base64,${PNG.toString('base64')}` },
    ]);
  });

  it('画像でなければ、理由を返して何も入れない', () => {
    const panel = openChat();
    panel.receive({ type: 'paste', data: Buffer.from('<svg/>').toString('base64') });
    expect(told(panel, 'insert')).toEqual([
      { type: 'insert', isPasted: true, problem: expect.stringContaining('png・jpeg・gif・webp') },
    ]);
  });

  it('残っていない画像は、出せない理由を返す', () => {
    const panel = openChat();
    panel.receive({ type: 'image', id: '0123456789ab.png' });
    expect(told(panel, 'image')).toEqual([
      { type: 'image', id: '0123456789ab.png', problem: '残っていない' },
    ]);
  });
});

it('起動したとき、送らないまま古くなった画像を片付ける', () => {
  const old = join(storage, 'v2', 'images', '0123456789ab.png');
  mkdirSync(join(storage, 'v2', 'images'), { recursive: true });
  writeFileSync(old, PNG);
  const then = Date.now() / 1000 - 8 * 24 * 60 * 60;
  utimesSync(old, then, then);
  boot();
  expect(existsSync(old)).toBe(false);
});

it('送れない画像の数なら、会話を作らずに断り、書いた文を戻す', () => {
  const panel = openChat();
  for (let i = 0; i < 6; i += 1) panel.receive({ type: 'paste', data: PNG.toString('base64') });
  const text = told(panel, 'insert')
    .map((m) => m.text)
    .join('');
  send(panel, text);
  expect(told(panel, 'refused')).toEqual([
    { type: 'refused', text: expect.stringContaining('5枚まで'), draft: text },
  ]);
  expect(cli.starts).toEqual([]);
  expect(existsSync(join(storage, 'v2', 'conversations'))).toBe(false);
});

describe('ファイルの選択', () => {
  const pick = async (panel: mock.FakePanel, ...paths: string[]): Promise<void> => {
    const uris = paths.map((path) => mock.Uri.file(path));
    vi.mocked(mock.window.showOpenDialog).mockResolvedValueOnce(uris);
    panel.receive({ type: 'pickFiles' });
    await vi.waitFor(() =>
      expect(vi.mocked(mock.window.showOpenDialog).mock.settledResults).toHaveLength(1),
    );
    if (paths.length > 0 && panel.visible) {
      await vi.waitFor(() => expect(told(panel, 'insert')).not.toEqual([]), 5_000);
      return;
    }
    // 何も届かないことを見る試験では、待つ相手がいない
    await new Promise((done) => setTimeout(done, 30));
  };
  const file = (name: string, data: string | Buffer = 'x'): string => {
    writeFileSync(join(work, name), data);
    return join(work, name);
  };

  it('画像は預かり、ほかは場所で指す。会話のフォルダーの外は、全部のパスで書く', async () => {
    const panel = openChat();
    const other = join(temporaryDir(), 'b.txt');
    await pick(panel, file('a b.txt'), file('絵.PNG', PNG), other);
    const [inserted] = told(panel, 'insert');
    expect(inserted?.problem).toBeUndefined();
    const text = inserted?.text ?? '';
    expect(text.replace(/［画像 [^］]+］/, '［画像］')).toBe(`@"a b.txt" ［画像］ @${other}`);
  });

  it('付けられない物があっても、残りは付け、どれがなぜ駄目かを出す', async () => {
    const panel = openChat();
    await pick(panel, file('big.png', Buffer.alloc(5 * MB + 1)), file('fake.png'), file('a.ts'));
    const [inserted] = told(panel, 'insert');
    expect(inserted?.text).toBe('@a.ts');
    expect(inserted?.problem).toMatch(/big\.png: .*5MBまで.*fake\.png: .*png・jpeg/);
  });

  it('`"`のある名前は、別のファイルの指定になるので付けない', async () => {
    const panel = openChat();
    await pick(panel, file('a" @b.ts'));
    const [inserted] = told(panel, 'insert');
    expect(inserted?.text).toBeUndefined();
    expect(inserted?.problem).toContain('`@`で指せない');
  });

  it('選ばずに閉じたら、何もしない', async () => {
    const panel = openChat();
    await pick(panel);
    expect(told(panel, 'insert')).toEqual([]);
  });

  it('選んでいる間に会話が隠れたら、次に見えたときに入れる', async () => {
    const panel = openChat();
    panel.setView({ active: false, visible: false });
    await pick(panel, file('a.ts'), file('fake.png'));
    expect(told(panel, 'insert')).toEqual([]);
    panel.setView({ active: true, visible: true });
    panel.receive({ type: 'ready' });
    expect(told(panel, 'insert')).toEqual([{ type: 'insert', text: '@a.ts' }]);
    expect(told(panel, 'refused')).toMatchObject([{ text: expect.stringContaining('fake.png: ') }]);
  });

  it('隠れている間に付けられなかった理由をまだ見せていないタブは、引き継いだ後も閉じない', async () => {
    const parent = openChat();
    send(parent, '検索を速くして');
    parent.setView({ active: true, visible: true });
    run('agentSessions.handOffChat');
    parent.setView({ active: false, visible: false });
    await pick(parent, file('fake.png'));
    // 隠れたタブには何も届かないので、読み終える長さだけ待つ
    await new Promise((done) => setTimeout(done, 300));
    cli.emit({ type: 'end', interrupted: false });
    await vi.waitFor(() => expect(mock.panels).toHaveLength(2));
    expect(parent.isDisposed).toBe(false);
    parent.receive({ type: 'ready' });
    expect(told(parent, 'refused')).toMatchObject([
      { text: expect.stringContaining('fake.png: ') },
    ]);
  });
});

describe('`@`の候補', () => {
  const find = async (panel: mock.FakePanel, query: string) => {
    const count = told(panel, 'files').length;
    panel.receive({ type: 'files', query });
    await vi.waitFor(() => expect(told(panel, 'files').length).toBe(count + 1), 5_000);
    return told(panel, 'files').at(-1);
  };

  it('Gitの一覧から、まだ加えていない物も出し、無視する物と消した物は出さない', async () => {
    execFileSync('git', ['init', '-q'], { cwd: work });
    mkdirSync(join(work, 'src'));
    for (const name of ['src/queue.ts', 'queue.log', 'queue-old.ts', '.gitignore']) {
      writeFileSync(join(work, name), name === '.gitignore' ? '*.log\n' : 'x');
    }
    execFileSync('git', ['add', 'queue-old.ts'], { cwd: work });
    rmSync(join(work, 'queue-old.ts'));
    expect(await find(openChat(), 'queue')).toEqual({
      type: 'files',
      query: 'queue',
      paths: ['src/queue.ts'],
    });
  });

  it('`"`や改行のある名前は候補に出さず、repoの設定のコマンドも動かさない', async () => {
    execFileSync('git', ['init', '-q'], { cwd: work });
    const mark = join(work, 'ran');
    execFileSync('git', ['config', 'core.fsmonitor', `touch '${mark}'; false`], { cwd: work });
    for (const name of ['a.ts', 'a" @b.ts', 'a\n@b.ts']) writeFileSync(join(work, name), 'x');
    expect(await find(openChat(), 'a')).toMatchObject({ paths: ['a.ts'] });
    expect(existsSync(mark)).toBe(false);
  });

  it('Gitで管理していなければ、VS Codeに探させる', async () => {
    writeFileSync(join(work, 'a.ts'), 'x');
    vi.mocked(mock.workspace.findFiles).mockResolvedValueOnce([mock.Uri.file(join(work, 'a.ts'))]);
    expect(await find(openChat(), 'a')).toMatchObject({ paths: ['a.ts'] });
  });

  it('Gitのrepoなのに一覧を読めなければ、ほかの探し方に替えずに理由を返す', async () => {
    execFileSync('git', ['init', '-q'], { cwd: work });
    writeFileSync(join(work, '.git', 'index'), 'broken');
    const found = await find(openChat(), 'a');
    expect(found).toMatchObject({ paths: [], problem: expect.stringContaining('index') });
    expect(mock.workspace.findFiles).not.toHaveBeenCalled();
  });

  it('指す先の無いworktreeも、Gitで管理していないとはみなさない', async () => {
    writeFileSync(join(work, '.git'), 'gitdir: /no/such/place\n');
    // 断る文は、gitの版で違う
    expect((await find(openChat(), 'a'))?.problem).toMatch(/^fatal: /);
    expect(mock.workspace.findFiles).not.toHaveBeenCalled();
  });

  it('探す数の上限に達したら、全部ではないと伝える', async () => {
    writeFileSync(join(work, 'a.ts'), 'x');
    const many = Array.from({ length: 20_000 }, () => mock.Uri.file(join(work, 'a.ts')));
    vi.mocked(mock.workspace.findFiles).mockResolvedValueOnce(many);
    expect((await find(openChat(), 'a'))?.note).toContain('20,000件の中から');
  });

  it('読めなければ、0件ではなく理由を返し、次に頼まれたら読み直す', async () => {
    const panel = openChat();
    vi.mocked(mock.workspace.findFiles).mockRejectedValueOnce(new Error('読めない'));
    expect(await find(panel, 'a')).toMatchObject({ paths: [], problem: '読めない' });
    expect((await find(panel, 'a'))?.problem).toBeUndefined();
  });

  it('フォルダーを開いていなければ、そう伝える', async () => {
    mock.workspace.workspaceFolders = undefined;
    expect(await find(openChat(), 'a')).toMatchObject({ problem: '先にフォルダーを開く' });
  });
});

describe('選択範囲を会話に付ける', () => {
  const attach = (): void => run('agentSessions.attachSelection');
  const chosen = (text = 'const a = 1;') => ({
    ...{ path: join(work, 'src/a.ts'), text },
    from: [2, 0] as [number, number],
    to: [4, 0] as [number, number],
  });
  const TEXT = 'src/a.ts の3〜4行目:\n```typescript\nconst a = 1;\n```\n';

  it('最後に使った会話へ、ファイル名と行番号付きで入れて、前に出す', () => {
    const [first, second] = [openChat(), openChat()];
    first.setView({ active: true, visible: true });
    first.setView({ active: false, visible: true });
    select(chosen());
    attach();
    expect(told(first, 'insert')).toEqual([{ type: 'insert', text: TEXT }]);
    expect(first.reveal).toHaveBeenCalled();
    expect(told(second, 'insert')).toEqual([]);
  });

  it('範囲の中の`@`が本当にあるファイルを指していたら、中身も読まれると知らせる', () => {
    const panel = openChat();
    writeFileSync(join(work, 'key.txt'), 'x');
    const outside = join(temporaryDir(), 'b c.txt');
    writeFileSync(outside, 'x');
    select(chosen(`@Component // @key.txt#L1 @"${outside}" me@key.txt`));
    attach();
    const [inserted] = told(panel, 'insert');
    expect(inserted?.text).toContain('@Component');
    expect(inserted?.problem).toContain(`「@key.txt#L1」「@${outside}」は、`);
  });

  it('会話が無ければ新しく開き、画面の用意ができてから入れる', () => {
    select(chosen());
    attach();
    const panel = lastPanel();
    expect(told(panel, 'insert')).toEqual([]);
    panel.receive({ type: 'ready' });
    expect(told(panel, 'insert')).toEqual([{ type: 'insert', text: TEXT }]);
  });

  it('まだ入力欄へ入れていない文が残るタブは、引き継いだ後も閉じずに、開いた時に入れる', async () => {
    const parent = openChat();
    send(parent, '検索を速くして');
    parent.setView({ active: true, visible: true });
    run('agentSessions.handOffChat');
    parent.setView({ active: false, visible: false });
    select(chosen());
    attach();
    cli.emit({ type: 'end', interrupted: false });
    await vi.waitFor(() => expect(mock.panels).toHaveLength(2));
    expect(parent.isDisposed).toBe(false);
    parent.receive({ type: 'ready' });
    expect(told(parent, 'insert')).toEqual([{ type: 'insert', text: TEXT }]);
  });

  it.each([
    ['選んでいない', undefined, '範囲を選んで'],
    ['長すぎる', 'x'.repeat(50_001), '長すぎる'],
  ])('%sときは、会話を開かずに理由を出す', (_name, text, reason) => {
    select(text === undefined ? undefined : chosen(text));
    attach();
    expect(mock.panels).toEqual([]);
    expect(mock.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining(reason));
  });
});
