import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import * as nodeOs from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noDefaults } from '../../src/codex/configToml';
import type { Logger } from '../../src/log';
import type { FileSystemPort } from '../../src/session/ports';
import { FileMentionCatalog, type FileScanPort } from '../../src/provider/fileMentions';
import type { SettingsProvider } from '../../src/view/settingsProvider';
import { ChatViewManager, confirmGenerateAgentsFile, deriveTitle } from '../../src/view/chatView';
import {
  readChatLimitAutoResumeEnabled,
  readReflexEnabled,
  readSkillSelectConfig,
} from '../../src/config';
import { STATE_POST_INTERVAL_MS } from '../../src/view/chatShared';
import type { ChatState, QueuedMessage } from '../../src/appserver/chatState';
import type { RequestInstructionView } from '../../src/view/requestInstructions';
import * as skillSelection from '../../src/reflex/skillSelect';
import type { ChatSession } from '../../src/appserver/chatSession';
import type { TaskSession, TaskSessionInput } from '../../src/orchestrator/taskSession';
import type { MementoLike } from '../../src/util/memento';
import { SessionRecordMissingError } from '../../src/orchestrator/taskSession';
import * as vscode from 'vscode';
import { emptyConfig, type CodexConfig } from '../../src/codex/types';
import { __mock } from '../mocks/vscode';
import {
  fakeConnectionFactory,
  type FakeAppServerConnection,
} from '../helpers/fakeAppServerConnection';

/**
 * `src/view/chatView.ts` の行カバレッジを埋める補完テスト（Issue #1854）。
 * 既存の `chatViewManager.test.ts` と同じフェイク（接続・vscode・設定）で、
 * webviewメッセージの配線・周辺コマンド・通知の振り分けなど、未検証だった経路を確かめる。
 */

const loggedErrors: string[] = [];
const loggedWarnings: string[] = [];
const loggedInfos: string[] = [];
const fakeLogger: Logger = {
  info: (m) => void loggedInfos.push(m),
  warn: (m) => void loggedWarnings.push(m),
  error: (m) => void loggedErrors.push(m),
  show: () => undefined,
};

const fakeFileSystem: FileSystemPort = {
  readTextFile: async () => undefined,
  readFirstLine: async () => undefined,
  readTail: async () => undefined,
  mtimeMs: async () => undefined,
  listRollouts: async () => [],
  listJsonl: async () => [],
  listMarkdown: async () => [],
  readHead: async () => [],
  readBase64File: async () => undefined,
};

const fakeScanPort: FileScanPort = {
  scan: async () => [],
  readText: async () => undefined,
};

function fakeSettingsProvider(
  overrides: Record<string, unknown> = {},
  updates: unknown[][] = [],
): SettingsProvider {
  const settings = {
    snapshot: () => ({
      models: [],
      efforts: [],
      model: '',
      reasoningEffort: '',
      approvalMode: '',
      sandbox: '',
      defaults: noDefaults,
      profile: '',
    }),
    update: async (...args: unknown[]) => {
      updates.push(args);
      return true;
    },
    updateApprovalLevel: async (...args: unknown[]) => {
      updates.push(['approvalLevel', ...args]);
      return true;
    },
    confirmCodexFullApproval: async () => true,
    confirmPermissionChange: async () => true,
    ...overrides,
  };
  return settings as unknown as SettingsProvider;
}

/** `afterEach`で消す使い捨てディレクトリ。 */
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'codex-cov-'));
  tempDirs.push(dir);
  return dir;
}

interface ManagerOptions {
  limitResumeStore?: MementoLike;
  settings?: SettingsProvider;
  revealImportSection?: () => void | Promise<void>;
  onActivity?: (activity: unknown) => void;
  isTaskManagedThread?: (threadId: string) => boolean;
  /** 起動オプション・プリセットで開く会話の設定。 */
  taskConfig?: CodexConfig;
}

function createManager(options: ManagerOptions = {}): {
  manager: ChatViewManager;
  connection: FakeAppServerConnection;
} {
  const { factory, connection } = fakeConnectionFactory();
  const manager = new ChatViewManager(
    () => 'codex',
    options.settings ?? fakeSettingsProvider(),
    '/fake/codex-home',
    fakeFileSystem,
    new FileMentionCatalog(fakeScanPort),
    fakeLogger,
    options.onActivity ?? (() => undefined),
    options.isTaskManagedThread ?? (() => false),
    options.revealImportSection ?? (() => undefined),
    factory,
    undefined,
    undefined,
    makeTempDir(),
    undefined,
    undefined,
    options.limitResumeStore,
  );
  return { manager, connection: connection() };
}

async function tick(times = 5): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
}

async function flushStatePosts(): Promise<void> {
  await vi.advanceTimersByTimeAsync(STATE_POST_INTERVAL_MS);
}

interface OpenedChat {
  manager: ChatViewManager;
  connection: FakeAppServerConnection;
  panel: NonNullable<ReturnType<typeof __mock.lastCreatedPanel>>;
  threadId: string;
  /** webviewから届いたふりをして、完了まで待つ。 */
  post: (message: unknown) => Promise<void>;
  /** 内部のパネル（entry）のセッション。 */
  session: () => ChatSession;
}

const SELECTION_REGION = {
  sourceWidth: 100,
  sourceHeight: 100,
  cropWidth: 50,
  cropHeight: 100,
  scale: 1,
};
/** 受け付けられる差し替え。各ケースはここから1か所だけ崩す。 */
const SELECTION = { dataUrl: 'data:image/png;base64,iVBORw==', region: SELECTION_REGION };
const FAILING_SELECTIONS: [string, Record<string, unknown>, string][] = [
  [
    '1枚の上限を超える画像',
    { dataUrl: `data:image/png;base64,${'A'.repeat(7 * 1024 * 1024)}` },
    '1枚あたり',
  ],
  ['画像でない中身', { dataUrl: 'data:text/plain;base64,aGVsbG8=' }, 'text/plain は送れません'],
  ['存在しない添付のid', { id: 'att-999' }, '添付が見つかりません'],
];
const MALFORMED_SELECTIONS: [string, Record<string, unknown>][] = [
  ['regionが無い', { region: undefined }],
  ['regionが数値でない', { region: { ...SELECTION_REGION, cropWidth: '50' } }],
  ['regionが負の値になっている', { region: { ...SELECTION_REGION, cropHeight: -1 } }],
  ['dataUrlが文字列でない', { dataUrl: 123 }],
  ['idが文字列でない', { id: 1 }],
];

async function openChat(
  options: ManagerOptions = {},
  threadId = 'thread-A',
  startExtra: Record<string, unknown> = {},
): Promise<OpenedChat> {
  const { manager, connection } = createManager(options);
  const p = manager.openNew('/workspace/root', options.taskConfig);
  await tick();
  connection.resolveFirst('thread/start', { thread: { id: threadId }, ...startExtra });
  await p;
  const panel = __mock.lastCreatedPanel();
  if (panel === undefined) throw new Error('パネルが作られていない');
  return {
    manager,
    connection,
    panel,
    threadId,
    post: (message) => manager.simulateWebviewMessage(threadId, message),
    session: () =>
      (manager as unknown as { panels: Map<string, { session: ChatSession }> }).panels.get(
        threadId,
      )!.session,
  };
}

function sentOfType(chat: OpenedChat, type: string): Array<Record<string, unknown>> {
  return (chat.panel.webview.sent as Array<Record<string, unknown>>).filter(
    (m) => m['type'] === type,
  );
}

function requestsOf(chat: OpenedChat, method: string): Array<{ params: unknown }> {
  return chat.connection.requests.filter((r) => r.method === method);
}

/** 分岐した会話の最初の送信は、CLIの既定の権限を調べてから出る（Issue #2692）。 */
function resolveDefaults(chat: OpenedChat, forked: { thread: { id: string } }): void {
  chat.connection.resolveFirst('thread/start', { ...forked, thread: { id: 'th-defaults' } });
}

function stateOf(chat: OpenedChat): ChatState {
  return chat.session().getState();
}

