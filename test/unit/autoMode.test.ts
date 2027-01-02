/** Autoモードは、設定がオンになっても、利用者が画面で確かめるまで働かない。 */
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { startApp } from '../../src/host/app';
import type { ToChat } from '../../src/shared/model';
import * as mock from '../mocks/vscode';
import { FakeProvider, temporaryDir } from './helpers';

const TURN_ON = 'オンにする';
const ask = vi.mocked(vscode.window.showWarningMessage);
let memory: mock.FakeMemento;

beforeEach(() => {
  vi.clearAllMocks();
  mock.panels.length = 0;
  mock.settings.clear();
  mock.focusListeners.length = 0;
  mock.window.state.focused = true;
  memory = new mock.FakeMemento();
  onTestFinished(() => {
    mock.settings.clear();
    mock.window.state.focused = false;
  });
});

interface Opened {
  panel: mock.FakePanel;
  /** 設定が変わった知らせ。 */
  change(): Promise<void>;
  focus(): Promise<void>;
}
const settled = () => new Promise<void>((done) => setTimeout(done, 0));
/** ウィンドウを開き、新しい会話のタブを出す。 */
async function open(): Promise<Opened> {
  const storage = temporaryDir();
  const subscriptions: { dispose(): unknown }[] = [];
  onTestFinished(() => subscriptions.forEach((each) => void each.dispose()));
  mock.workspace.workspaceFolders = [{ uri: mock.Uri.file(storage) }];
  const context = {
    extensionUri: vscode.Uri.file('/ext'),
    globalState: memory,
    globalStorageUri: vscode.Uri.file(storage),
    subscriptions,
  } as unknown as vscode.ExtensionContext;
  startApp(context, new Map([['claude', new FakeProvider()]]));
  const commands = vi.mocked(vscode.commands.registerCommand).mock.calls;
  commands.findLast(([name]) => name === 'agentSessions.newChat')?.[1]();
  const panel = mock.panels.at(-1);
  if (panel === undefined) throw new Error('タブが無い');
  panel.receive({ type: 'ready' });
  const onConfiguration = vi
    .mocked(vscode.workspace.onDidChangeConfiguration)
    .mock.calls.at(-1)?.[0];
  const onFocus = mock.focusListeners.at(-1);
  await settled();
  return {
    panel,
    change: () => {
      onConfiguration?.({
        affectsConfiguration: (name) => name === 'agentSessions.autoMode',
      });
      return settled();
    },
    focus: () => {
      mock.window.state.focused = true;
      onFocus?.({ focused: true });
      return settled();
    },
  };
}
/** 会話の画面が、Autoモードだと示しているか。 */
const isShown = ({ panel }: Opened): boolean =>
  (panel.posted as ToChat[])
    .flatMap((message) => ('clis' in message ? message.clis : []))
    .findLast(({ id }) => id === 'claude')?.isAuto === true;

describe('Autoモードの確認', () => {
  it('設定がオンになると画面で聞き、オンにすると働く。次に開いても聞かない', async () => {
    const first = await open();
    expect(ask).not.toHaveBeenCalled();
    ask.mockResolvedValueOnce(TURN_ON as never);
    mock.settings.set('autoMode', true);
    await first.change();
    expect(ask.mock.calls).toEqual([[expect.any(String), expect.anything(), TURN_ON]]);
    expect(ask.mock.calls[0]?.[1]).toMatchObject({ modal: true });
    expect(isShown(first)).toBe(true);

    expect(isShown(await open())).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('答えるまでは働かず、断ると設定をオフへ戻す', async () => {
    const window = await open();
    let cancel: (() => void) | undefined;
    ask.mockReturnValueOnce(new Promise((done) => (cancel = () => done(undefined))));
    mock.settings.set('autoMode', true);
    await window.change();
    expect(isShown(window)).toBe(false);
    cancel?.();
    await settled();
    expect(isShown(window)).toBe(false);
    expect(mock.settings.has('autoMode')).toBe(false);
  });

  it('閉じている間にオンになっていたら、開いたときに聞く', async () => {
    mock.settings.set('autoMode', true);
    expect(isShown(await open())).toBe(false);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('手前に無いウィンドウでは聞かず、働きもしない。手前にすると聞く', async () => {
    mock.window.state.focused = false;
    const window = await open();
    mock.settings.set('autoMode', true);
    await window.change();
    expect(ask).not.toHaveBeenCalled();
    expect(isShown(window)).toBe(false);
    ask.mockResolvedValueOnce(TURN_ON as never);
    await window.focus();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(isShown(window)).toBe(true);
  });

  it('オフにすると止まり、もう一度オンになったら聞き直す', async () => {
    const window = await open();
    ask.mockResolvedValueOnce(TURN_ON as never);
    mock.settings.set('autoMode', true);
    await window.change();
    mock.settings.delete('autoMode');
    await window.change();
    expect(isShown(window)).toBe(false);
    mock.settings.set('autoMode', true);
    await window.change();
    expect(ask).toHaveBeenCalledTimes(2);
    expect(isShown(window)).toBe(false);
  });

  it('ほかのウィンドウで確かめたら、手前にしたときに聞かずに従う', async () => {
    const [one, other] = [await open(), await open()];
    ask.mockResolvedValueOnce(TURN_ON as never);
    mock.settings.set('autoMode', true);
    await one.change();
    await other.focus();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(isShown(other)).toBe(true);
  });

  it('聞いている間に設定が戻ったら、後からオンにしても覚えない', async () => {
    const window = await open();
    let accept: (() => void) | undefined;
    ask.mockReturnValueOnce(new Promise((done) => (accept = () => done(TURN_ON as never))));
    mock.settings.set('autoMode', true);
    await window.change();
    mock.settings.delete('autoMode');
    await window.change();
    accept?.();
    await settled();
    mock.settings.set('autoMode', true);
    await window.change();
    expect(isShown(window)).toBe(false);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('設定を書き戻せなくても働かず、同じオンの間は聞き直さない', async () => {
    const window = await open();
    const settings = vi.spyOn(mock.workspace, 'getConfiguration').mockReturnValue({
      get: () => true,
      inspect: () => ({ globalValue: true }),
      update: () => Promise.reject(new Error('書けない')),
    } as never);
    onTestFinished(() => settings.mockRestore());
    await window.change();
    await window.focus();
    const texts = ask.mock.calls.map(([text]) => text);
    expect(texts).toEqual([expect.any(String), expect.stringContaining('書き戻せなかった')]);
    expect(isShown(window)).toBe(false);
  });
});
