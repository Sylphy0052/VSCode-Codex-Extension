import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { __mock } from '../mocks/vscode';
import type { CodexProfile } from '../../src/codex/profileStore';
import type { AccountView } from '../../src/provider/account';
import {
  manageCodexProfiles,
  type CodexProfileCommandDeps,
} from '../../src/view/codexProfileCommands';

/** Codexのプロファイル管理コマンド（Issue #2427）。 */
const profile: CodexProfile = { id: 'p1', cli: 'codex', name: '仕事', homeDir: '/h/profiles/p1' };

const chatgpt = (email: string): AccountView => ({
  loggedIn: true,
  method: 'ChatGPTアカウント',
  identity: email,
  plan: 'plus',
});

type Deps = CodexProfileCommandDeps;
interface Spies {
  add: Mock<Deps['store']['add']>;
  remove: Mock<Deps['store']['remove']>;
  logout: Mock<Deps['logout']>;
  closeConnection: Mock<Deps['closeConnection']>;
  relogin: Mock<Deps['relogin']>;
  ensureLayout: Mock<Deps['ensureLayout']>;
  calls: string[];
}

function make(overrides: Partial<CodexProfileCommandDeps> = {}): {
  deps: CodexProfileCommandDeps;
  spies: Spies;
} {
  const calls: string[] = [];
  const spies: Spies = {
    add: vi.fn<Deps['store']['add']>(() => Promise.resolve({ ok: true as const, value: profile })),
    remove: vi.fn<Deps['store']['remove']>(() => {
      calls.push('remove');
      return Promise.resolve({ ok: true as const, value: null });
    }),
    logout: vi.fn<Deps['logout']>(() => {
      calls.push('logout');
      return Promise.resolve({ code: 0, stdout: '', stderr: '' });
    }),
    closeConnection: vi.fn<Deps['closeConnection']>(() => {
      calls.push('close');
      return { ok: true as const };
    }),
    relogin: vi.fn<Deps['relogin']>(() =>
      Promise.resolve({ ok: true, message: 'ログインを確認しました' }),
    ),
    ensureLayout: vi.fn<Deps['ensureLayout']>(() => Promise.resolve({})),
    calls,
  };
  const deps: CodexProfileCommandDeps = {
    store: {
      list: () => Promise.resolve([profile]),
      add: spies.add,
      remove: spies.remove,
    },
    defaultHome: '/h',
    defaultCredentialsStore: () => Promise.resolve(undefined),
    ensureLayout: spies.ensureLayout,
    logout: spies.logout,
    loginCommand: (home) => `login ${home}`,
    readAllAccounts: () =>
      Promise.resolve([{ id: 'p1', name: '仕事', account: chatgpt('work@example.com') }]),
    readDefaultAccount: () => Promise.resolve(chatgpt('default@example.com')),
    conversationCounts: () => new Map(),
    closeConnection: spies.closeConnection,
    relogin: spies.relogin,
    ...overrides,
  };
  return { deps, spies };
}

type Item = { label: string; description?: string; profile?: CodexProfile; action?: string };

/** 一覧ではプロファイルを、操作の選択では指定の操作を選ぶ。 */
function pick(action: string, seen?: Item[]): void {
  __mock.showQuickPickAnswer = (items) => {
    const list = items as readonly Item[];
    seen?.push(...list);
    return list.find((i) => i.profile?.id === 'p1' || i.action === action);
  };
}