describe('chatView.ts の補完カバレッジ', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/workspace/root');
    __mock.setConfig('codex', {});
    loggedErrors.length = 0;
    loggedWarnings.length = 0;
    loggedInfos.length = 0;
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    // 途中のexpectが落ちてもspyを持ち越さない（__mock.reset()はspyを戻さない）
    vi.restoreAllMocks();
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) {
      nodeFs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('単体の関数', () => {
    it('confirmGenerateAgentsFile は「更新する」を選んだときだけ true を返す', async () => {
      __mock.showWarningMessageAnswer = '更新する';
      await expect(confirmGenerateAgentsFile()).resolves.toBe(true);
      __mock.showWarningMessageAnswer = undefined;
      await expect(confirmGenerateAgentsFile()).resolves.toBe(false);
    });

    it('deriveTitle は固定名があればそれを、無ければ undefined を返す', () => {
      const state = { name: undefined, items: [] } as unknown as ChatState;
      expect(deriveTitle(state, '手で付けた名前')).toBe('手で付けた名前');
      expect(deriveTitle(state)).toBeUndefined();
    });
  });

  describe('webviewメッセージ: 設定の切り替え', () => {
    it.each([
      ['toggleLoopEngineering', 'loopEngineering'],
      ['toggleLoopAdvisor', 'loopAdvisor'],
      ['toggleTurnSummary', 'turnSummary'],
      ['toggleProsCons', 'prosCons'],
      ['toggleEndSummary', 'endSummary'],
    ])('%s は設定を反転して %s を返し、もう一度押すと元に戻る', async (type, replyType) => {
      const chat = await openChat();
      await chat.post({ type });
      await chat.post({ type });
      const replies = sentOfType(chat, replyType);
      expect(replies).toHaveLength(2);
      expect(replies[0]?.['enabled']).toBe(!replies[1]?.['enabled']);
    });

    it('toggleLimitAutoResume は設定を反転する（拡張が読む値が変わる）', async () => {
      const chat = await openChat();
      const before = readChatLimitAutoResumeEnabled();
      await chat.post({ type: 'toggleLimitAutoResume' });
      expect(readChatLimitAutoResumeEnabled()).toBe(!before);
    });

    it('toggleReflex は設定を反転する', async () => {
      const chat = await openChat();
      const before = readReflexEnabled();
      await chat.post({ type: 'toggleReflex' });
      expect(readReflexEnabled()).toBe(!before);
    });

    it('会話下のskill確認設定を送信経路に反映し、実効値をメニューへ返す', async () => {
      const chat = await openChat();
      const reflex = readReflexEnabled();
      for (const enabled of [true, false]) {
        chat.panel.webview.simulateMessage({ type: 'setSkillConfirmBeforeSend', enabled });
        await tick();
        expect(readSkillSelectConfig().confirmBeforeSend).toBe(enabled);
        expect(sentOfType(chat, 'skillConfirmBeforeSend').at(-1)?.['enabled']).toBe(enabled);
        expect(readReflexEnabled()).toBe(reflex);
      }
    });

    it('toggleFavorite は例外なく通る', async () => {
      const chat = await openChat();
      await expect(chat.post({ type: 'toggleFavorite' })).resolves.toBeUndefined();
    });

    it('approvalLevel は有効な段階だけ設定へ渡し、無効な値は無視して設定を再送する', async () => {
      const updates: unknown[][] = [];
      const chat = await openChat({ settings: fakeSettingsProvider({}, updates) });
      await chat.post({ type: 'approvalLevel', level: 'bogus-level' });
      expect(updates).toHaveLength(0);
      await chat.post({ type: 'approvalLevel', level: 'full' });
      expect(updates.some((u) => u[0] === 'approvalLevel' && u[1] === 'codex')).toBe(true);
    });

    it.each([
      { type: 'approvalLevel', level: 'full' },
      { type: 'config', key: 'sandbox', value: 'read-only' },
      { type: 'config', key: 'approvalMode', value: 'never' },
    ])(
      '設定の保存に失敗したら、理由を出し、今の値を送り直す: %o（Issue #2848）',
      async (message) => {
        let statesAtSave = -1;
        const save = async (): Promise<boolean> => {
          await flushStatePosts();
          statesAtSave = sentOfType(chat, 'state').length;
          throw new Error('ENOSPC: no space left on device, write');
        };
        const chat = await openChat({
          settings: fakeSettingsProvider({ update: save, updateApprovalLevel: save }),
        });
        // 画面の準備が済むまで状態は送られない
        chat.panel.webview.simulateMessage({ type: 'ready' });
        await chat.post(message);
        await flushStatePosts();
        expect(__mock.messages.errors.filter((m) => m.includes('ENOSPC'))).toHaveLength(1);
        expect(statesAtSave).toBeGreaterThanOrEqual(0);
        expect(sentOfType(chat, 'state').length).toBeGreaterThan(statesAtSave);
      },
    );

    it('config は編集できるキーだけを設定へ渡す', async () => {
      const updates: unknown[][] = [];
      const chat = await openChat({ settings: fakeSettingsProvider({}, updates) });
      await chat.post({ type: 'config', key: 'sandbox', value: 'read-only' });
      expect(updates).toEqual([['sandbox', 'read-only']]);
      await chat.post({ type: 'config', key: 'notAKey', value: 'x' });
      await chat.post({ type: 'config', key: 'sandbox', value: 123 });
      expect(updates).toHaveLength(1);
    });
  });

  /** `send` を送り、`turn/start` の応答を返して完了まで待つ。 */
  async function sendText(chat: OpenedChat, text: string): Promise<void> {
    const sending = chat.post({ type: 'send', text });
    await tick(10);
    chat.connection.resolveFirst('turn/start', {});
    await sending;
  }

  describe('webviewメッセージ: 送信とキュー', () => {
    it('send は空文字を無視し、本文があれば turn/start を送って作業記録へ通知する', async () => {
      const activities: unknown[] = [];
      const chat = await openChat({ onActivity: (a) => activities.push(a) });

      await chat.post({ type: 'send', text: '   ' });
      expect(requestsOf(chat, 'turn/start')).toHaveLength(0);

      await sendText(chat, 'テストを直して');
      const starts = requestsOf(chat, 'turn/start');
      expect(starts).toHaveLength(1);
      expect(JSON.stringify(starts[0]?.params)).toContain('テストを直して');
      expect(activities).toEqual([
        { sessionId: 'thread-A', cwd: '/workspace/root', kind: 'prompt', text: 'テストを直して' },
      ]);
      expect(stateOf(chat).busy).toBe(true);
    });

    it('応答中の send は待ち行列へ積み、取り出す・取り消すで元に戻る', async () => {
      const chat = await openChat();
      await sendText(chat, '最初の指示');
      chat.connection.notify('turn/started', { threadId: 'thread-A', turn: { id: 'turn-1' } });

      await chat.post({ type: 'send', text: '二つ目' });
      expect(stateOf(chat).queued.map((q) => q.text)).toEqual(['二つ目']);
      expect(requestsOf(chat, 'turn/start')).toHaveLength(1);

      await chat.post({ type: 'popLastQueuedForInput' });
      expect(stateOf(chat).queued).toHaveLength(0);
      expect(sentOfType(chat, 'restoreQueuedText').map((m) => m['text'])).toEqual(['二つ目']);

      // 空のときは何も返さない
      await chat.post({ type: 'popLastQueuedForInput' });
      expect(sentOfType(chat, 'restoreQueuedText')).toHaveLength(1);

      await chat.post({ type: 'send', text: '三つ目' });
      await chat.post({ type: 'cancelQueued', index: 0 });
      expect(stateOf(chat).queued).toHaveLength(0);
    });

    it('取り消しはidで照合し、同じ本文の2件が並んでも選んだ側だけを消す（Issue #2158）', async () => {
      const chat = await openChat();
      await sendText(chat, '最初の指示');
      chat.connection.notify('turn/started', { threadId: 'thread-A', turn: { id: 'turn-1' } });
      await chat.post({ type: 'send', text: '同じ本文' });
      await chat.post({ type: 'send', text: '同じ本文' });
      const view = chat.manager.controlSession(chat.threadId, { kind: 'queuedMessages' });
      const ids = (view.queued ?? []).map((q) => q.id);
      expect(ids).toHaveLength(2);
      expect(ids[0]).not.toBe(ids[1]);
      const keep = stateOf(chat).queued[0];

      // 位置のヒントが古くて0を指していても、2件目のidを消す
      const ok = chat.manager.controlSession(chat.threadId, {
        kind: 'cancelQueued',
        index: 0,
        queuedId: ids[1]!,
      });
      expect(ok).toEqual({ ok: true });
      expect(stateOf(chat).queued).toHaveLength(1);
      expect(stateOf(chat).queued[0]).toBe(keep);

      // 見つからないidは、同じ位置に別の指示がいても消さずに断る
      const gone = chat.manager.controlSession(chat.threadId, {
        kind: 'cancelQueued',
        index: 0,
        queuedId: ids[1]!,
      });
      expect(gone).toEqual({ ok: false, error: 'この指示は既に送られたか、取り消されています' });
      expect(stateOf(chat).queued).toHaveLength(1);
    });

    it('sendQueued と flushQueue は進行中のターンへ turn/steer で割り込む', async () => {
      const chat = await openChat();
      await sendText(chat, '最初の指示');
      chat.connection.notify('turn/started', { threadId: 'thread-A', turn: { id: 'turn-1' } });
      await chat.post({ type: 'send', text: '追加A' });
      await chat.post({ type: 'send', text: '追加B' });

      const first = chat.post({ type: 'sendQueued', index: 0 });
      await tick(10);
      chat.connection.resolveFirst('turn/steer', {});
      await first;
      expect(stateOf(chat).queued.map((q) => q.text)).toEqual(['追加B']);

      const second = chat.post({ type: 'flushQueue' });
      await tick(10);
      chat.connection.resolveFirst('turn/steer', {});
      await second;
      expect(stateOf(chat).queued).toHaveLength(0);
      const steers = requestsOf(chat, 'turn/steer');
      expect(steers).toHaveLength(2);
      expect(JSON.stringify(steers[0]?.params)).toContain('追加A');
      expect(JSON.stringify(steers[1]?.params)).toContain('追加B');
    });

    it('interrupt は進行中のターンへ turn/interrupt を送る', async () => {
      const chat = await openChat();
      await sendText(chat, '長い作業');
      chat.connection.notify('turn/started', { threadId: 'thread-A', turn: { id: 'turn-1' } });

      const interrupting = chat.post({ type: 'interrupt' });
      await tick(10);
      chat.connection.resolveFirst('turn/interrupt', {});
      await interrupting;
      expect(requestsOf(chat, 'turn/interrupt')).toHaveLength(1);
      expect(JSON.stringify(requestsOf(chat, 'turn/interrupt')[0]?.params)).toContain('turn-1');
    });

    it('compact は確認が通ったときだけ thread/compact/start を送る', async () => {
      const chat = await openChat();
      __mock.showWarningMessageAnswer = undefined;
      await chat.post({ type: 'compact' });
      expect(requestsOf(chat, 'thread/compact/start')).toHaveLength(0);

      __mock.showWarningMessageAnswer = '圧縮する';
      const compacting = chat.post({ type: 'compact' });
      await tick(10);
      chat.connection.resolveFirst('thread/compact/start', {});
      await compacting;
      expect(requestsOf(chat, 'thread/compact/start')).toHaveLength(1);
    });

    it('send の擬似コマンド /compact は引数を無視して圧縮する', async () => {
      const chat = await openChat();
      __mock.showWarningMessageAnswer = '圧縮する';
      const compacting = chat.post({ type: 'send', text: '/compact 余計な引数' });
      await tick(10);
      chat.connection.resolveFirst('thread/compact/start', {});
      await compacting;
      expect(requestsOf(chat, 'thread/compact/start')).toHaveLength(1);
      expect(requestsOf(chat, 'turn/start')).toHaveLength(0);
      expect(loggedWarnings.some((w) => w.includes('余計な引数'))).toBe(true);
    });

    it('send の擬似コマンド /btw は質問が空ならエラーを出し、会話へは何も送らない', async () => {
      const chat = await openChat();
      await chat.post({ type: 'send', text: '/btw' });
      expect(__mock.messages.errors.some((e) => String(e).includes('脇道の質問を入力'))).toBe(true);
      expect(requestsOf(chat, 'turn/start')).toHaveLength(0);
    });

    it('send の擬似コマンド /init は AGENTS.md の指示文を送る', async () => {
      const activities: unknown[] = [];
      const chat = await openChat({ onActivity: (a) => activities.push(a) });
      const sending = chat.post({ type: 'send', text: '/init' });
      await tick(10);
      chat.connection.resolveFirst('turn/start', {});
      await sending;
      const starts = requestsOf(chat, 'turn/start');
      expect(starts).toHaveLength(1);
      expect(JSON.stringify(starts[0]?.params)).toContain('AGENTS.md');
      expect(activities).toHaveLength(1);
    });

    it('send の擬似コマンド /clear は会話を閉じて新しい会話を開く', async () => {
      const chat = await openChat();
      const before = __mock.createdPanels.length;
      const clearing = chat.post({ type: 'send', text: '/clear' });
      await tick(10);
      chat.connection.resolveFirst('thread/start', { thread: { id: 'thread-B' } });
      await clearing;
      expect(__mock.createdPanels.length).toBe(before + 1);
      expect(chat.manager.isOpen('thread-A')).toBe(false);
      expect(chat.manager.isOpen('thread-B')).toBe(true);
    });

    it.each([true, false])(
      '確認オンで候補0件なら一覧のエラー有無に従う（エラー %s）',
      async (failed) => {
        __mock.setConfig('agent', {
          chat: { reflex: { enabled: true }, skillSelect: { confirmBeforeSend: true } },
        });
        Object.assign(vscode.window, { setStatusBarMessage: vi.fn() });
        const chat = await openChat();
        chat.panel.webview.simulateMessage({ type: 'ready' });
        await chat.post({
          type: 'attach',
          name: 'skill.png',
          dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        });
        const send = vi.spyOn(chat.session(), 'sendOrQueue').mockResolvedValue('sent');
        const pending = chat.post({ type: 'send', text: 'レビュー依頼' });
        await tick();
        chat.connection.resolveFirst('skills/list', {
          data: [{ skills: [], errors: failed ? [{ message: 'read failed' }] : [] }],
        });
        await pending;
        if (failed) {
          expect(send).not.toHaveBeenCalled();
          expect(sentOfType(chat, 'restoreQueuedText').at(-1)?.['text']).toBe('レビュー依頼');
          await flushStatePosts();
          expect(sentOfType(chat, 'state').at(-1)?.['state']).toMatchObject({
            attachments: [{ name: 'skill.png' }],
          });
        } else {
          expect(send).toHaveBeenCalledWith(
            'レビュー依頼',
            expect.anything(),
            [expect.objectContaining({ name: 'skill.png' })],
            undefined,
          );
        }
      },
    );

    it('確認オンなら返事だけの発言でも判定し、確認一覧を出す', async () => {
      __mock.setConfig('agent', {
        chat: { reflex: { enabled: true }, skillSelect: { confirmBeforeSend: true } },
      });
      Object.assign(vscode.window, { setStatusBarMessage: vi.fn() });
      const chat = await openChat();
      const classify = vi.spyOn(skillSelection, 'selectSkill').mockResolvedValue({ kind: 'none' });
      const pick = vi.fn((_items: readonly unknown[]): unknown => []);
      __mock.showQuickPickAnswer = pick;
      const send = vi.spyOn(chat.session(), 'sendOrQueue').mockResolvedValue('sent');

      const pending = chat.post({ type: 'send', text: 'はい' });
      await tick();
      chat.connection.resolveFirst('skills/list', {
        data: [{ skills: [{ name: 'review', path: '/skills/review/SKILL.md' }] }],
      });
      await pending;

      expect(classify).toHaveBeenCalledTimes(1);
      expect(pick.mock.calls.map(([items]) => items)).toEqual([
        [expect.objectContaining({ label: 'review', picked: false })],
      ]);
      expect(send.mock.calls.map(([text]) => text)).toEqual(['はい']);
    });

    it('明示選択と定型応答は判定を省き、先行する依頼の後ろに添付付きで送る', async () => {
      __mock.setConfig('agent', { chat: { reflex: { enabled: true } } });
      Object.assign(vscode.window, { setStatusBarMessage: vi.fn() });
      const chat = await openChat();
      const send = (text: string) => chat.post({ type: 'send', text });
      const classify = vi.spyOn(skillSelection, 'selectSkill');
      let finishJudging: (r: skillSelection.SkillSelectResult) => void = () => undefined;
      classify.mockReturnValue(
        new Promise((resolve) => {
          finishJudging = resolve;
        }),
      );
      const sendOrQueue = vi.spyOn(chat.session(), 'sendOrQueue').mockResolvedValue('sent');

      const ambiguous = 'レビューかコミットが必要か、候補を判断して';
      const pending = send(ambiguous);
      await tick();
      chat.connection.resolveFirst('skills/list', {
        data: [{ skills: [{ name: 'review', path: '/skills/review/SKILL.md' }] }],
      });
      await tick();
      expect(classify.mock.calls.map((call) => call[1])).toEqual([ambiguous]);

      const data = 'iVBORw0KGgo=';
      await chat.post({
        type: 'attach',
        name: 'skill.png',
        dataUrl: `data:image/png;base64,${data}`,
      });
      const explicit = send('$review この差分');
      const thanks = send('ありがとう');
      const reply = send('推奨で進めて');
      await tick();
      expect(sendOrQueue).not.toHaveBeenCalled();

      finishJudging({ kind: 'none' });
      await tick(15);
      chat.connection.resolveFirst('skills/list', {
        data: [{ skills: [{ name: 'review', path: '/skills/review/SKILL.md' }] }],
      });
      await Promise.all([pending, explicit, thanks, reply]);

      expect(classify).toHaveBeenCalledTimes(1);
      expect(
        sendOrQueue.mock.calls.map(([text, , attachments, skill]) => [text, attachments, skill]),
      ).toEqual([
        [ambiguous, [], undefined],
        [
          '$review この差分',
          [expect.objectContaining({ name: 'skill.png', data })],
          {
            name: 'review',
            path: '/skills/review/SKILL.md',
          },
        ],
        ['ありがとう', [], undefined],
        ['推奨で進めて', [], undefined],
      ]);
    });

    it('attach は添付を状態へ載せ、removeAttachment で外せる', async () => {
      const chat = await openChat();
      chat.panel.webview.simulateMessage({ type: 'ready' });
      await chat.post({
        type: 'attach',
        name: 'a.png',
        dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      });
      await flushStatePosts();
      const attachmentsOf = (): Array<{ id: string }> => {
        const states = sentOfType(chat, 'state');
        const last = states[states.length - 1]?.['state'] as { attachments: Array<{ id: string }> };
        return last.attachments;
      };
      expect(attachmentsOf()).toHaveLength(1);
      const id = attachmentsOf()[0]!.id;

      await chat.post({ type: 'removeAttachment', id });
      await flushStatePosts();
      expect(attachmentsOf()).toHaveLength(0);
    });

    it('selectAttachment で中身が差し替わり、resetAttachment で戻る（Issue #2341）', async () => {
      const chat = await openChat();
      chat.panel.webview.simulateMessage({ type: 'ready' });
      const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
      const selected = 'data:image/png;base64,iVBORw==';
      const region = {
        sourceWidth: 100,
        sourceHeight: 100,
        cropWidth: 50,
        cropHeight: 100,
        scale: 1,
      };
      await chat.post({ type: 'attach', name: 'a.png', dataUrl });
      await flushStatePosts();
      const attachmentOf = (): { id: string; dataUrl: string; note?: string } => {
        const states = sentOfType(chat, 'state');
        const last = states[states.length - 1]?.['state'] as {
          attachments: { id: string; dataUrl: string; note?: string }[];
        };
        return last.attachments[0]!;
      };
      const id = attachmentOf().id;

      await chat.post({ type: 'selectAttachment', id, dataUrl: selected, region });
      await flushStatePosts();
      expect(attachmentOf()).toMatchObject({ dataUrl: selected });
      expect(attachmentOf().note).toContain('範囲外の50%は送らない');

      await chat.post({ type: 'resetAttachment', id });
      await flushStatePosts();
      expect(attachmentOf()).toMatchObject({ dataUrl });
      expect(attachmentOf().note).toBeUndefined();
    });

    /** 1枚添えて`selectAttachment`を送り、そのまま送信したときにCLIへ渡る画像を返す。 */
    async function sendAfterSelection(overrides: Record<string, unknown>): Promise<unknown[]> {
      const chat = await openChat();
      chat.panel.webview.simulateMessage({ type: 'ready' });
      await chat.post({
        type: 'attach',
        name: 'a.png',
        dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      });
      await flushStatePosts();
      const states = sentOfType(chat, 'state');
      const last = states[states.length - 1]?.['state'] as { attachments: { id: string }[] };
      const id = last.attachments[0]!.id;
      await chat.post({ type: 'selectAttachment', id, ...SELECTION, ...overrides });
      await sendText(chat, '見て');
      const params = requestsOf(chat, 'turn/start')[0]!.params as {
        input: { type: string }[];
      };
      return params.input.filter((entry) => entry.type === 'image');
    }
    const ORIGINAL_IMAGE = { type: 'image', url: 'data:image/png;base64,iVBORw0KGgo=' };

    it.each(FAILING_SELECTIONS)(
      'selectAttachment が%sなら警告し、元の画像を送る',
      async (_name, overrides, reason) => {
        expect(await sendAfterSelection(overrides)).toEqual([ORIGINAL_IMAGE]);
        expect(__mock.messages.warnings).toEqual([
          expect.stringContaining(`添付の範囲を変えられません: ${reason}`),
        ]);
      },
    );

    it.each(MALFORMED_SELECTIONS)(
      'selectAttachment の%sときは無視し、元の画像を送る',
      async (_name, overrides) => {
        expect(await sendAfterSelection(overrides)).toEqual([ORIGINAL_IMAGE]);
        expect(__mock.messages.warnings).toEqual([]);
        // 例外は画面のハンドラが捕まえてエラー表示にするので、エラーが出ていないことで確かめる
        expect(__mock.messages.errors).toEqual([]);
      },
    );

    it('添付だけでも send は通り、dropRejected は例外なく終わる', async () => {
      const chat = await openChat();
      await chat.post({
        type: 'attach',
        name: 'a.png',
        dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      });
      await chat.post({ type: 'dropRejected', kind: 'folder' });
      await sendText(chat, '');
      expect(requestsOf(chat, 'turn/start')).toHaveLength(1);
    });
  });

  describe('webviewメッセージ: モードと拡張コマンド', () => {
    it('planMode は開始時の権限を読めていないとエラーにして入らない', async () => {
      const chat = await openChat();
      await chat.post({ type: 'planMode', on: true });
      expect(stateOf(chat).planMode).toBe(false);
      expect(__mock.messages.errors.some((e) => String(e).includes('計画モードに入れません'))).toBe(
        true,
      );
    });

    it('planMode は権限を読めていれば入って抜けられる', async () => {
      const chat = await openChat({}, 'thread-A', {
        approvalPolicy: 'on-request',
        sandbox: { type: 'workspaceWrite' },
      });
      await chat.post({ type: 'planMode', on: true });
      expect(stateOf(chat).planMode).toBe(true);
      await chat.post({ type: 'planMode', on: false });
      expect(stateOf(chat).planMode).toBe(false);
    });

    it('autoHandoff / autoHandoffAutoApprove は状態へ反映される', async () => {
      const chat = await openChat();

      await chat.post({ type: 'autoHandoff', on: true });
      expect(stateOf(chat).autoHandoff).toBe(true);
      await chat.post({ type: 'autoHandoffAutoApprove', on: true });
      expect(stateOf(chat).autoHandoffAutoApprove).toBe(true);
      await chat.post({ type: 'autoHandoff', on: false });
      expect(stateOf(chat).autoHandoff).toBe(false);
    });

    it('autoReply は ON で状態へ反映し、OFF で止める', async () => {
      const chat = await openChat();
      await chat.post({ type: 'autoReply', on: true });
      expect(stateOf(chat).autoReply).toBe(true);
      await chat.post({ type: 'autoReply', on: false });
      expect(stateOf(chat).autoReply).toBe(false);
    });

    it.each([
      ['workflowMenu', 'agent.workflows.menu'],
      ['teamWorkflow', 'agent.workflows.team'],
      ['workflowView', 'agent.workflows.view'],
      ['missionControl', 'agent.missionControl.open'],
      ['forgeHub', 'agent.forgeHub'],
      ['orchestratorMode', 'agent.taskRun.start'],
      ['openProgress', 'agent.openProgress'],
    ])('%s は %s を実行する', async (type, command) => {
      const chat = await openChat();
      await chat.post({ type });
      expect(__mock.executedCommands).toContain(command);
    });

    it('localReview は agent.localReview.start を実行する', async () => {
      const chat = await openChat();
      await chat.post({ type: 'localReview' });
      expect(__mock.executedCommands).toContain('agent.localReview.start');
    });

    it('claudeImport は設定のインポート欄を開く', async () => {
      const revealImportSection = vi.fn();
      const chat = await openChat({ revealImportSection });
      await chat.post({ type: 'claudeImport' });
      expect(revealImportSection).toHaveBeenCalledTimes(1);
    });
  });

  /** 保留中の要求が出るまで待って応答する（連鎖する要求を順に返すため）。 */
  async function answer(chat: OpenedChat, method: string, result: unknown): Promise<void> {
    await tick(20);
    chat.connection.resolveFirst(method, result);
  }

  describe('webviewメッセージ: 承認・問い合わせ・ループ', () => {
    it('approve は保留中の承認要求を、選んだ決定で解決する', async () => {
      const chat = await openChat();
      const responded = chat.connection.serverRequest(11, 'item/commandExecution/requestApproval', {
        threadId: 'thread-A',
        itemId: 'i1',
        command: 'ls',
        cwd: '/workspace/root',
      });
      await tick();
      expect(stateOf(chat).approvals).toHaveLength(1);

      await chat.post({ type: 'approve', requestId: 11, decision: 'accept' });
      await expect(responded).resolves.toEqual({ decision: 'accept' });
      expect(stateOf(chat).approvals).toHaveLength(0);
    });

    it('approve は不正な決定や requestId の欠けを無視する', async () => {
      const chat = await openChat();
      const responded = chat.connection.serverRequest(12, 'item/commandExecution/requestApproval', {
        threadId: 'thread-A',
        itemId: 'i1',
        command: 'ls',
        cwd: '/workspace/root',
      });
      await tick();
      await chat.post({ type: 'approve', requestId: 12, decision: 'bogus' });
      await chat.post({ type: 'approve', decision: 'accept' });
      expect(stateOf(chat).approvals).toHaveLength(1);
      await chat.post({ type: 'approve', requestId: 12, decision: 'decline' });
      await expect(responded).resolves.toEqual({ decision: 'decline' });
    });

    it('prompt は画面の回答を読み、問い合わせを閉じて応答する', async () => {
      const chat = await openChat();
      const responded = chat.connection.serverRequest(21, 'item/tool/requestUserInput', {
        threadId: 'thread-A',
        itemId: 'i1',
        turnId: 'turn-1',
        questions: [
          {
            id: 'q1',
            header: '色',
            question: '好きな色は？',
            isOther: false,
            isSecret: false,
            options: [{ label: '赤', description: '' }],
          },
        ],
      });
      await tick();
      expect(stateOf(chat).prompts).toHaveLength(1);

      // 型の合わない回答は読み捨てられ、問い合わせは残る
      await chat.post({ type: 'prompt', requestId: 21, submission: { action: 'bogus' } });
      await chat.post({ type: 'prompt', submission: { action: 'cancel' } });
      expect(stateOf(chat).prompts).toHaveLength(1);

      await chat.post({
        type: 'prompt',
        requestId: 21,
        submission: { action: 'submit', values: { q1: ['赤', 3], bad: 'x' } },
      });
      await expect(responded).resolves.toEqual({ answers: { q1: { answers: ['赤'] } } });
      expect(stateOf(chat).prompts).toHaveLength(0);
    });

    it('loop/start は計画が不正ならエラーを出し、正しければ初回の指示を送る', async () => {
      const chat = await openChat();
      await chat.post({ type: 'loop/start', plan: { initialPrompt: '', continuePrompt: '' } });
      expect(
        __mock.messages.errors.some((e) => String(e).includes('ループの継続指示と最大回数')),
      ).toBe(true);
      expect(requestsOf(chat, 'turn/start')).toHaveLength(0);

      await chat.post({
        type: 'loop/start',
        plan: { initialPrompt: '最初の指示', continuePrompt: '続けて', maxIterations: 2 },
      });
      await tick(20);
      const starts = requestsOf(chat, 'turn/start');
      expect(starts).toHaveLength(1);
      expect(JSON.stringify(starts[0]?.params)).toContain('最初の指示');
      expect(loggedInfos.some((m) => m.includes('ループ開始: 最大2回'))).toBe(true);
    });

    it('loop/stop はループを止める', async () => {
      const chat = await openChat();
      chat.panel.webview.simulateMessage({ type: 'ready' });
      await chat.post({
        type: 'loop/start',
        plan: { initialPrompt: '最初の指示', continuePrompt: '続けて', maxIterations: 3 },
      });
      await tick(20);
      await chat.post({ type: 'loop/stop' });
      await flushStatePosts();
      const states = sentOfType(chat, 'state');
      const loop = (states[states.length - 1]?.['state'] as { loop: { running: boolean } }).loop;
      expect(loop.running).toBe(false);
    });

    it('loop/planGoal はゴールの下書きの応答を必ず1回返す', async () => {
      const chat = await openChat();
      chat.panel.webview.simulateMessage({ type: 'ready' });
      await chat.post({ type: 'loop/planGoal', id: 7, text: '' });
      const replies = sentOfType(chat, 'loop/goalDraft');
      expect(replies).toHaveLength(1);
      expect(replies[0]?.['id']).toBe(7);
    });
  });

  describe('webviewメッセージ: 分岐・書き直し・再開', () => {
    it('fork は分岐先のスレッドを開く', async () => {
      const chat = await openChat();
      const forking = chat.post({ type: 'fork', turnId: 'turn-1' });
      await answer(chat, 'thread/fork', { thread: { id: 'thread-B' } });
      await answer(chat, 'thread/resume', { thread: { id: 'thread-B', turns: [] } });
      await forking;
      expect(JSON.stringify(requestsOf(chat, 'thread/fork')[0]?.params)).toContain('turn-1');
      expect(chat.manager.isOpen('thread-B')).toBe(true);
      expect(sentOfType(chat, 'forkFailed')).toHaveLength(0);
    });

    it('editResend は turnId が無ければ新しい会話を開いて書き直した指示を送る', async () => {
      const activities: unknown[] = [];
      const chat = await openChat({ onActivity: (a) => activities.push(a) });
      const resending = chat.post({ type: 'editResend', text: '書き直した指示' });
      await answer(chat, 'thread/start', { thread: { id: 'thread-B' } });
      await answer(chat, 'turn/start', {});
      await resending;
      expect(chat.manager.isOpen('thread-B')).toBe(true);
      const starts = requestsOf(chat, 'turn/start');
      expect(starts).toHaveLength(1);
      expect(JSON.stringify(starts[0]?.params)).toContain('書き直した指示');
      expect(JSON.stringify(starts[0]?.params)).toContain('thread-B');
      // 送れたときだけ編集欄を閉じさせる（Issue #2210）
      expect(sentOfType(chat, 'editResendResult')).toEqual([
        { type: 'editResendResult', ok: true },
      ]);
    });

    it('editResend は空の指示を送らない', async () => {
      const chat = await openChat();
      await chat.post({ type: 'editResend', text: '  ' });
      expect(requestsOf(chat, 'thread/start')).toHaveLength(1);
      expect(requestsOf(chat, 'thread/fork')).toHaveLength(0);
      // 送れなかったので編集欄は本文入りのまま残させる（Issue #2210）
      expect(sentOfType(chat, 'editResendResult')).toEqual([
        { type: 'editResendResult', ok: false },
      ]);
    });

    it('editResend は turnId があれば分岐して、分岐先へ書き直した指示を送る', async () => {
      const chat = await openChat();
      const resending = chat.post({ type: 'editResend', turnId: 'turn-1', text: '修正した指示' });
      await answer(chat, 'thread/fork', { thread: { id: 'thread-B' } });
      await answer(chat, 'thread/resume', { thread: { id: 'thread-B', turns: [] } });
      await answer(chat, 'turn/start', {});
      await resending;
      const starts = requestsOf(chat, 'turn/start');
      expect(starts).toHaveLength(1);
      expect(JSON.stringify(starts[0]?.params)).toContain('thread-B');
      expect(JSON.stringify(starts[0]?.params)).toContain('修正した指示');
      expect(sentOfType(chat, 'editResendResult')).toEqual([
        { type: 'editResendResult', ok: true },
      ]);
    });

    it('editResend のファイル復元は作業ディレクトリ・発言の特定ができないと失敗として報告する', async () => {
      const chat = await openChat();
      await chat.post({ type: 'editResend', text: '直す', restoreFiles: true });
      expect(
        __mock.messages.errors.some((e) =>
          String(e).includes('復元対象の発言または作業ディレクトリ'),
        ),
      ).toBe(true);
      await chat.post({
        type: 'editResend',
        text: '直す',
        restoreFiles: true,
        messageId: 'no-such-message',
        turnId: 'turn-1',
      });
      expect(
        __mock.messages.errors.some((e) =>
          String(e).includes('会話とファイルの戻り先が一致しません'),
        ),
      ).toBe(true);
      expect(sentOfType(chat, 'editResendResult')).toEqual([
        { type: 'editResendResult', ok: false },
        { type: 'editResendResult', ok: false },
      ]);
    });

    it('resume の失敗は理由を出して復元失敗の状態にする', async () => {
      const chat = await openChat();
      const resuming = chat.post({ type: 'resume' });
      await tick(20);
      chat.connection.rejectFirst('thread/resume', 'no rollout found for thread id thread-A');
      await resuming;
      expect(stateOf(chat).restore?.state).toBe('failed');
      expect(__mock.messages.errors).toHaveLength(1);
    });

    it('resume は読み込み中の会話には重ねて要求しない', async () => {
      const chat = await openChat();
      const first = chat.post({ type: 'resume' });
      await tick(20);
      expect(stateOf(chat).restore?.state).toBe('loading');
      await chat.post({ type: 'resume' });
      expect(requestsOf(chat, 'thread/resume')).toHaveLength(1);
      chat.connection.rejectFirst('thread/resume', 'boom');
      await first;
    });
  });

  describe('webviewメッセージ: ファイル・URL・出力', () => {
    it('requestFiles は @ 候補を files で返し、query が文字列でなければ返さない', async () => {
      const chat = await openChat();
      await chat.post({ type: 'requestFiles', query: 'src' });
      expect(sentOfType(chat, 'files')).toEqual([{ type: 'files', query: 'src', files: [] }]);
      await chat.post({ type: 'requestFiles', query: 5 });
      expect(sentOfType(chat, 'files')).toHaveLength(1);
    });

    it('requestImage は会話に無いパスの画像を返さない', async () => {
      const chat = await openChat();
      await chat.post({ type: 'requestImage', path: '/etc/passwd' });
      expect(sentOfType(chat, 'imageData')).toHaveLength(0);
    });

    it('openUrl は https を外部ブラウザへ渡し、javascript: は渡さない', async () => {
      const chat = await openChat();
      await chat.post({ type: 'openUrl', url: 'https://example.com/docs' });
      expect(__mock.openedExternalUris).toHaveLength(1);
      await chat.post({ type: 'openUrl', url: 'javascript:alert(1)' });
      await chat.post({ type: 'openUrl', url: 'command:workbench.action.reloadWindow' });
      expect(__mock.openedExternalUris).toHaveLength(1);
      expect(__mock.executedCommands).not.toContain('workbench.action.reloadWindow');
    });

    it('insertCode は選択範囲ごとに差し替え、エディタが無ければ案内する', async () => {
      const chat = await openChat();
      const replaced: unknown[][] = [];
      const editor = {
        selections: ['選択1', '選択2'],
        edit: async (callback: (builder: { replace: (...args: unknown[]) => void }) => void) => {
          callback({ replace: (...args: unknown[]) => void replaced.push(args) });
          return true;
        },
      };
      const spy = vi.spyOn(vscode.window, 'activeTextEditor', 'get');
      spy.mockReturnValue(editor as never);
      await chat.post({ type: 'insertCode', code: 'const a = 1;' });
      expect(replaced).toEqual([
        ['選択1', 'const a = 1;'],
        ['選択2', 'const a = 1;'],
      ]);

      spy.mockReturnValue(undefined);
      await chat.post({ type: 'insertCode', code: 'const a = 1;' });
      expect(__mock.messages.infos).toContain('挿入先のエディタが開かれていません');
    });

    it('openCodeFile は保存前の文書としてコードを開く', async () => {
      const chat = await openChat();
      await chat.post({ type: 'openCodeFile', code: 'print(1)', lang: 'python' });
      expect(__mock.untitledDocumentContents).toEqual(['print(1)']);
    });

    it('exportTranscript は会話が空なら取り出せないと案内する', async () => {
      const chat = await openChat();
      await chat.post({ type: 'exportTranscript' });
      expect(__mock.messages.infos).toContain('会話がまだ無いため取り出せません');
    });

    it('openItemOutput は退避された全文が無ければ警告し、itemId が無ければ何もしない', async () => {
      const chat = await openChat();
      await chat.post({ type: 'openItemOutput', itemId: 'item-1' });
      expect(__mock.messages.warnings.some((w) => w.includes('ツール出力の全文を読めません'))).toBe(
        true,
      );
      const before = __mock.messages.warnings.length;
      await chat.post({ type: 'openItemOutput' });
      expect(__mock.messages.warnings).toHaveLength(before);
    });

    it('存在しない差分を指す openDiffFile / openDiffEditor / revertDiff は何も起こさない', async () => {
      const chat = await openChat();
      for (const type of ['openDiffFile', 'openDiffEditor', 'revertDiff']) {
        await chat.post({ type, itemId: 'ghost', diffIndex: 0 });
      }
      expect(__mock.executedCommands).not.toContain('agent.localReview.registerDiff');
      expect(__mock.messages.warnings).toHaveLength(0);
      expect(loggedErrors).toHaveLength(0);
    });
  });

  describe('webviewメッセージ: 設定・画面の再構築', () => {
    it('config の model は会話ごとの設定へ入れて状態を再送する（共有設定は更新しない）', async () => {
      const updates: unknown[][] = [];
      const chat = await openChat({ settings: fakeSettingsProvider({}, updates) });
      chat.panel.webview.simulateMessage({ type: 'ready' });
      const before = sentOfType(chat, 'state').length;
      await chat.post({ type: 'config', key: 'model', value: 'gpt-x' });
      await chat.post({ type: 'config', key: 'reasoningEffort', value: 'high' });
      await flushStatePosts();
      expect(updates).toHaveLength(0);
      const states = sentOfType(chat, 'state');
      expect(states.length).toBeGreaterThan(before);
    });

    it('stateFull は差し分ではなく会話の全量を送り直す', async () => {
      const chat = await openChat();
      chat.panel.webview.simulateMessage({ type: 'ready' });
      await sendText(chat, '最初の指示');
      chat.connection.notify('item/completed', {
        threadId: 'thread-A',
        turnId: 'turn-1',
        item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: '最初の指示' }] },
      });
      await flushStatePosts();
      const before = sentOfType(chat, 'state').length;
      await chat.post({ type: 'stateFull' });
      const states = sentOfType(chat, 'state');
      expect(states.length).toBe(before + 1);
      const last = states[states.length - 1] as {
        items: { mode: string; items: Array<{ kind: string }> };
      };
      expect(last.items.mode).toBe('full');
      expect(last.items.items.some((i) => i.kind === 'userMessage')).toBe(true);
    });

    it('ready は設定・ループの自動ゴール・お気に入り・入力候補を送り直す', async () => {
      const chat = await openChat();
      const loading = chat.post({ type: 'ready' });
      await answer(chat, 'skills/list', {
        data: [
          {
            cwd: '/workspace/root',
            skills: [{ name: 'my-skill', description: '手順書', enabled: true, path: '/s' }],
            errors: [],
          },
        ],
      });
      await loading;
      expect(sentOfType(chat, 'loopAutoGoal')).toHaveLength(1);
      const commands = sentOfType(chat, 'commands');
      expect(commands).toHaveLength(1);
      const names = (commands[0]?.['commands'] as Array<{ name: string }>).map((c) => c.name);
      expect(names).toEqual(expect.arrayContaining(['compact', 'init', 'btw', 'clear']));
    });

    it('ready はスキル一覧を取れなくても擬似コマンドだけは候補に出す', async () => {
      const chat = await openChat();
      const loading = chat.post({ type: 'ready' });
      await tick(20);
      chat.connection.rejectFirst('skills/list', 'unavailable');
      await loading;
      const commands = sentOfType(chat, 'commands');
      expect(commands).toHaveLength(1);
      const names = (commands[0]?.['commands'] as Array<{ name: string }>).map((c) => c.name);
      expect(names).toContain('compact');
      expect(loggedWarnings.some((w) => w.includes('スキル一覧を取得できませんでした'))).toBe(true);
    });
  });

  /** レビューの2回のQuickPickへ、対象と出し先を順に答える。 */
  function answerReviewPicks(targetKind: string, delivery: string | undefined): void {
    __mock.showQuickPickAnswer = (items) => {
      const list = items as Array<Record<string, unknown>>;
      if (list.some((i) => 'targetKind' in i)) {
        return list.find((i) => i['targetKind'] === targetKind);
      }
      return delivery === undefined ? undefined : list.find((i) => i['delivery'] === delivery);
    };
  }

  describe('レビュー', () => {
    it('対象の選択をやめたら review/start を送らない', async () => {
      const chat = await openChat();
      __mock.showQuickPickAnswer = () => undefined;
      await chat.post({ type: 'review' });
      expect(requestsOf(chat, 'review/start')).toHaveLength(0);
    });

    it('未コミットの変更を会話の中でレビューすると review/start を送り、busy にする', async () => {
      const chat = await openChat();
      answerReviewPicks('uncommittedChanges', 'inline');
      const reviewing = chat.post({ type: 'review' });
      await tick(20);
      const starts = requestsOf(chat, 'review/start');
      expect(starts).toHaveLength(1);
      expect(starts[0]?.params).toMatchObject({
        threadId: 'thread-A',
        target: { type: 'uncommittedChanges' },
      });
      expect(stateOf(chat).busy).toBe(true);
      chat.connection.resolveFirst('review/start', { reviewThreadId: 'thread-A' });
      await reviewing;
      expect(loggedInfos.some((m) => m.includes('レビューを開始しました: thread-A (inline)'))).toBe(
        true,
      );
    });

    it('自由記述の指示文をレビュー対象として渡す', async () => {
      const chat = await openChat();
      answerReviewPicks('custom', 'inline');
      __mock.showInputBoxAnswer = '例外処理だけ見て';
      const reviewing = chat.post({ type: 'review' });
      await tick(20);
      expect(JSON.stringify(requestsOf(chat, 'review/start')[0]?.params)).toContain(
        '例外処理だけ見て',
      );
      chat.connection.resolveFirst('review/start', { reviewThreadId: 'thread-A' });
      await reviewing;
    });

    it('入力欄をキャンセルすると送らず、読み取れない入力はエラーにして中止する', async () => {
      const chat = await openChat();
      answerReviewPicks('custom', 'inline');
      __mock.showInputBoxAnswer = undefined;
      await chat.post({ type: 'review' });
      expect(requestsOf(chat, 'review/start')).toHaveLength(0);
      expect(__mock.messages.errors).toHaveLength(0);

      __mock.showInputBoxAnswer = '   ';
      await chat.post({ type: 'review' });
      expect(requestsOf(chat, 'review/start')).toHaveLength(0);
      expect(__mock.messages.errors).toContain('レビューの対象を読み取れませんでした');
    });

    it('出し先の選択をやめたら送らない', async () => {
      const chat = await openChat();
      answerReviewPicks('uncommittedChanges', undefined);
      await chat.post({ type: 'review' });
      expect(requestsOf(chat, 'review/start')).toHaveLength(0);
    });

    it('インラインのレビュー開始に失敗するとエラーを出し、busy を戻す', async () => {
      const chat = await openChat();
      answerReviewPicks('uncommittedChanges', 'inline');
      const reviewing = chat.post({ type: 'review' });
      await tick(20);
      chat.connection.rejectFirst('review/start', 'review failed');
      await reviewing;
      expect(stateOf(chat).busy).toBe(false);
      expect(__mock.messages.errors.some((e) => String(e).includes('review failed'))).toBe(true);
    });

    it('別タブのレビューは返ってきたレビュースレッドを thread/resume で開く', async () => {
      const chat = await openChat();
      answerReviewPicks('uncommittedChanges', 'detached');
      const reviewing = chat.post({ type: 'review' });
      await tick(20);
      chat.connection.resolveFirst('review/start', { reviewThreadId: 'thread-R' });
      await tick(30);
      const resumes = requestsOf(chat, 'thread/resume');
      expect(resumes).toHaveLength(1);
      expect(resumes[0]?.params).toMatchObject({ threadId: 'thread-R' });
      chat.connection.resolveFirst('thread/resume', { thread: { id: 'thread-R' } });
      await reviewing;
      expect(loggedInfos.some((m) => m.includes('thread-R (detached)'))).toBe(true);
    });
  });

  describe('名前の変更とクリア', () => {
    it('renameActive は会話が無ければ案内だけを出す', async () => {
      const { manager } = createManager();
      await manager.renameActive();
      expect(__mock.messages.infos).toContain('名前を変更するCodex画面を開いてください');
    });

    it('renameActive は入力した名前を前後を除いて thread/name/set へ送る', async () => {
      const chat = await openChat();
      __mock.showInputBoxAnswer = '  新しい名前  ';
      const renaming = chat.manager.renameActive();
      await tick(20);
      const sets = requestsOf(chat, 'thread/name/set');
      expect(sets).toHaveLength(1);
      expect(sets[0]?.params).toEqual({ threadId: 'thread-A', name: '新しい名前' });
      chat.connection.resolveFirst('thread/name/set', {});
      await renaming;
      expect(stateOf(chat).name).toBe('新しい名前');
    });

    it('renameActive は入力をやめたときと同じ名前のときは何も送らない', async () => {
      const chat = await openChat();
      __mock.showInputBoxAnswer = undefined;
      await chat.manager.renameActive();
      __mock.showInputBoxAnswer = '';
      await chat.manager.renameActive();
      expect(requestsOf(chat, 'thread/name/set')).toHaveLength(0);
    });

    it('renameActive の保存に失敗するとエラーを出す', async () => {
      const chat = await openChat();
      __mock.showInputBoxAnswer = '名前';
      const renaming = chat.manager.renameActive();
      await tick(20);
      chat.connection.rejectFirst('thread/name/set', 'name rejected');
      await renaming;
      expect(__mock.messages.errors.some((e) => String(e).includes('name rejected'))).toBe(true);
    });

    it('clearActive は会話が無ければ案内だけを出す', async () => {
      const { manager } = createManager();
      await manager.clearActive();
      expect(__mock.messages.infos).toContain('クリアするCodex画面を開いてください');
    });

    it('clearActive は待機中の会話を閉じて、同じフォルダで新しい会話を始める', async () => {
      const chat = await openChat();
      const clearing = chat.manager.clearActive();
      await tick(20);
      const starts = requestsOf(chat, 'thread/start');
      expect(starts).toHaveLength(2);
      expect(JSON.stringify(starts[1]?.params)).toContain('/workspace/root');
      chat.connection.resolveFirst('thread/start', { thread: { id: 'thread-B' } });
      await clearing;
      expect(chat.manager.isOpen('thread-A')).toBe(false);
      expect(chat.manager.isOpen('thread-B')).toBe(true);
    });

    it('clearActive は応答の途中で確認を断られたら何も閉じない', async () => {
      const chat = await openChat();
      const sending = chat.post({ type: 'send', text: '作業して' });
      await tick(10);
      chat.connection.resolveFirst('turn/start', {});
      await sending;
      chat.connection.notify('turn/started', { threadId: 'thread-A', turn: { id: 'turn-1' } });
      expect(stateOf(chat).busy).toBe(true);

      __mock.showWarningMessageAnswer = undefined;
      await chat.manager.clearActive();
      expect(requestsOf(chat, 'thread/start')).toHaveLength(1);
      expect(chat.manager.isOpen('thread-A')).toBe(true);
    });

    it('入力欄の /clear は引数を無視した旨を記録して会話を作り直す', async () => {
      const chat = await openChat();
      const clearing = chat.post({ type: 'send', text: '/clear 余計な引数' });
      await tick(20);
      expect(loggedWarnings.some((w) => w.includes('余計な引数'))).toBe(true);
      chat.connection.resolveFirst('thread/start', { thread: { id: 'thread-B' } });
      await clearing;
      expect(chat.manager.isOpen('thread-A')).toBe(false);
    });
  });

  describe('使用量とレビュー指摘の送信', () => {
    it('readUsage は account/rateLimits/read の応答を使用量にして返す', async () => {
      const { manager, connection } = createManager();
      const reading = manager.readUsage();
      await tick(20);
      connection.resolveFirst('account/rateLimits/read', {
        rateLimits: {
          primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_900_000_000 },
        },
      });
      const usage = await reading;
      expect(usage).toMatchObject({ usedPercent: 42, windowMinutes: 300 });
    });

    it('readUsage は取得に失敗すると警告を残して undefined を返す', async () => {
      const { manager, connection } = createManager();
      const reading = manager.readUsage();
      await tick(20);
      connection.rejectFirst('account/rateLimits/read', 'offline');
      await expect(reading).resolves.toBeUndefined();
      expect(loggedWarnings.some((w) => w.includes('使用量を取得できませんでした'))).toBe(true);
    });

    it('sendReviewFeedback は開いていない会話には送らず sessionUnavailable を返す', async () => {
      const chat = await openChat();
      await expect(chat.manager.sendReviewFeedback('thread-none', '指摘')).resolves.toBe(
        'sessionUnavailable',
      );
      expect(requestsOf(chat, 'turn/start')).toHaveLength(0);
    });

    it('sendReviewFeedback は明示された会話へ1回送って sent を返し、作業記録へ通知する', async () => {
      const activities: unknown[] = [];
      const chat = await openChat({ onActivity: (a) => activities.push(a) });
      const delivering = chat.manager.sendReviewFeedback('thread-A', 'ここを直して');
      await tick(20);
      const starts = requestsOf(chat, 'turn/start');
      expect(starts).toHaveLength(1);
      expect(JSON.stringify(starts[0]?.params)).toContain('ここを直して');
      chat.connection.resolveFirst('turn/start', {});
      await expect(delivering).resolves.toBe('sent');
      expect(activities).toHaveLength(1);
    });

    it('sendReviewFeedback は送信に失敗すると deliveryFailed を返してエラーを出す', async () => {
      const chat = await openChat();
      const delivering = chat.manager.sendReviewFeedback('thread-A', 'ここを直して');
      await tick(20);
      chat.connection.rejectFirst('turn/start', 'send failed');
      await expect(delivering).resolves.toBe('deliveryFailed');
      expect(__mock.messages.errors.some((e) => String(e).includes('send failed'))).toBe(true);
    });
  });

  describe('脇道の質問と引き継ぎの入口', () => {
    const FORK_RESULT = {
      thread: {
        id: 'th-side-1',
        name: null,
        turns: [
          {
            id: 'turn-1',
            items: [
              { type: 'agentMessage', id: 'item-2', text: '元の返事', phase: 'final_answer' },
            ],
          },
        ],
      },
      approvalPolicy: 'on-request',
      sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
    };

    it('/btw は元の会話を変えず、forkした別スレッドへ質問を送る', async () => {
      const chat = await openChat();
      const asking = chat.post({ type: 'send', text: '/btw 今のタイムゾーンは？' });
      await tick(20);
      expect(requestsOf(chat, 'thread/fork')).toHaveLength(1);
      chat.connection.resolveFirst('thread/fork', FORK_RESULT);
      await tick(20);
      resolveDefaults(chat, FORK_RESULT);
      await tick(20);
      const starts = requestsOf(chat, 'turn/start');
      expect(starts).toHaveLength(1);
      expect(starts[0]?.params).toMatchObject({ threadId: 'th-side-1' });
      expect(JSON.stringify(starts[0]?.params)).toContain('今のタイムゾーンは？');
      chat.connection.resolveFirst('turn/start', {});
      await asking;
      expect(chat.manager.isOpen('th-side-1')).toBe(true);
      expect(stateOf(chat).items).toEqual([]);
    });

    it('/btw は fork の応答を読めないとエラーを出し、質問は送らない', async () => {
      const chat = await openChat();
      const asking = chat.post({ type: 'send', text: '/btw 質問' });
      await tick(20);
      chat.connection.resolveFirst('thread/fork', {});
      await asking;
      expect(__mock.messages.errors.some((e) => String(e).includes('脇道のスレッドid'))).toBe(true);
      expect(requestsOf(chat, 'turn/start')).toHaveLength(0);
    });

    it('/btw は質問の送信に失敗するとエラーを出す', async () => {
      const chat = await openChat();
      const asking = chat.post({ type: 'send', text: '/btw 質問' });
      await tick(20);
      chat.connection.resolveFirst('thread/fork', FORK_RESULT);
      await tick(20);
      resolveDefaults(chat, FORK_RESULT);
      await tick(20);
      chat.connection.rejectFirst('turn/start', 'side send failed');
      await asking;
      expect(__mock.messages.errors.some((e) => String(e).includes('side send failed'))).toBe(true);
    });

    it('handoffToNewSession は会話が選ばれていなければ理由を出す', async () => {
      const { manager } = createManager();
      await manager.handoffToNewSession();
      expect(__mock.messages.infos.some((m) => m.includes('引き継ぐ会話が選ばれていません'))).toBe(
        true,
      );
      expect(loggedInfos.some((m) => m.includes('引き継ぐ会話が選ばれていません'))).toBe(true);
    });

    it('discussWithWebGpt は会話が開かれていなければエラーを出す', async () => {
      const { manager } = createManager();
      await manager.discussWithWebGpt();
      expect(
        __mock.messages.errors.some((m) => m.includes('議論するCodexの会話を開いてください')),
      ).toBe(true);
    });
  });

  describe('統括ページからの問い合わせへの回答（Issue #2135）', () => {
    const ask = (chat: OpenedChat, id: number, isSecret = false): Promise<unknown> =>
      chat.connection.serverRequest(id, 'item/tool/requestUserInput', {
        threadId: 'thread-A',
        itemId: 'i1',
        turnId: 'turn-1',
        questions: [
          {
            id: 'q1',
            header: '色',
            question: '好きな色は？',
            isOther: true,
            isSecret,
            options: [{ label: '赤', description: '' }],
          },
        ],
      });
    const answer = (chat: OpenedChat, id: string, value: string) =>
      chat.manager.controlSession(chat.threadId, {
        kind: 'answerPrompt',
        pendingRequestId: id,
        submission: { action: 'submit', values: { q1: [value] } },
      });

    it('問い合わせだけでも承認待ちになり、中身に入力欄が載る', async () => {
      const chat = await openChat();
      void ask(chat, 21);
      await tick();
      expect(chat.manager.managedSessions()[0]?.activity).toBe('approvalPending');
      const detail = chat.manager.controlSession(chat.threadId, { kind: 'approvalDetail' });
      expect(detail.approvals?.[0]).toMatchObject({
        requestId: '21',
        kind: 'codexPrompt',
        decidable: false,
        answer: 'text',
        fields: [{ id: 'q1', options: [{ value: '赤', label: '赤' }], allowOther: true }],
      });
    });

    it('統括から答えると応答が返り、同じ項目への2回目は既に回答済みになる', async () => {
      const chat = await openChat();
      const responded = ask(chat, 22);
      await tick();
      expect(answer(chat, '22', '赤')).toEqual({ ok: true });
      await expect(responded).resolves.toEqual({ answers: { q1: { answers: ['赤'] } } });
      expect(answer(chat, '22', '青')).toEqual({ ok: false, error: 'この項目は既に回答済みです' });
    });

    it('タブで答えた後・別経路で解決された後は、統括からの回答を既に回答済みで断る', async () => {
      const chat = await openChat();
      const responded = ask(chat, 23);
      void ask(chat, 24);
      await tick();
      await chat.post({
        type: 'prompt',
        requestId: 23,
        submission: { action: 'submit', values: { q1: ['赤'] } },
      });
      await expect(responded).resolves.toEqual({ answers: { q1: { answers: ['赤'] } } });
      chat.connection.notify('serverRequest/resolved', { threadId: 'thread-A', requestId: 24 });
      await tick();
      expect(answer(chat, '23', '青')).toEqual({ ok: false, error: 'この項目は既に回答済みです' });
      expect(answer(chat, '24', '青')).toEqual({ ok: false, error: 'この項目は既に回答済みです' });
      expect(stateOf(chat).prompts).toHaveLength(0);
    });

    it('伏せ字の欄は統括から値を送らせず、断るだけを通す', async () => {
      const chat = await openChat();
      void ask(chat, 25, true);
      await tick();
      expect(answer(chat, '25', 'pw').ok).toBe(false);
      expect(stateOf(chat).prompts).toHaveLength(1);
      const decline = chat.manager.controlSession(chat.threadId, {
        kind: 'answerPrompt',
        pendingRequestId: '25',
        submission: { action: 'decline', values: {} },
      });
      expect(decline).toEqual({ ok: true });
      expect(stateOf(chat).prompts).toHaveLength(0);
    });
  });

  describe('統括ページからの脇道の質問', () => {
    const FORK_RESULT = {
      thread: { id: 'th-side-2', name: null, turns: [] },
      approvalPolicy: 'on-request',
      sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
    };

    function askSide(chat: OpenedChat, text: string): { id: string } {
      const result = chat.manager.controlSession(chat.threadId, { kind: 'sideQuestion', text });
      if (!result.ok || result.sideQuestion === undefined) {
        throw new Error(`質問を受け付けなかった: ${JSON.stringify(result)}`);
      }
      return { id: result.sideQuestion.id };
    }

    function resultOf(chat: OpenedChat, id: string): Record<string, unknown> {
      const result = chat.manager.controlSession(chat.threadId, {
        kind: 'sideQuestionResult',
        sideQuestionId: id,
      });
      if (!result.ok || result.sideQuestion === undefined) {
        throw new Error(`結果を取れなかった: ${JSON.stringify(result)}`);
      }
      return { ...result.sideQuestion };
    }

    it('forkした別スレッドの回答を返し、タブも本流の会話の項目も増やさない', async () => {
      const chat = await openChat();
      const { id } = askSide(chat, '今どこまで進んだ？');
      await tick(20);
      expect(requestsOf(chat, 'thread/fork')).toHaveLength(1);
      chat.connection.resolveFirst('thread/fork', FORK_RESULT);
      await tick(20);
      resolveDefaults(chat, FORK_RESULT);
      await tick(20);
      const starts = requestsOf(chat, 'turn/start');
      expect(starts).toHaveLength(1);
      expect(starts[0]?.params).toMatchObject({ threadId: 'th-side-2' });
      chat.connection.resolveFirst('turn/start', {});
      await tick(20);
      expect(resultOf(chat, id)['status']).toBe('running');

      chat.connection.notify('turn/started', { threadId: 'th-side-2', turn: { id: 'side-turn' } });
      chat.connection.notify('item/completed', {
        threadId: 'th-side-2',
        turnId: 'side-turn',
        item: { type: 'agentMessage', id: 'a1', text: '  半分終わった  ', phase: 'final_answer' },
      });
      chat.connection.notify('turn/completed', {
        threadId: 'th-side-2',
        turn: { id: 'side-turn', status: 'completed' },
      });
      await tick(20);
      expect(resultOf(chat, id)).toMatchObject({ status: 'done', answer: '半分終わった' });
      expect(chat.manager.isOpen('th-side-2')).toBe(false);
      expect(stateOf(chat).items).toEqual([]);
    });

    it('回答が空のまま終わると failed にする', async () => {
      const chat = await openChat();
      const { id } = askSide(chat, '質問');
      await tick(20);
      chat.connection.resolveFirst('thread/fork', FORK_RESULT);
      await tick(20);
      resolveDefaults(chat, FORK_RESULT);
      await tick(20);
      chat.connection.resolveFirst('turn/start', {});
      await tick(20);
      chat.connection.notify('turn/started', { threadId: 'th-side-2', turn: { id: 'side-turn' } });
      chat.connection.notify('turn/completed', {
        threadId: 'th-side-2',
        turn: { id: 'side-turn', status: 'completed' },
      });
      await tick(20);
      expect(resultOf(chat, id)).toMatchObject({
        status: 'failed',
        error: '脇道の質問に回答が返りませんでした',
      });
    });

    it('fork に失敗すると failed にして理由を返し、同じ会話へ続けて質問できる', async () => {
      const chat = await openChat();
      const { id } = askSide(chat, '質問');
      const busy = chat.manager.controlSession(chat.threadId, {
        kind: 'sideQuestion',
        text: '重ねて質問',
      });
      expect(busy).toEqual({ ok: false, error: 'この会話は前の脇道の質問の回答待ちです' });
      await tick(20);
      chat.connection.rejectFirst('thread/fork', 'fork refused');
      await tick(20);
      expect(resultOf(chat, id)).toMatchObject({ status: 'failed' });
      expect(String(resultOf(chat, id)['error'])).toContain('fork refused');
      expect(() => askSide(chat, '次の質問')).not.toThrow();
    });

    it('fork の応答を読めなければ failed にする', async () => {
      const chat = await openChat();
      const { id } = askSide(chat, '質問');
      await tick(20);
      chat.connection.resolveFirst('thread/fork', {});
      await tick(20);
      expect(resultOf(chat, id)).toMatchObject({ status: 'failed' });
      expect(String(resultOf(chat, id)['error'])).toContain('脇道のスレッドid');
      expect(requestsOf(chat, 'turn/start')).toHaveLength(0);
    });

    it('脇道のスレッドから来た承認要求は人に聞かず拒否する', async () => {
      const chat = await openChat();
      askSide(chat, '質問');
      await tick(20);
      chat.connection.resolveFirst('thread/fork', FORK_RESULT);
      await tick(20);
      const responded = chat.connection.serverRequest(21, 'item/commandExecution/requestApproval', {
        threadId: 'th-side-2',
        itemId: 'i1',
        command: 'rm -rf /',
        cwd: '/workspace/root',
      });
      await tick(20);
      await expect(responded).resolves.toEqual({ decision: 'decline' });
      expect(stateOf(chat).approvals).toHaveLength(0);
    });
  });

  describe('セカンドオピニオンとWebGPT議論の入口', () => {
    it('secondOpinion は候補の選択をやめたらセッションを開かない', async () => {
      const chat = await openChat();
      __mock.showQuickPickAnswer = () => undefined;
      await chat.post({ type: 'secondOpinion' });
      expect(requestsOf(chat, 'thread/start')).toHaveLength(1);
      expect(__mock.messages.errors).toHaveLength(0);
    });

    it('続けられる相談が無いときは、追加の相談・材料更新・下書き・承認のどれも案内を出して止まる', async () => {
      const chat = await openChat();
      await chat.post({ type: 'secondOpinionContinue' });
      expect(__mock.messages.infos).toContain(
        'この会話で続けられる相談はありません（もう一度セカンドオピニオンを実行してください）',
      );
      expect(sentOfType(chat, 'secondOpinionAdvisor')).toEqual([
        { type: 'secondOpinionAdvisor', itemId: undefined, canUpdateMaterial: false },
      ]);

      await chat.post({ type: 'secondOpinionUpdateMaterial' });
      await chat.post({ type: 'secondOpinionDraft' });
      await tick(10);
      expect(sentOfType(chat, 'secondOpinionAdvisor')).toHaveLength(3);

      await chat.post({ type: 'secondOpinionApprove' });
      await tick(10);
      expect(__mock.messages.infos).toContain(
        '送れる指示の下書きがありません（「メインAIへの指示を作る」から作成してください）',
      );
    });

    it('secondOpinionStop は実行中でない項目なら、見つからなかったことを記録するだけにする', async () => {
      const chat = await openChat();
      await chat.post({ type: 'secondOpinionStop', itemId: 'secondOpinion:none' });
      expect(loggedInfos.some((m) => m.includes('停止の対象が見つかりませんでした'))).toBe(true);
    });

    it('handoffToNewSession は履歴の解決口が無ければ引き継がず、旧タブを残す', async () => {
      const chat = await openChat();
      await chat.post({ type: 'handoffToNewSession' });
      expect(loggedWarnings.some((m) => m.includes('引き継ぎに必要な履歴の解決口'))).toBe(true);
      expect(requestsOf(chat, 'thread/start')).toHaveLength(1);
      expect(chat.manager.isOpen('thread-A')).toBe(true);
    });

    it('webGptDiscussion は応答中なら完了後にやり直すよう案内して始めない', async () => {
      const chat = await openChat();
      const sending = chat.post({ type: 'send', text: '作業して' });
      await tick(10);
      chat.connection.resolveFirst('turn/start', {});
      await sending;
      expect(stateOf(chat).busy).toBe(true);

      await chat.post({ type: 'webGptDiscussion' });
      await tick(20);
      expect(
        __mock.messages.errors.some((e) => String(e).includes('Codexの応答と送信待ちの完了後')),
      ).toBe(true);
      expect(requestsOf(chat, 'turn/start')).toHaveLength(1);
    });
  });

  describe('タスクセッションの口', () => {
    function taskInput(extra: Partial<TaskSessionInput> = {}): TaskSessionInput {
      return {
        cwd: '/workspace/root',
        config: { model: '', effort: '', approvalMode: '' },
        sandbox: 'workspace-write',
        ...extra,
      };
    }

    async function openTask(
      extra: Partial<TaskSessionInput> = {},
      threadId = 'thread-T',
    ): Promise<{
      manager: ChatViewManager;
      connection: FakeAppServerConnection;
      task: TaskSession;
    }> {
      const { manager, connection } = createManager();
      const opening = manager.openTaskSession(taskInput(extra));
      await tick(30);
      connection.resolveFirst('thread/start', { thread: { id: threadId } });
      const task = await opening;
      return { manager, connection, task };
    }

    it('開いたセッションは thread/start の id を持ち、send は turn/start へ流れる', async () => {
      const { manager, connection, task } = await openTask();
      expect(task.sessionId).toBe('thread-T');
      expect(manager.isOpen('thread-T')).toBe(true);
      task.send('工程を進めて');
      await tick(20);
      const starts = connection.requests.filter((r) => r.method === 'turn/start');
      expect(starts).toHaveLength(1);
      expect(JSON.stringify(starts[0]?.params)).toContain('工程を進めて');
    });

    it('note は会話へ1行残し、状態の購読者へ通知する', async () => {
      const { manager, task } = await openTask();
      const seen: string[] = [];
      task.onStateChanged((state) => seen.push(JSON.stringify(state.items)));
      task.note('task-note', '工程メモ');
      expect(seen.some((items) => items.includes('工程メモ'))).toBe(true);
      const entry = (
        manager as unknown as { panels: Map<string, { session: ChatSession }> }
      ).panels.get('thread-T');
      expect(JSON.stringify(entry?.session.getState().items)).toContain('工程メモ');
    });

    it('承認ハンドラを差し込むと、承認要求へ人に聞かずその判定で答える', async () => {
      const { connection, task } = await openTask();
      task.setApprovalHandler(() => Promise.resolve({ kind: 'auto', decision: 'accept' }));
      const responded = connection.serverRequest(31, 'item/commandExecution/requestApproval', {
        threadId: 'thread-T',
        itemId: 'i1',
        command: 'ls',
        cwd: '/workspace/root',
      });
      await tick(20);
      await expect(responded).resolves.toEqual({ decision: 'accept' });
    });

    it('MCPを要求していないセッションの checkMessagingToolVisible は確認せず true を返す', async () => {
      const { task } = await openTask();
      await expect(task.checkMessagingToolVisible()).resolves.toBe(true);
      expect(task.stopLoop()).toBe(false);
    });

    it('compact は thread/compact/start を送る', async () => {
      const { connection, task } = await openTask();
      const compacting = task.compact();
      await tick(20);
      const compacts = connection.requests.filter((r) => r.method === 'thread/compact/start');
      expect(compacts).toHaveLength(1);
      expect(compacts[0]?.params).toEqual({ threadId: 'thread-T' });
      connection.resolveFirst('thread/compact/start', {});
      await compacting;
    });

    it('dispose はタブごと閉じる', async () => {
      const { manager, task } = await openTask();
      task.dispose();
      expect(manager.isOpen('thread-T')).toBe(false);
    });

    it('releaseForPause は購読を外してタブを閉じ、メモリは空いていないと伝える', async () => {
      const { manager, connection, task } = await openTask();
      const releasing = task.releaseForPause?.();
      await tick(20);
      const unsubscribes = connection.requests.filter((r) => r.method === 'thread/unsubscribe');
      expect(unsubscribes).toHaveLength(1);
      expect(unsubscribes[0]?.params).toEqual({ threadId: 'thread-T' });
      connection.resolveFirst('thread/unsubscribe', {});
      await expect(releasing).resolves.toEqual({ memoryFreed: false });
      expect(manager.isOpen('thread-T')).toBe(false);
    });

    it('resume を渡すと新しいスレッドを作らず thread/resume で開き直す', async () => {
      const { manager, connection } = createManager();
      const opening = manager.openTaskSession(taskInput({ resume: { sessionId: 'thread-old' } }));
      await tick(30);
      expect(connection.requests.some((r) => r.method === 'thread/start')).toBe(false);
      const resumes = connection.requests.filter((r) => r.method === 'thread/resume');
      expect(resumes).toHaveLength(1);
      expect(resumes[0]?.params).toMatchObject({ threadId: 'thread-old' });
      connection.resolveFirst('thread/resume', { thread: { id: 'thread-old' } });
      const task = await opening;
      expect(task.sessionId).toBe('thread-old');
      expect(manager.isOpen('thread-old')).toBe(true);
    });

    it('会話の記録が無い resume の失敗は SessionRecordMissingError にする（Issue #2225）', async () => {
      const { manager, connection } = createManager();
      const opening = manager.openTaskSession(taskInput({ resume: { sessionId: 'thread-gone' } }));
      const rejected = expect(opening).rejects.toBeInstanceOf(SessionRecordMissingError);
      await tick(30);
      connection.rejectFirst('thread/resume', 'no rollout found for thread id thread-gone');
      await rejected;
    });

    it('thread/start に失敗すると例外を返し、エラーを出してタブを残さない', async () => {
      const { manager, connection } = createManager();
      const opening = manager.openTaskSession(taskInput());
      const rejected = expect(opening).rejects.toThrow('start failed');
      await tick(30);
      connection.rejectFirst('thread/start', 'start failed');
      await rejected;
      expect(__mock.messages.errors.some((e) => String(e).includes('start failed'))).toBe(true);
    });

    it('MCPを無効化するセッションは、設定を読めなければ開始せず理由を出す', async () => {
      const { manager, connection } = createManager();
      const opening = manager.openTaskSession(taskInput({ disableMcpServers: true }));
      const rejected = expect(opening).rejects.toThrow('MCPサーバ一覧を読めなかった');
      await tick(30);
      connection.rejectFirst('config/read', 'config unreadable');
      await rejected;
      expect(connection.requests.some((r) => r.method === 'thread/start')).toBe(false);
      expect(loggedErrors.some((m) => m.includes('config unreadable'))).toBe(true);
    });

    it('入力欄を閉じたセッションには、レビュー指摘も統括ページの送信も届けない', async () => {
      const { manager, connection } = await openTask({ inputLock: true });
      await expect(manager.sendReviewFeedback('thread-T', '指摘')).resolves.toBe(
        'sessionUnavailable',
      );
      const result = manager.controlSession('thread-T', { kind: 'send', text: '指示' });
      expect(result.ok).toBe(false);
      expect(connection.requests.filter((r) => r.method === 'turn/start')).toHaveLength(0);
    });

    it('タスクが動かしている画面は clearActive でクリアできない', async () => {
      const { manager, task } = await openTask();
      task.reveal?.();
      await manager.clearActive();
      expect(__mock.messages.warnings).toContain('タスクが動かしている画面はクリアできません');
      expect(manager.isOpen('thread-T')).toBe(true);
    });
  });

  describe('パネルの復元', () => {
    function newPanel(): ReturnType<typeof vscode.window.createWebviewPanel> {
      return vscode.window.createWebviewPanel('codex.chat', 'x', vscode.ViewColumn.Active, {});
    }

    it('threadId の無い状態のパネルは破棄する', async () => {
      const { manager } = createManager();
      const panel = newPanel();
      await manager.restorePanel(panel, {});
      expect((panel as unknown as { disposed: boolean }).disposed).toBe(true);
    });

    it.each([
      ['質問が未回答', '進めてよいか？\n\n- 推奨: 進める。', 0],
      ['質問なし', '完了しました。', 1],
    ])(
      '残量が閾値以下で%sのとき、引き継ぎを始めるかを質問の有無で決める（Issue #2727）',
      async (_n, text, calls) => {
        __mock.setConfig('agent', { 'autoHandoff.enabled': true });
        const { manager, connection } = createManager();
        const internals = manager as unknown as {
          maybeAutoHandoffAtSafeBoundary: unknown;
          requestHandoff: unknown;
          panels: Map<string, { session: ChatSession }>;
        };
        internals.maybeAutoHandoffAtSafeBoundary = vi.fn().mockResolvedValue(undefined);
        const requestHandoff = vi.fn().mockResolvedValue(undefined);
        internals.requestHandoff = requestHandoff;
        const opening = manager.openThread('thread-q', '会話', '/workspace/root', null);
        await tick(30);
        connection.resolveFirst('thread/resume', {
          thread: {
            id: 'thread-q',
            turns: [
              {
                id: 'turn-0',
                items: [{ type: 'agentMessage', id: 'a0', text, phase: 'final_answer' }],
              },
            ],
          },
        });
        await opening;
        await tick(20);
        const session = internals.panels.get('thread-q')!.session;
        connection.notify('turn/started', { threadId: 'thread-q', turn: { id: 'turn-1' } });
        (session as unknown as { update(next: unknown): void }).update({
          ...session.getState(),
          context: { usedTokens: 90, contextWindow: 100, remainingPercent: 10 },
        });
        expect(requestHandoff).not.toHaveBeenCalled();
        connection.notify('turn/completed', {
          threadId: 'thread-q',
          turn: { id: 'turn-1', status: 'completed' },
        });
        await tick(20);
        expect(Math.min(requestHandoff.mock.calls.length, 1)).toBe(calls);
        if (calls === 1) {
          expect(requestHandoff.mock.calls[0]?.[1]).toMatchObject({ kind: 'threshold' });
        }
      },
    );

    it('履歴を読み込んだだけでは自動引き継ぎを判定せず、ターンが終われば判定する（Issue #2690）', async () => {
      __mock.setConfig('agent', { 'autoHandoff.enabled': true });
      const { manager, connection } = createManager();
      const internals = manager as unknown as {
        maybeAutoHandoffAtSafeBoundary: unknown;
        requestHandoff: unknown;
        panels: Map<string, { session: ChatSession }>;
      };
      const atBoundary = vi.fn().mockResolvedValue(undefined);
      const requestHandoff = vi.fn().mockResolvedValue(undefined);
      internals.maybeAutoHandoffAtSafeBoundary = atBoundary;
      internals.requestHandoff = requestHandoff;

      const opening = manager.openThread('thread-old', '過去の会話', '/workspace/root', null);
      await tick(30);
      connection.resolveFirst('thread/resume', {
        thread: {
          id: 'thread-old',
          turns: [
            {
              id: 'turn-0',
              items: [
                { type: 'userMessage', id: 'u0', content: [{ type: 'text', text: '過去の依頼' }] },
                { type: 'agentMessage', id: 'a0', text: '過去の応答', phase: 'final_answer' },
              ],
            },
          ],
        },
      });
      await opening;
      await tick(20);
      const state = internals.panels.get('thread-old')!.session.getState();
      expect(state.items.map((i) => i.kind)).toEqual(['userMessage', 'agentMessage']);
      expect(state.autoHandoff).toBe(true);
      expect(atBoundary).not.toHaveBeenCalled();
      expect(requestHandoff).not.toHaveBeenCalled();

      connection.notify('turn/started', { threadId: 'thread-old', turn: { id: 'turn-1' } });
      connection.notify('turn/completed', {
        threadId: 'thread-old',
        turn: { id: 'turn-1', status: 'completed' },
      });
      await tick(20);
      expect(atBoundary).toHaveBeenCalled();
    });

    it('読み込む前の会話へ統括ページから送ると理由を返し、読み込めば同じ指示を送れる（Issue #2754）', async () => {
      const { manager, connection } = createManager();
      await manager.restorePanel(newPanel(), { threadId: 'thread-r' });
      const internals = manager as unknown as {
        dispatchMessage(entry: unknown, message: unknown): void;
        panels: Map<string, { session: ChatSession; attachments: { list: readonly unknown[] } }>;
      };
      const entry = internals.panels.get('thread-r')!;
      const turnStarts = (): unknown[] =>
        connection.requests.filter((r) => r.method === 'turn/start');
      const send = { kind: 'send', text: '続けて', sendId: 'send-1' } as const;
      const withImage = {
        kind: 'sendWithAttachments',
        text: '画像を見て',
        attachments: [{ name: 'a.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }],
      } as const;
      const loadHint = expect.stringContaining('「会話を読み込む」を押してから');

      expect(entry.session.getState().restore?.state).toBe('deferred');
      expect(manager.controlSession('thread-r', send)).toEqual({ ok: false, error: loadHint });
      expect(
        manager.controlSession('thread-r', {
          ...withImage,
          attachments: [...withImage.attachments],
        }),
      ).toEqual({ ok: false, error: loadHint });
      expect(entry.attachments.list).toHaveLength(0);

      internals.dispatchMessage(entry, { type: 'resume' });
      await tick(30);
      expect(entry.session.getState().restore?.state).toBe('loading');
      expect(manager.controlSession('thread-r', send)).toEqual({
        ok: false,
        error: expect.stringContaining('読み込み中'),
      });
      connection.rejectFirst('thread/resume', 'boom');
      await tick(30);
      expect(entry.session.getState().restore?.state).toBe('failed');
      expect(manager.controlSession('thread-r', send)).toEqual({ ok: false, error: loadHint });
      expect(turnStarts()).toHaveLength(0);

      internals.dispatchMessage(entry, { type: 'resume' });
      await tick(30);
      connection.resolveFirst('thread/resume', { thread: { id: 'thread-r', turns: [] } });
      await tick(30);
      // 断られた送信IDは使用済みにしない。使用済みだと、送り直しが成功と返るだけで届かない
      expect(manager.controlSession('thread-r', send)).toEqual({ ok: true });
      await tick(30);
      expect(turnStarts()).toHaveLength(1);
      expect(JSON.stringify(turnStarts()[0])).toContain('続けて');
    });

    it('既に開いている会話のパネルは重ねず破棄する', async () => {
      const chat = await openChat();
      const panel = newPanel();
      await chat.manager.restorePanel(panel, { threadId: 'thread-A' });
      expect((panel as unknown as { disposed: boolean }).disposed).toBe(true);
      expect(chat.manager.isOpen('thread-A')).toBe(true);
    });

    it('タスク管理下で預かっているスレッドは thread/read で会話だけを表示し、再開した旨を残す', async () => {
      const { manager, connection } = createManager({ isTaskManagedThread: () => true });
      manager.holdsRestoredTaskPanel = () => true;
      const panel = newPanel();
      const holding = manager.restorePanel(panel, { threadId: 'thread-task' });
      await tick(20);
      const reads = connection.requests.filter((r) => r.method === 'thread/read');
      expect(reads).toHaveLength(1);
      expect(reads[0]?.params).toEqual({ threadId: 'thread-task', includeTurns: true });
      connection.resolveFirst('thread/read', {
        thread: {
          id: 'thread-task',
          name: 'タスクの会話',
          turns: [
            {
              id: 'turn-1',
              items: [{ type: 'agentMessage', id: 'a1', text: '途中経過', phase: 'final_answer' }],
            },
          ],
        },
      });
      await holding;
      expect((panel as unknown as { disposed: boolean }).disposed).toBe(false);
      const entry = (
        manager as unknown as { panels: Map<string, { session: ChatSession }> }
      ).panels.get('thread-task');
      const items = JSON.stringify(entry?.session.getState().items);
      expect(items).toContain('途中経過');
      expect(items).toContain('CLIは起動していません');
      expect(connection.requests.some((r) => r.method === 'thread/resume')).toBe(false);
    });

    it('新しい世代は預かった前世代のタブを引き取り、タブは1枚のまま残る（Issue #2225）', async () => {
      const { manager, connection } = createManager({ isTaskManagedThread: () => true });
      manager.holdsRestoredTaskPanel = () => true;
      const panel = newPanel();
      const holding = manager.restorePanel(panel, { threadId: 'thread-task' });
      await tick(20);
      connection.resolveFirst('thread/read', { thread: { id: 'thread-task', turns: [] } });
      await holding;
      const createdBefore = __mock.createdPanels.length;

      const opening = manager.openTaskSession({
        cwd: '/workspace/root',
        config: { model: '', effort: '', approvalMode: '' },
        sandbox: 'workspace-write',
        adoptPanelOf: ['thread-task'],
      });
      await tick(30);
      connection.resolveFirst('thread/start', { thread: { id: 'thread-new' } });
      const session = await opening;
      session.open({ preserveFocus: true });
      manager.closeHeldTaskPanels(['thread-task']);

      expect(__mock.createdPanels).toHaveLength(createdBefore);
      expect((panel as unknown as { disposed: boolean }).disposed).toBe(false);
    });

    it('預かるスレッドを読み込めなければ理由を会話へ残す', async () => {
      const { manager, connection } = createManager({ isTaskManagedThread: () => true });
      manager.holdsRestoredTaskPanel = () => true;
      const holding = manager.restorePanel(newPanel(), { threadId: 'thread-task' });
      await tick(20);
      connection.rejectFirst('thread/read', 'no such thread');
      await holding;
      const entry = (
        manager as unknown as { panels: Map<string, { session: ChatSession }> }
      ).panels.get('thread-task');
      expect(JSON.stringify(entry?.session.getState().items)).toContain(
        '会話を読み込めませんでした',
      );
    });

    it('預かっていないタスク管理下のスレッドは、汎用復元をせずパネルを破棄する', async () => {
      const { manager, connection } = createManager({ isTaskManagedThread: () => true });
      const panel = newPanel();
      await manager.restorePanel(panel, { threadId: 'thread-task' });
      expect((panel as unknown as { disposed: boolean }).disposed).toBe(true);
      expect(connection.requests).toHaveLength(0);
    });
  });

  describe('使用量上限の自動再開', () => {
    function limitStatusOf(chat: OpenedChat): Record<string, unknown> {
      const last = sentOfType(chat, 'state').at(-1);
      const state = last?.['state'] as Record<string, unknown> | undefined;
      return (state?.['limitAutoResumeStatus'] ?? {}) as Record<string, unknown>;
    }

    /** 上限で失敗したターンを作る。 */
    async function limitedChat(options?: ManagerOptions): Promise<OpenedChat> {
      const chat = await openChat(options);
      chat.panel.webview.simulateMessage({ type: 'ready' });
      chat.connection.notify('turn/started', { threadId: 'thread-A', turn: { id: 'turn-1' } });
      chat.connection.notify('item/completed', {
        threadId: 'thread-A',
        turnId: 'turn-1',
        item: replayUserMessage,
      });
      chat.connection.notify('turn/completed', {
        threadId: 'thread-A',
        turn: {
          id: 'turn-1',
          status: 'failed',
          error: { message: '上限に達しました', codexErrorInfo: 'usageLimitExceeded' },
        },
      });
      await flushStatePosts();
      return chat;
    }

    const replayUserMessage = {
      id: 'input-1',
      type: 'userMessage',
      content: [{ type: 'text', text: '固定入力' }],
    };

    function rateLimit(chat: OpenedChat, resetsAt?: number, usedPercent = 100): void {
      chat.connection.notify('account/rateLimits/updated', {
        rateLimits: { limitId: 'codex', primary: { usedPercent, resetsAt } },
      });
    }

    it('T10: 枠が不明な時刻を予約に使わない', async () => {
      vi.setSystemTime(new Date('2026-12-07T00:00:00Z'));
      const chat = await openChat();
      chat.connection.notify('account/rateLimits/updated', {
        rateLimits: { primary: { usedPercent: 100, resetsAt: Date.now() / 1000 + 3600 } },
      });
      chat.connection.notify('turn/completed', {
        threadId: 'thread-A',
        turn: { id: 'turn-1', status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } },
      });
      await vi.advanceTimersByTimeAsync(29 * 60_000);
      const before = requestsOf(chat, 'turn/start').length;
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect([before, requestsOf(chat, 'turn/start').length - before]).toEqual([0, 1]);
    });

    it('T10: 回復時刻を過ぎてから失敗が確定しても30秒後に送る', async () => {
      vi.setSystemTime(new Date('2026-12-07T00:00:00Z'));
      const chat = await openChat();
      rateLimit(chat, Math.floor(Date.now() / 1000) - 90);
      chat.connection.notify('turn/completed', {
        threadId: 'thread-A',
        turn: { id: 'turn-1', status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } },
      });
      await vi.advanceTimersByTimeAsync(15_000);
      rateLimit(chat, Math.floor(Date.now() / 1000) - 105);
      await vi.advanceTimersByTimeAsync(14_999);
      const before = requestsOf(chat, 'turn/start').length;
      await vi.advanceTimersByTimeAsync(2);
      expect([before, requestsOf(chat, 'turn/start').length - before]).toEqual([0, 1]);
    });

    it('T10: 保存先の消費待ちに取り消すと送らず、再読み込みでも復元しない', async () => {
      vi.setSystemTime(new Date('2026-12-07T00:00:00Z'));
      const saved = new Map<string, unknown>();
      const pending: (() => void)[] = [];
      const limitResumeStore: MementoLike = {
        get: <T>(key: string, fallback: T) => (saved.get(key) as T | undefined) ?? fallback,
        update: async (key, value) => {
          if (value !== undefined) saved.set(key, value);
          else
            await new Promise<void>((resolve) => {
              pending.push(() => {
                saved.delete(key);
                resolve();
              });
            });
        },
      };
      const chat = await limitedChat({ limitResumeStore });
      const resetAt = Math.floor(Date.now() / 1000) + 3600;
      rateLimit(chat, resetAt);
      await flushStatePosts();
      const limitAutoResumeId = limitStatusOf(chat)['id'];
      await vi.advanceTimersByTimeAsync(resetAt * 1000 + 30_000 - Date.now());
      const atBoundary = requestsOf(chat, 'turn/start').length;
      const consuming = pending.length;
      await chat.post({ type: 'interrupt' });
      for (const finish of pending) finish();
      await flushStatePosts();
      const afterCancel = requestsOf(chat, 'turn/start').length;
      chat.manager.dispose();
      const restored = createManager({ limitResumeStore });
      await restored.manager.restorePanel(
        vscode.window.createWebviewPanel('codex.chat', 'x', vscode.ViewColumn.Active, {}),
        { threadId: 'thread-A', limitAutoResumeId },
      );
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      const afterRestore = restored.connection.requests.filter(
        (r) => r.method === 'turn/start',
      ).length;
      restored.manager.dispose();
      expect([atBoundary, consuming, afterCancel, afterRestore]).toEqual([0, 1, 0, 0]);
    });

    it('遅れて届いた回復時刻まで待ち、通知が重複しても回復後に1回送る', async () => {
      vi.setSystemTime(new Date('2026-12-07T00:00:00Z'));
      const chat = await limitedChat();
      const recoveredAt = Math.floor(Date.now() / 1000) + 3_600;
      rateLimit(chat, recoveredAt);
      rateLimit(chat, recoveredAt);
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      const duringLimit = requestsOf(chat, 'turn/start').length;
      rateLimit(chat, recoveredAt + 3_600, 0);
      await vi.advanceTimersByTimeAsync(recoveredAt * 1000 + 30_001 - Date.now());
      expect([duringLimit, requestsOf(chat, 'turn/start').length - duringLimit]).toEqual([0, 1]);
    });

    it('時刻欠測の通知は既存の待機時間で1回送る', async () => {
      const chat = await limitedChat();
      rateLimit(chat);
      await vi.advanceTimersByTimeAsync(29 * 60_000);
      const beforeFallback = requestsOf(chat, 'turn/start').length;
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect([beforeFallback, requestsOf(chat, 'turn/start').length]).toEqual([0, 1]);
    });

    it('取消後は新しい上限通知が届いても送らない', async () => {
      const chat = await limitedChat();
      const recoveredAt = Math.floor(Date.now() / 1000) + 3_600;
      rateLimit(chat, recoveredAt);
      await chat.post({ type: 'interrupt' });
      rateLimit(chat, recoveredAt + 600);
      await vi.advanceTimersByTimeAsync(75 * 60_000);
      expect(requestsOf(chat, 'turn/start')).toHaveLength(0);
    });

    it('待機中に再読み込みしても回復後に1回送り、消費した予約は再復元しない', async () => {
      vi.setSystemTime(new Date('2026-12-07T00:00:00Z'));
      const saved = new Map<string, unknown>();
      const limitResumeStore: MementoLike = {
        get: <T>(key: string, fallback: T) => (saved.get(key) as T | undefined) ?? fallback,
        update: async (key, value) => {
          if (value === undefined) saved.delete(key);
          else saved.set(key, value);
        },
      };
      const chat = await limitedChat({ limitResumeStore });
      const recoveredAt = Math.floor(Date.now() / 1000) + 3_600;
      rateLimit(chat, recoveredAt);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      const limitAutoResumeId = limitStatusOf(chat)['id'];
      chat.manager.dispose();

      async function reload() {
        const restored = createManager({ limitResumeStore });
        const panel = vscode.window.createWebviewPanel(
          'codex.chat',
          'x',
          vscode.ViewColumn.Active,
          {},
        );
        await restored.manager.restorePanel(panel, { threadId: 'thread-A', limitAutoResumeId });
        return restored;
      }

      const restored = await reload();
      await vi.advanceTimersByTimeAsync(recoveredAt * 1000 - Date.now());
      const duringLimit = restored.connection.requests.filter((r) => r.method === 'turn/start');
      await vi.advanceTimersByTimeAsync(30_001);
      if (restored.connection.requests.some((r) => r.method === 'thread/resume')) {
        restored.connection.resolveFirst('thread/resume', {
          thread: {
            id: 'thread-A',
            turns: [{ id: 'turn-1', status: 'failed', items: [replayUserMessage] }],
          },
        });
        await tick(20);
      }
      const afterRecovery = restored.connection.requests.filter((r) => r.method === 'turn/start');
      restored.manager.dispose();
      const reloaded = await reload();
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      expect([
        duringLimit.length,
        afterRecovery.length,
        reloaded.connection.requests.filter((r) => r.method === 'turn/start').length,
      ]).toEqual([0, 1, 0]);
    });

    it('上限で止まると予約を表示し、時間が来たら継続指示を1回送る', async () => {
      const chat = await limitedChat();
      const status = limitStatusOf(chat);
      expect(typeof status['scheduledAt']).toBe('number');
      expect(requestsOf(chat, 'turn/start')).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(31 * 60_000);
      const starts = requestsOf(chat, 'turn/start');
      expect(starts).toHaveLength(1);
      expect(JSON.stringify(starts[0]?.params)).toContain('前回の作業を続けて');
    });

    it('継続指示の送信に失敗するとエラーを出し、1分後の再試行を予約し直す', async () => {
      const chat = await limitedChat();
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      chat.connection.rejectFirst('turn/start', 'resume failed');
      await tick(20);
      expect(__mock.messages.errors.some((e) => String(e).includes('resume failed'))).toBe(true);

      await flushStatePosts();
      const status = limitStatusOf(chat);
      expect(status['awaitingResult']).toBe(false);
      expect(typeof status['scheduledAt']).toBe('number');
    });

    it('継続指示の送信に失敗しても、1分後の再試行で継続指示を送り直す（issue #1873）', async () => {
      const chat = await limitedChat();
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      chat.connection.rejectFirst('turn/start', 'resume failed');
      await tick(20);
      expect(requestsOf(chat, 'turn/start')).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(61_000);
      const starts = requestsOf(chat, 'turn/start');
      expect(starts).toHaveLength(2);
      expect(JSON.stringify(starts[1]?.params)).toContain('前回の作業を続けて');
    });

    it('自動返信モードは失敗でターンが終わると止まり、理由を会話へ残す', async () => {
      const chat = await openChat();
      await chat.post({ type: 'autoReply', on: true });
      expect(stateOf(chat).autoReply).toBe(true);
      chat.connection.notify('turn/started', { threadId: 'thread-A', turn: { id: 'turn-1' } });
      chat.connection.notify('turn/completed', {
        threadId: 'thread-A',
        turn: { id: 'turn-1', status: 'failed', error: { message: 'boom' } },
      });
      await flushStatePosts();
      expect(stateOf(chat).autoReply).toBe(false);
      expect(JSON.stringify(stateOf(chat).items)).toContain('autoReplyStop:');
    });

    it('設定で無効にすると予約せず、継続指示も送らない', async () => {
      __mock.setConfig('agent', { 'chat.limitAutoResume.enabled': false });
      const chat = await limitedChat();
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      expect(requestsOf(chat, 'turn/start')).toHaveLength(0);
    });
  });

  describe('会話ごとの承認レベル（Issue #2797）', () => {
    const presetConfig: CodexConfig = {
      ...emptyConfig,
      approvalMode: 'on-request',
      sandbox: 'workspace-write',
      approvalsReviewer: 'auto_review',
    };

    async function sentSettings(chat: OpenedChat): Promise<Record<string, unknown>> {
      chat.panel.webview.simulateMessage({ type: 'ready' });
      await flushStatePosts();
      const state = sentOfType(chat, 'state').at(-1)?.['state'] as Record<string, unknown>;
      return state['settings'] as Record<string, unknown>;
    }

    async function turnParams(chat: OpenedChat): Promise<Record<string, unknown>> {
      await sendText(chat, 'ファイルを作って');
      return requestsOf(chat, 'turn/start').at(-1)?.params as Record<string, unknown>;
    }

    it('起動時の値を欄に出し、変更はその会話だけに効く', async () => {
      const updates: unknown[][] = [];
      const chat = await openChat({
        taskConfig: presetConfig,
        settings: fakeSettingsProvider({}, updates),
      });
      await chat.post({ type: 'approvalLevel', level: 'bogus-level' });
      expect(await sentSettings(chat)).toMatchObject({
        approvalLevel: 'auto',
        approvalMode: 'on-request',
        sandbox: 'workspace-write',
        approvalLocked: false,
      });

      await chat.post({ type: 'approvalLevel', level: 'ask' });
      expect((await sentSettings(chat))['approvalLevel']).toBe('ask');
      expect(updates).toEqual([]);
      expect(await turnParams(chat)).toMatchObject({
        approvalPolicy: 'untrusted',
        approvalsReviewer: 'user',
      });
    });

    it('全承認の確認を取り消すと元の値のまま', async () => {
      const chat = await openChat({
        taskConfig: presetConfig,
        settings: fakeSettingsProvider({ confirmCodexFullApproval: async () => false }),
      });
      await chat.post({ type: 'approvalLevel', level: 'full' });
      expect((await sentSettings(chat))['approvalLevel']).toBe('auto');
      expect(await turnParams(chat)).toMatchObject({ approvalPolicy: 'on-request' });
    });

    it('承認の詳細もその会話だけを変え、未知の値と取り消しは反映しない', async () => {
      const updates: unknown[][] = [];
      let approve = true;
      const chat = await openChat({
        taskConfig: presetConfig,
        settings: fakeSettingsProvider({ confirmPermissionChange: async () => approve }, updates),
      });
      await chat.post({ type: 'config', key: 'approvalMode', value: 'untrusted' });
      await chat.post({ type: 'config', key: 'approvalMode', value: 'bogus' });
      approve = false;
      await chat.post({ type: 'config', key: 'sandbox', value: 'danger-full-access' });
      expect(await sentSettings(chat)).toMatchObject({
        approvalMode: 'untrusted',
        sandbox: 'workspace-write',
      });
      expect(updates).toEqual([]);
    });

    it('拡張機能が動かす会話は承認の設定を変えられない', async () => {
      const updates: unknown[][] = [];
      const { manager, connection } = createManager({
        settings: fakeSettingsProvider({}, updates),
      });
      const started = manager.openTaskSession({
        cwd: '/workspace/root/task-a',
        config: { model: '', effort: '', approvalMode: 'never', autoApprove: false },
        sandbox: 'read-only',
      } as unknown as TaskSessionInput);
      await tick();
      connection.resolveFirst('thread/start', { thread: { id: 'task-thread' } });
      await started;

      await manager.simulateWebviewMessage('task-thread', { type: 'approvalLevel', level: 'full' });
      await manager.simulateWebviewMessage('task-thread', {
        type: 'config',
        key: 'sandbox',
        value: 'danger-full-access',
      });

      const internal = manager as unknown as {
        panels: Map<string, unknown>;
        settingsSnapshotFor: (entry: unknown) => Record<string, unknown>;
      };
      expect(internal.settingsSnapshotFor(internal.panels.get('task-thread'))).toMatchObject({
        approvalMode: 'never',
        sandbox: 'read-only',
        approvalLocked: true,
      });
      expect(updates).toEqual([]);
    });

    interface PanelView {
      taskConfig: CodexConfig | undefined;
      approvalFixed?: boolean;
    }
    function panelOf(chat: OpenedChat, threadId = chat.threadId): PanelView {
      return (chat.manager as unknown as { panels: Map<string, PanelView> }).panels.get(threadId)!;
    }
    const readOnlyConfig: CodexConfig = { ...presetConfig, sandbox: 'read-only' };
    const bypassConfig: CodexConfig = { ...presetConfig, bypassApprovalsAndSandbox: true };

    it('Mission Controlからの変更もその会話だけに効き、次のターンへ載る', async () => {
      const updates: unknown[][] = [];
      const chat = await openChat({
        taskConfig: presetConfig,
        settings: fakeSettingsProvider({}, updates),
      });
      const before = await chat.manager.controlSessionAsync('thread-A', {
        kind: 'sessionSettings',
      });
      expect(before.settings).toMatchObject({ approvalLevel: 'auto', approvalScope: 'session' });

      const changed = await chat.manager.controlSessionAsync('thread-A', {
        kind: 'changeSetting',
        change: { setting: 'approvalLevel', value: 'ask' },
      });
      expect(changed.ok).toBe(true);
      expect(changed.settings).toMatchObject({ approvalLevel: 'ask', approvalScope: 'session' });
      expect(updates).toEqual([]);
      expect(await turnParams(chat)).toMatchObject({
        approvalPolicy: 'untrusted',
        approvalsReviewer: 'user',
      });
    });

    it('Mission Controlで全承認の確認を取り消すと、失敗と今の値を返す', async () => {
      const chat = await openChat({
        taskConfig: presetConfig,
        settings: fakeSettingsProvider({ confirmCodexFullApproval: async () => false }),
      });
      const result = await chat.manager.controlSessionAsync('thread-A', {
        kind: 'changeSetting',
        change: { setting: 'approvalLevel', value: 'full' },
      });
      expect(result.ok).toBe(false);
      expect(result.settings?.approvalLevel).toBe('auto');
      expect(panelOf(chat).taskConfig).toEqual(presetConfig);
    });

    it('全承認に同意すると、その会話の次のターンから効く', async () => {
      const updates: unknown[][] = [];
      const confirm = vi.fn(async () => true);
      const chat = await openChat({
        taskConfig: presetConfig,
        settings: fakeSettingsProvider({ confirmCodexFullApproval: confirm }, updates),
      });
      await chat.post({ type: 'approvalLevel', level: 'full' });
      expect(confirm).toHaveBeenCalledTimes(1);
      expect((await sentSettings(chat))['approvalLevel']).toBe('full');
      expect(updates).toEqual([]);
      expect(await turnParams(chat)).toMatchObject({
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'dangerFullAccess' },
      });
    });

    it.each([
      ['レベル', { type: 'approvalLevel', level: 'ask' }],
      ['詳細', { type: 'config', key: 'approvalMode', value: 'untrusted' }],
    ])('制限なしで始めた会話は、%sを変えると制限なしが外れる', async (_name, message) => {
      const chat = await openChat({ taskConfig: bypassConfig });
      await chat.post(message);
      expect(panelOf(chat).taskConfig?.bypassApprovalsAndSandbox).toBe(false);
      expect(await turnParams(chat)).toMatchObject({
        approvalPolicy: 'untrusted',
        sandboxPolicy: { type: 'workspaceWrite' },
      });
    });

    it('読み取り専用の会話は、全確認へ変えるときも緩める確認を出す', async () => {
      const confirm = vi.fn(async () => false);
      const chat = await openChat({
        taskConfig: readOnlyConfig,
        settings: fakeSettingsProvider({ confirmPermissionChange: confirm }),
      });
      await chat.post({ type: 'approvalLevel', level: 'ask' });
      expect(confirm).toHaveBeenCalledWith(readOnlyConfig, 'sandbox', 'workspace-write');
      expect(panelOf(chat).taskConfig).toEqual(readOnlyConfig);

      confirm.mockResolvedValue(true);
      await chat.post({ type: 'approvalLevel', level: 'ask' });
      expect(panelOf(chat).taskConfig).toMatchObject({
        approvalMode: 'untrusted',
        sandbox: 'workspace-write',
      });
    });

    it.each([
      ['レベル', { type: 'approvalLevel', level: 'full' }],
      ['詳細', { type: 'config', key: 'sandbox', value: 'danger-full-access' }],
    ])('%sの確認を待つ間に設定が変わったら、同意しても反映しない', async (_name, message) => {
      let agree: (value: boolean) => void = () => undefined;
      const pending = (): Promise<boolean> => new Promise((resolve) => (agree = resolve));
      const chat = await openChat({
        taskConfig: presetConfig,
        settings: fakeSettingsProvider({
          confirmCodexFullApproval: pending,
          confirmPermissionChange: async (_current: unknown, key: string, value: string) =>
            key === 'sandbox' && value === 'danger-full-access' ? pending() : true,
        }),
      });
      const waiting = chat.post(message);
      await tick(20);
      await chat.post({ type: 'approvalLevel', level: 'ask' });
      agree(true);
      await waiting;
      expect(panelOf(chat).taskConfig).toMatchObject({
        approvalMode: 'untrusted',
        sandbox: 'workspace-write',
      });
    });

    it('分岐先・先頭からの書き直し・クリア後の会話へ、変えた設定を引き継ぐ', async () => {
      const forked = await openChat({ taskConfig: presetConfig });
      await forked.post({ type: 'approvalLevel', level: 'ask' });
      const askConfig = panelOf(forked).taskConfig;
      expect(askConfig?.approvalMode).toBe('untrusted');
      const forking = forked.post({ type: 'fork', turnId: 'turn-1' });
      await answer(forked, 'thread/fork', { thread: { id: 'thread-B' } });
      await answer(forked, 'thread/resume', { thread: { id: 'thread-B', turns: [] } });
      await forking;
      expect(panelOf(forked, 'thread-B').taskConfig).toEqual(askConfig);

      const resent = await openChat({ taskConfig: presetConfig });
      const resending = resent.post({ type: 'editResend', text: '書き直した指示' });
      await answer(resent, 'thread/start', { thread: { id: 'thread-B' } });
      await answer(resent, 'turn/start', {});
      await resending;
      expect(panelOf(resent, 'thread-B').taskConfig).toEqual(presetConfig);

      const cleared = await openChat({ taskConfig: presetConfig });
      const clearing = cleared.manager.clearActive();
      await tick(20);
      cleared.connection.resolveFirst('thread/start', { thread: { id: 'thread-B' } });
      await clearing;
      expect(panelOf(cleared, 'thread-B').taskConfig).toEqual(presetConfig);
    });

    it('別タブのレビューへも、変えた設定を引き継ぐ', async () => {
      const chat = await openChat({ taskConfig: presetConfig });
      answerReviewPicks('uncommittedChanges', 'detached');
      const reviewing = chat.post({ type: 'review' });
      // 会話ごとの権限は、レビューを始める前に送る
      await answer(chat, 'thread/settings/update', {});
      await answer(chat, 'review/start', { reviewThreadId: 'thread-R' });
      await tick(30);
      chat.connection.resolveFirst('thread/resume', { thread: { id: 'thread-R' } });
      await reviewing;
      expect(panelOf(chat, 'thread-R').taskConfig).toEqual(presetConfig);
    });

    it.each([
      ['先頭の発言', 'u1'],
      ['途中の発言', 'u2'],
    ])('%sの直前へ戻した会話へも、変えた設定を引き継ぐ', async (_name, messageId) => {
      const chat = await openChat({ taskConfig: presetConfig });
      const session = chat.session();
      (session as unknown as { update(next: unknown): void }).update({
        ...session.getState(),
        items: [
          { id: 'u1', kind: 'userMessage', text: '最初', turnId: 'turn-1' },
          { id: 'a1', kind: 'agentMessage', text: '応答', turnId: 'turn-1' },
          { id: 'u2', kind: 'userMessage', text: '次', turnId: 'turn-2' },
        ],
      });
      const branching = (
        chat.manager as unknown as {
          restoreBranching: (entry: unknown) => {
            branch: (id: string) => Promise<{ open: () => Promise<void> }>;
          };
        }
      ).restoreBranching(panelOf(chat));
      const preparing = branching.branch(messageId);
      if (messageId === 'u2') {
        await answer(chat, 'thread/fork', { thread: { id: 'thread-B' } });
      }
      const opening = (await preparing).open();
      await answer(chat, messageId === 'u2' ? 'thread/resume' : 'thread/start', {
        thread: { id: 'thread-B', turns: [] },
      });
      await opening;
      expect(panelOf(chat, 'thread-B').taskConfig).toEqual(presetConfig);
    });

    it('引き継ぐのは権限の項目だけで、モデルや追加の引数は全体の設定から始める', async () => {
      const permissions = {
        approvalMode: 'untrusted',
        approvalsReviewer: 'user',
        sandbox: 'workspace-write',
        sandboxWritableRoots: ['/data'],
        sandboxNetworkAccess: true,
        bypassApprovalsAndSandbox: true,
      };
      const chat = await openChat({
        taskConfig: {
          ...emptyConfig,
          ...permissions,
          model: 'preset-model',
          reasoningEffort: 'high',
          additionalArgs: ['--preset'],
        },
      });
      const clearing = chat.manager.clearActive();
      await answer(chat, 'thread/start', { thread: { id: 'thread-B' } });
      await clearing;
      expect(panelOf(chat, 'thread-B')).toMatchObject({
        taskConfig: { ...emptyConfig, ...permissions },
        modelSettings: { model: '', effort: '' },
      });
    });

    it('会話ごとの設定を持つ会話でもリポジトリの欄を出し、自動で動かす会話では出さない', async () => {
      const chat = await openChat({ taskConfig: presetConfig });
      Object.assign(panelOf(chat), { cwd: makeTempDir() });
      const change = (): ReturnType<ChatViewManager['controlSessionAsync']> =>
        chat.manager.controlSessionAsync('thread-A', {
          kind: 'changeSetting',
          change: { setting: 'roots', value: [] },
        });
      expect(await change()).toMatchObject({ ok: true, settings: { roots: [] } });

      Object.assign(panelOf(chat), { taskManaged: true });
      const refused = await change();
      expect(refused.ok).toBe(false);
      expect(refused.settings?.roots).toBeUndefined();
    });

    it.each([
      [
        '会話が読み取り専用なら、全体がworkspace-writeでも断る',
        'read-only',
        'workspace-write',
        false,
      ],
      [
        '会話がworkspace-writeなら、全体が読み取り専用でも足せる',
        'workspace-write',
        'read-only',
        true,
      ],
    ])('リポジトリの追加: %s', async (_name, own, shared, isAdded) => {
      __mock.setConfig('codex', { sandbox: shared });
      const chat = await openChat({ taskConfig: { ...presetConfig, sandbox: own } });
      Object.assign(panelOf(chat), { cwd: makeTempDir() });
      const added = nodeFs.realpathSync(makeTempDir());
      const result = await chat.manager.controlSessionAsync('thread-A', {
        kind: 'changeSetting',
        change: { setting: 'roots', value: [{ path: added, access: 'write' }] },
      });
      expect(result.ok).toBe(isAdded);
      expect(await turnParams(chat)).toMatchObject({
        sandboxPolicy: isAdded
          ? { type: 'workspaceWrite', writableRoots: [added] }
          : { type: 'readOnly' },
      });
    });

    it('Codex全体の設定に従う会話の分岐先は、全体の設定に従ったまま', async () => {
      const chat = await openChat();
      const forking = chat.post({ type: 'fork', turnId: 'turn-1' });
      await answer(chat, 'thread/fork', { thread: { id: 'thread-B' } });
      await answer(chat, 'thread/resume', { thread: { id: 'thread-B', turns: [] } });
      await forking;
      expect(panelOf(chat, 'thread-B').taskConfig).toBeUndefined();
    });

    it('自動で動かす会話は、起動時の値が無ければ欄を空にし、値も引き継がない', async () => {
      const chat = await openChat();
      Object.assign(panelOf(chat), { taskManaged: true });
      const internal = chat.manager as unknown as {
        settingsSnapshotFor: (entry: unknown) => Record<string, unknown>;
      };
      expect(internal.settingsSnapshotFor(panelOf(chat))).toMatchObject({
        approvalLevel: '',
        approvalMode: '',
        sandbox: '',
        approvalLocked: true,
      });
      Object.assign(panelOf(chat), { taskConfig: presetConfig });
      const forking = chat.post({ type: 'fork', turnId: 'turn-1' });
      await answer(chat, 'thread/fork', { thread: { id: 'thread-B' } });
      await answer(chat, 'thread/resume', { thread: { id: 'thread-B', turns: [] } });
      await forking;
      expect(panelOf(chat, 'thread-B').taskConfig).toBeUndefined();
    });

    it.each([
      ['自動で動かす会話', true],
      ['人が始めた会話', false],
    ])('%sから開いた一時質問の承認の固定は、元の会話に合わせる', async (_name, taskManaged) => {
      const chat = await openChat({ taskConfig: presetConfig });
      Object.assign(panelOf(chat), { taskManaged });
      const forked = {
        thread: { id: 'th-side-1', name: null, turns: [] },
        approvalPolicy: 'on-request',
        sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
      };
      const asking = (
        chat.manager as unknown as {
          startSideQuestion: (entry: unknown, question: string) => Promise<void>;
        }
      ).startSideQuestion(panelOf(chat), '質問');
      await answer(chat, 'thread/fork', forked);
      await tick(20);
      await chat.manager.simulateWebviewMessage('th-side-1', {
        type: 'approvalLevel',
        level: 'ask',
      });
      expect(panelOf(chat, 'th-side-1').taskConfig?.approvalMode).toBe(
        taskManaged ? 'on-request' : 'untrusted',
      );
      chat.connection.rejectFirst('turn/start', 'テストの終わり');
      await asking;
    });

    describe('固定の会話から開いた一時質問の続き（Issue #2883）', () => {
      const SIDE = 'th-side-1';
      const fixedPermissions = {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
        sandboxPolicy: { type: 'workspaceWrite' },
      };
      // 全体の設定は、固定の値より緩い側と厳しい側の両方を試す
      const globals = [
        ['緩い', { sandbox: 'danger-full-access', approvalMode: 'never' }],
        ['厳しい', { sandbox: 'read-only', approvalMode: 'untrusted' }],
      ] as const;

      async function openSide(
        global: Record<string, unknown>,
        taskConfig: CodexConfig | null = presetConfig,
      ): Promise<OpenedChat> {
        __mock.setConfig('codex', global);
        const chat = await openChat(taskConfig === null ? {} : { taskConfig });
        Object.assign(panelOf(chat), { taskManaged: true });
        const asking = (
          chat.manager as unknown as {
            startSideQuestion: (entry: unknown, question: string) => Promise<void>;
          }
        ).startSideQuestion(panelOf(chat), '質問');
        await answer(chat, 'thread/fork', { thread: { id: SIDE, name: null, turns: [] } });
        await tick(20);
        chat.connection.rejectFirst('turn/start', 'テストの終わり');
        await asking;
        return chat;
      }

      const postSide = (chat: OpenedChat, message: unknown): Promise<void> =>
        chat.manager.simulateWebviewMessage(SIDE, message);

      /** 最初の描画の時点の固定の印を控える。 */
      function watchShown(chat: OpenedChat): Array<boolean | undefined> {
        const shown: Array<boolean | undefined> = [];
        const manager = chat.manager as unknown as {
          showPanel: (entry: PanelView, ...rest: unknown[]) => void;
        };
        const original = manager.showPanel.bind(chat.manager);
        vi.spyOn(manager, 'showPanel').mockImplementation((entry, ...rest) => {
          shown.push(entry.approvalFixed);
          original(entry, ...rest);
        });
        return shown;
      }

      async function expectFixed(chat: OpenedChat, threadId: string): Promise<void> {
        await chat.manager.simulateWebviewMessage(threadId, {
          type: 'approvalLevel',
          level: 'full',
        });
        await chat.manager.simulateWebviewMessage(threadId, {
          type: 'config',
          key: 'sandbox',
          value: 'danger-full-access',
        });
        const before = requestsOf(chat, 'turn/start').length;
        const sending = chat.manager.simulateWebviewMessage(threadId, {
          type: 'send',
          text: '続けて',
        });
        await tick(20);
        const turns = requestsOf(chat, 'turn/start');
        expect(turns.length).toBeGreaterThan(before);
        expect(turns.at(-1)?.params).toMatchObject({ threadId, ...fixedPermissions });
        chat.connection.resolveFirst('turn/start', {});
        await sending;
        expect(panelOf(chat, threadId)).toMatchObject({ approvalFixed: true });
      }

      async function resume(chat: OpenedChat, method: string, threadId: string): Promise<void> {
        await answer(chat, method, { thread: { id: threadId, turns: [] } });
      }

      it.each(globals)('分岐しても固定のまま（全体が%s）', async (_name, global) => {
        const chat = await openSide(global);
        const shown = watchShown(chat);
        const forking = postSide(chat, { type: 'fork', turnId: 'turn-1' });
        await answer(chat, 'thread/fork', { thread: { id: 'thread-B' } });
        await resume(chat, 'thread/resume', 'thread-B');
        await forking;
        expect(shown).toEqual([true]);
        await expectFixed(chat, 'thread-B');
      });

      it.each(globals)('最初の発言を書き直しても固定のまま（全体が%s）', async (_name, global) => {
        const chat = await openSide(global);
        const resending = postSide(chat, { type: 'editResend', text: '書き直した指示' });
        await resume(chat, 'thread/start', 'thread-B');
        await answer(chat, 'turn/start', {});
        await resending;
        expect(requestsOf(chat, 'turn/start').at(-1)?.params).toMatchObject({
          threadId: 'thread-B',
          ...fixedPermissions,
        });
        await chat.manager.simulateWebviewMessage('thread-B', {
          type: 'approvalLevel',
          level: 'full',
        });
        expect(panelOf(chat, 'thread-B')).toMatchObject({
          approvalFixed: true,
          taskConfig: { approvalMode: 'on-request', sandbox: 'workspace-write' },
        });
      });

      it.each(globals)('クリアしても固定のまま（全体が%s）', async (_name, global) => {
        const chat = await openSide(global);
        const clearing = postSide(chat, { type: 'send', text: '/clear' });
        await resume(chat, 'thread/start', 'thread-B');
        await clearing;
        await expectFixed(chat, 'thread-B');
      });

      it.each(globals)('別タブのレビューも固定のまま（全体が%s）', async (_name, global) => {
        const chat = await openSide(global);
        answerReviewPicks('uncommittedChanges', 'detached');
        const reviewing = postSide(chat, { type: 'review' });
        await answer(chat, 'thread/settings/update', {});
        await answer(chat, 'review/start', { reviewThreadId: 'thread-R' });
        await resume(chat, 'thread/resume', 'thread-R');
        await reviewing;
        await expectFixed(chat, 'thread-R');
      });

      it.each([
        ['先頭の発言', 'u1'],
        ['途中の発言', 'u2'],
      ])('%sの直前へ戻しても固定のまま', async (_name, messageId) => {
        const chat = await openSide(globals[0][1]);
        const session = (
          panelOf(chat, SIDE) as unknown as {
            session: { getState: () => ChatState; update: (next: unknown) => void };
          }
        ).session;
        session.update({
          ...session.getState(),
          items: [
            { id: 'u1', kind: 'userMessage', text: '最初', turnId: 'turn-1' },
            { id: 'a1', kind: 'agentMessage', text: '応答', turnId: 'turn-1' },
            { id: 'u2', kind: 'userMessage', text: '次', turnId: 'turn-2' },
          ],
        });
        const branching = (
          chat.manager as unknown as {
            restoreBranching: (entry: unknown) => {
              branch: (id: string) => Promise<{ open: () => Promise<void> }>;
            };
          }
        ).restoreBranching(panelOf(chat, SIDE));
        const preparing = branching.branch(messageId);
        if (messageId === 'u2') {
          await answer(chat, 'thread/fork', { thread: { id: 'thread-B' } });
        }
        const opening = (await preparing).open();
        await resume(chat, messageId === 'u2' ? 'thread/resume' : 'thread/start', 'thread-B');
        await opening;
        await expectFixed(chat, 'thread-B');
      });

      it('端末のモデルの会話の書き直しへも、値と固定を組で渡す', async () => {
        const chat = await openSide(globals[0][1]);
        const launch = { model: 'local-model' };
        const manager = chat.manager as unknown as {
          successorInference: () => Promise<unknown>;
          openNew: (...args: unknown[]) => Promise<string | undefined>;
        };
        vi.spyOn(manager, 'successorInference').mockResolvedValue({ ok: true, launch });
        const openNew = vi.spyOn(manager, 'openNew').mockResolvedValue(undefined);
        await postSide(chat, { type: 'editResend', text: '書き直した指示' });
        const args = openNew.mock.calls[0]!;
        expect(args[1]).toMatchObject({ approvalMode: 'on-request', sandbox: 'workspace-write' });
        expect(args[7]).toBe(launch);
        expect(args[8]).toBe(true);
      });

      it('起動時の値が手元に無ければ、続きへ値も固定も渡さない', async () => {
        const chat = await openSide(globals[0][1], null);
        const forking = postSide(chat, { type: 'fork', turnId: 'turn-1' });
        await answer(chat, 'thread/fork', { thread: { id: 'thread-B' } });
        await resume(chat, 'thread/resume', 'thread-B');
        await forking;
        expect(panelOf(chat, 'thread-B').taskConfig).toBeUndefined();
        expect(panelOf(chat, 'thread-B').approvalFixed).toBeFalsy();
      });

      it('既に開いているタブを使い回すときは、値も固定も変えない', async () => {
        const chat = await openChat();
        await chat.manager.openThread('thread-A', 't', '/workspace/root', null, {
          config: presetConfig,
          approvalFixed: true,
        });
        expect(panelOf(chat).taskConfig).toBeUndefined();
        expect(panelOf(chat).approvalFixed).toBeFalsy();
      });
    });
  });
});

