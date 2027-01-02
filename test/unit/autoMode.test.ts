/** Autoモードは、設定がオンになっても、利用者が画面で確かめるまで働かない。 */
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as vscode from 'vscode';
import { startApp } from '../../src/host/app';
import { RECHECK_MS } from '../../src/host/autoMode';
import type { ToChat } from '../../src/shared/model';
import * as mock from '../mocks/vscode';
import { FakeProvider, temporaryDir } from './helpers';

const TURN_ON = 'オンにする';
const ask = vi.mocked(vscode.window.showWarningMessage);
let memory: mock.FakeMemento;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mock.panels.length = 0;
  mock.settings.clear();
  mock.focusListeners.length = 0;
  mock.window.state.focused = true;
  memory = new mock.FakeMemento();
  onTestFinished(() => {
    mock.settings.clear();
    mock.window.state.focused = false;
    vi.useRealTimers();
  });
});

interface Opened {
  panel: mock.FakePanel;
  /** 設定が変わった知らせ。 */
  change(): Promise<void>;
  focus(): Promise<void>;
}
const settled = async (): Promise<void> => void (await vi.advanceTimersByTimeAsync(100));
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
    expect(ask.mock.calls).toEqual([
      [expect.any(String), expect.anything(), 'オフに戻す', TURN_ON],
    ]);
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

  it('「オフに戻す」でも、設定をオフへ戻す', async () => {
    const window = await open();
    ask.mockResolvedValueOnce('オフに戻す' as never);
    mock.settings.set('autoMode', true);
    await window.change();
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

  it('ほかのウィンドウで確かめたら、聞かずに追いつく。オフにすると、どちらの表示も消える', async () => {
    const [one, other] = [await open(), await open()];
    ask.mockResolvedValueOnce(TURN_ON as never);
    mock.settings.set('autoMode', true);
    await one.change();
    mock.window.state.focused = false;
    await other.change();
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    expect(ask).toHaveBeenCalledTimes(1);
    expect([isShown(one), isShown(other)]).toEqual([true, true]);
    mock.settings.delete('autoMode');
    await one.change();
    await other.change();
    expect([isShown(one), isShown(other)]).toEqual([false, false]);
  });

  it('ほかのウィンドウで確かめた直後は、表示と同じく、まだ聞く', async () => {
    mock.window.state.focused = false;
    const other = await open();
    mock.settings.set('autoMode', true);
    await other.change();
    await memory.update('autoMode.confirmed', true);
    // タブを開き直すと、画面は今の値を読む
    other.panel.receive({ type: 'ready' });
    expect(isShown(other)).toBe(false);
  });

  it('2つのウィンドウで聞いているとき、片方で確かめれば、もう片方で断ってもオフに戻さない', async () => {
    const [one, other] = [await open(), await open()];
    let cancel: (() => void) | undefined;
    ask.mockReturnValueOnce(new Promise((done) => (cancel = () => done(undefined))));
    mock.settings.set('autoMode', true);
    await one.change();
    ask.mockResolvedValueOnce(TURN_ON as never);
    await other.change();
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    expect(isShown(one)).toBe(true);
    cancel?.();
    await settled();
    expect(mock.settings.get('autoMode')).toBe(true);
    expect([isShown(one), isShown(other)]).toEqual([true, true]);
  });

  it('片方で確かめた後でも、もう片方で「オフに戻す」を押せば、両方で止まる', async () => {
    const [one, other] = [await open(), await open()];
    let turnOff: (() => void) | undefined;
    ask.mockReturnValueOnce(new Promise((done) => (turnOff = () => done('オフに戻す' as never))));
    mock.settings.set('autoMode', true);
    await one.change();
    ask.mockResolvedValueOnce(TURN_ON as never);
    await other.change();
    turnOff?.();
    await settled();
    expect(mock.settings.has('autoMode')).toBe(false);
    await one.change();
    await other.change();
    expect([isShown(one), isShown(other)]).toEqual([false, false]);
  });

  it('働いている間に、ほかのウィンドウが確かめた印を消したら、止まる', async () => {
    await memory.update('autoMode.confirmed', true);
    mock.settings.set('autoMode', true);
    const window = await open();
    expect(isShown(window)).toBe(true);
    await memory.update('autoMode.confirmed', undefined);
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    expect(isShown(window)).toBe(false);
  });

  it('確かめてある設定で開き直したウィンドウでも、オフにすると止まる', async () => {
    await memory.update('autoMode.confirmed', true);
    mock.settings.set('autoMode', true);
    const window = await open();
    expect(isShown(window)).toBe(true);
    mock.settings.delete('autoMode');
    await window.change();
    expect(isShown(window)).toBe(false);
    expect(memory.get('autoMode.confirmed')).toBeUndefined();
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