describe('manageCodexProfiles', () => {
  beforeEach(() => {
    __mock.reset();
  });

  describe('追加', () => {
    beforeEach(() => {
      __mock.showQuickPickAnswer = (items) =>
        (items as readonly Item[]).find((i) => i.profile === undefined);
      __mock.showInputBoxAnswer = '仕事';
    });

    it('既定の保存先がfile以外なら平文保存を確認し、取り消せば追加しない', async () => {
      __mock.showWarningMessageAnswer = undefined;
      const { deps, spies } = make({ defaultCredentialsStore: () => Promise.resolve('keyring') });
      await manageCodexProfiles(deps);
      expect(spies.add).not.toHaveBeenCalled();
    });

    it('確認に応じれば追加し、ログインのコマンドを端末へ入力する', async () => {
      __mock.showWarningMessageAnswer = '平文で保存して追加';
      const { deps, spies } = make({ defaultCredentialsStore: () => Promise.resolve('auto') });
      await manageCodexProfiles(deps);
      expect(spies.add).toHaveBeenCalledWith('仕事');
      expect(spies.ensureLayout).toHaveBeenCalledWith('/h/profiles/p1', '/h');
    });

    it('fileか未設定なら確認せずに追加する', async () => {
      __mock.showWarningMessageAnswer = undefined;
      const { deps, spies } = make({ defaultCredentialsStore: () => Promise.resolve('file') });
      await manageCodexProfiles(deps);
      expect(spies.add).toHaveBeenCalledTimes(1);
    });
  });

  describe('一覧', () => {
    it('既定のアカウントや他のプロファイル（未起動を含む）と同じなら知らせる', async () => {
      const seen: Item[] = [];
      pick('login', seen);
      const { deps } = make({
        readAllAccounts: () =>
          Promise.resolve([
            { id: 'p1', name: '仕事', account: chatgpt('Dup@example.com') },
            { id: 'p2', name: '個人', account: chatgpt('dup@example.com') },
          ]),
      });
      await manageCodexProfiles(deps);
      expect(seen.find((i) => i.profile?.id === 'p1')?.description).toContain(
        '「個人」と同じアカウント',
      );

      const seenDefault: Item[] = [];
      pick('login', seenDefault);
      const same = make({ readDefaultAccount: () => Promise.resolve(chatgpt('WORK@example.com')) });
      await manageCodexProfiles(same.deps);
      expect(seenDefault.find((i) => i.profile?.id === 'p1')?.description).toContain(
        '既定のアカウントと同じアカウント',
      );
    });
  });

  describe('ログインし直した', () => {
    it('再ログインが通っても、他と同じアカウントなら警告する', async () => {
      pick('relogin');
      const { deps, spies } = make({
        readDefaultAccount: () => Promise.resolve(chatgpt('work@example.com')),
      });
      await manageCodexProfiles(deps);
      expect(spies.relogin).toHaveBeenCalledWith('p1');
      expect(
        __mock.messages.warnings.some((m) => m.includes('既定のアカウントと同じアカウント')),
      ).toBe(true);
    });

    it('再ログインが通らなければその理由を出す', async () => {
      pick('relogin');
      const { deps } = make({
        relogin: () => Promise.resolve({ ok: false, message: '未ログインです' }),
      });
      await manageCodexProfiles(deps);
      expect(__mock.messages.warnings.some((m) => m.includes('未ログインです'))).toBe(true);
    });

    it('接続が未起動で再ログインが確かめずに通っても、未ログインなら成功と出さない', async () => {
      pick('relogin');
      const { deps } = make({
        readAllAccounts: () =>
          Promise.resolve([
            {
              id: 'p1',
              name: '仕事',
              account: { ...chatgpt('work@example.com'), loggedIn: false },
            },
          ]),
      });
      await manageCodexProfiles(deps);
      expect(__mock.messages.warnings.some((m) => m.includes('要ログイン'))).toBe(true);
      expect(__mock.messages.infos).toHaveLength(0);
    });
  });

  describe('ログアウト・削除', () => {
    it.each(['logout', 'remove'])('会話が開いている間は%sを断る', async (action) => {
      pick(action);
      const { deps, spies } = make({ conversationCounts: () => new Map([['p1', 2]]) });
      await manageCodexProfiles(deps);
      expect(spies.logout).not.toHaveBeenCalled();
      expect(spies.remove).not.toHaveBeenCalled();
      expect(__mock.messages.errors[0]).toContain('2件開いています');
    });

    it.each(['logout', 'remove'])('確認の後に会話が開かれたら%sしない', async (action) => {
      pick(action);
      let n = 0;
      const { deps, spies } = make({
        conversationCounts: () => new Map([['p1', n++ === 0 ? 0 : 1]]),
      });
      await manageCodexProfiles(deps);
      expect(spies.logout).not.toHaveBeenCalled();
      expect(spies.remove).not.toHaveBeenCalled();
    });

    it('削除は接続を閉じてから消し、閉じられなければ消さない', async () => {
      pick('remove');
      const ok = make();
      await manageCodexProfiles(ok.deps);
      expect(ok.spies.calls).toEqual(['close', 'remove']);

      __mock.reset();
      pick('remove');
      const ng = make({ closeConnection: () => ({ ok: false, reason: '開始している途中です' }) });
      await manageCodexProfiles(ng.deps);
      expect(ng.spies.remove).not.toHaveBeenCalled();
      expect(__mock.messages.errors[0]).toContain('開始している途中です');
    });

    it('ログアウトの前後に接続を閉じ、古い資格情報で動き続けさせない', async () => {
      pick('logout');
      const { deps, spies } = make();
      await manageCodexProfiles(deps);
      expect(spies.calls).toEqual(['close', 'logout', 'close']);
    });

    it('ログアウトの前に閉じられなければ実行しない', async () => {
      pick('logout');
      const { deps, spies } = make({
        closeConnection: () => ({ ok: false, reason: '開始している途中です' }),
      });
      await manageCodexProfiles(deps);
      expect(spies.logout).not.toHaveBeenCalled();
    });

    it('削除の確認を取り消せば何もしない', async () => {
      pick('remove');
      __mock.showWarningMessageAnswer = undefined;
      const { deps, spies } = make();
      await manageCodexProfiles(deps);
      expect(spies.closeConnection).not.toHaveBeenCalled();
      expect(spies.remove).not.toHaveBeenCalled();
    });
  });
});