describe('任意指示を次の送信だけ切り替える（Issue #2340）', () => {
  const open = async () => {
    __mock.setConfig('agent', { 'chat.turnSummary.instruction': '要約の指示' });
    const chat = await openChat();
    const route = vi.spyOn(chat.session(), 'sendOrQueue').mockResolvedValue('sent');
    const pop = vi.spyOn(chat.session(), 'popLastQueuedForInput');
    return {
      panel: chat,
      route,
      session: chat.session(),
      // 会話の種類によらない操作なので、画面の受け口から届ける
      choose: (message: Record<string, unknown>) =>
        chat.panel.webview.simulateMessage({ type: 'setRequestInstruction', ...message }),
      pop,
      post: chat.post,
      sent: () => route.mock.calls.map(([text]) => text),
      send: async (message: Record<string, unknown>) => {
        await chat.post({ type: 'send', ...message });
        await tick();
      },
    };
  };

  type Opened = Awaited<ReturnType<typeof open>>;
  /** 応答中として、送信を待ち行列へ積ませる。 */
  const holdQueue = (
    session: Opened['session'],
    route: Opened['route'],
    pop: Opened['pop'],
  ): QueuedMessage[] => {
    const queued: QueuedMessage[] = [];
    let seq = 0;
    const state = session.getState();
    vi.spyOn(session, 'getState').mockImplementation(() => ({ ...state, queued }));
    route.mockImplementation((text) => {
      queued.push({ id: `q${String((seq += 1))}`, text, attachments: [] });
      return Promise.resolve('queued' as const);
    });
    pop.mockImplementation(() => queued.pop());
    return queued;
  };

  it('付ける指定は1回だけ効き、次の送信は設定に戻る', async () => {
    const { choose, send, sent } = await open();
    choose({ key: 'turnSummary', value: true });
    await send({ text: '1通目' });
    await send({ text: '2通目' });
    expect(sent()).toEqual(['1通目\n\n要約の指示', '2通目']);
  });

  it('一覧とボタンからの送信、CLIのコマンドは指定を使わず、入力欄の次の依頼まで残す', async () => {
    const { choose, send, sent } = await open();
    choose({ key: 'turnSummary', value: true });
    await send({ text: '一覧から', fromUser: true });
    await send({ text: '/code-review', fromButton: true });
    await send({ text: '/status' });
    await send({ text: '依頼' });
    expect(sent()).toEqual(['一覧から', '/code-review', '/status', '依頼\n\n要約の指示']);
  });

  it('送信に失敗したら指定も戻り、送り直しに付く', async () => {
    const { choose, send, sent, route } = await open();
    choose({ key: 'turnSummary', value: true });
    route.mockImplementationOnce(() => {
      throw new Error('切断');
    });
    await send({ text: '依頼' });
    await send({ text: '依頼' });
    expect(sent()).toEqual(['依頼\n\n要約の指示', '依頼\n\n要約の指示']);
  });

  it('待ち行列から戻すと、連結前の本文と、その項目の指定に戻る', async () => {
    const { choose, post, send, sent, route, pop, panel, session } = await open();
    holdQueue(session, route, pop);
    const restored = () => [
      sentOfType(panel, 'restoreQueuedText').at(-1)?.['text'],
      sentOfType(panel, 'requestInstructions').at(-1)?.['view'],
    ];

    choose({ key: 'turnSummary', value: true });
    await send({ text: '先' });
    // 設定がオフなので、外す指定をした発言と指定の無い発言は同じ本文になる
    choose({ key: 'turnSummary', value: false });
    await send({ text: '同じ' });
    await send({ text: '同じ' });
    expect(sent()).toEqual(['先\n\n要約の指示', '同じ', '同じ']);

    await post({ type: 'popLastQueuedForInput' });
    expect(restored()).toEqual(['同じ', expect.objectContaining({ hint: '' })]);
    expect(restored()[1]).toMatchObject({ actions: { turnSummary: { value: true } } });
    await post({ type: 'popLastQueuedForInput' });
    expect(restored()[1]).toMatchObject({ actions: { turnSummary: { value: null } } });

    choose({ key: 'turnSummary', value: null });
    await post({ type: 'popLastQueuedForInput' });
    expect(restored()).toEqual([
      '先',
      expect.objectContaining({ hint: '次の送信に追加: ターン要約（今回だけ）' }),
    ]);
  });

  it('ほかの項目を取り消したり、送れずに項目が戻ったりしても、指定を取り違えない', async () => {
    const { choose, post, send, route, pop, panel, session } = await open();
    const queued = holdQueue(session, route, pop);
    const action = () =>
      (sentOfType(panel, 'requestInstructions').at(-1)?.['view'] as RequestInstructionView).actions
        .turnSummary.value;

    choose({ key: 'turnSummary', value: false });
    await send({ text: '同じ' });
    await send({ text: '同じ' });
    // 指定のある1件目を取り消すと、残る2件目に指定は無い
    queued.shift();
    await post({ type: 'popLastQueuedForInput' });
    expect(action()).toBe(true);

    choose({ key: 'turnSummary', value: true });
    await send({ text: '送信中' });
    const sending = queued.splice(0);
    await send({ text: '後' });
    queued.splice(0, 1, ...sending);
    await post({ type: 'popLastQueuedForInput' });
    expect(sentOfType(panel, 'restoreQueuedText').at(-1)?.['text']).toBe('送信中');
    expect(action()).toBeNull();
  });

  it('形の合わない指定は受け付けない', async () => {
    const { choose, send, sent } = await open();
    choose({ key: '__proto__', value: true });
    choose({ key: 'turnSummary', value: 'true' });
    await send({ text: '依頼' });
    expect(sent()).toEqual(['依頼']);
  });
});
