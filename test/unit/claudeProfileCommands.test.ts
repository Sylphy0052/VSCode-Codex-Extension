import { beforeEach, describe, expect, it, vi } from 'vitest';
import { __mock } from '../mocks/vscode';
import type { ClaudeProfile, ClaudeProfileStore } from '../../src/claude/profileStore';
import {
  manageClaudeProfiles,
  type ProfileCommandDeps,
} from '../../src/view/claudeProfileCommands';

/** プロファイル管理コマンドの削除と失敗の扱い（Issue #2427）。 */
const profile: ClaudeProfile = {
  id: 'p1',
  cli: 'claude',
  name: '仕事',
  configDir: '/h/profiles/p1',
};

function deps(
  store: Partial<ClaudeProfileStore>,
  countOpenSessions: (id: string) => number,
  countUnfinishedRuns?: (id: string) => number,
): ProfileCommandDeps {
  return {
    store: store as ClaudeProfileStore,
    claudeHome: '/h',
    readAccount: () => Promise.resolve({ ok: false, reason: 'テスト' }),
    logout: () => Promise.resolve({ code: 0, stdout: '', stderr: '' }),
    claudePath: () => 'claude',
    countOpenSessions,
    ...(countUnfinishedRuns === undefined ? {} : { countUnfinishedRuns }),
  };
}

/** 一覧ではプロファイルを、操作の選択では「削除」を選ぶ。 */
function pickRemove(): void {
  __mock.showQuickPickAnswer = (items) =>
    (items as readonly { label: string; profile?: ClaudeProfile; action?: string }[]).find(
      (item) => item.profile?.id === 'p1' || item.action === 'remove',
    );
}

describe('manageClaudeProfiles', () => {
  beforeEach(() => {
    __mock.reset();
  });

  it('開いている会話があるプロファイルは削除しない', async () => {
    pickRemove();
    const remove = vi.fn(() => Promise.resolve({ ok: true as const, value: null }));
    await manageClaudeProfiles(deps({ list: () => Promise.resolve([profile]), remove }, () => 2));
    expect(remove).not.toHaveBeenCalled();
    expect(__mock.messages.errors[0]).toContain('2件開いています');
  });

  it('終わっていないrunがそのプロファイルを使うなら削除しない（Issue #2427）', async () => {
    pickRemove();
    const remove = vi.fn(() => Promise.resolve({ ok: true as const, value: null }));
    await manageClaudeProfiles(
      deps(
        { list: () => Promise.resolve([profile]), remove },
        () => 0,
        () => 1,
      ),
    );
    expect(remove).not.toHaveBeenCalled();
    expect(__mock.messages.errors[0]).toContain('runが1件');
  });

  it('確認の間に会話が開かれたら削除しない', async () => {
    pickRemove();
    const remove = vi.fn(() => Promise.resolve({ ok: true as const, value: null }));
    let calls = 0;
    await manageClaudeProfiles(
      deps({ list: () => Promise.resolve([profile]), remove }, () => (calls++ === 0 ? 0 : 1)),
    );
    expect(remove).not.toHaveBeenCalled();
    expect(__mock.messages.errors[0]).toContain('1件開いています');
  });

  it('開いている会話が無ければ確認のうえ削除する', async () => {
    pickRemove();
    const remove = vi.fn(() => Promise.resolve({ ok: true as const, value: null }));
    const onRemoved = vi.fn();
    await manageClaudeProfiles({
      ...deps({ list: () => Promise.resolve([profile]), remove }, () => 0),
      onRemoved,
    });
    expect(remove).toHaveBeenCalledWith('p1');
    expect(onRemoved).toHaveBeenCalledWith('p1');
    expect(__mock.messages.errors).toEqual([]);
  });

  it('索引を読めなければ例外にせず通知する', async () => {
    await manageClaudeProfiles(
      deps({ list: () => Promise.reject(new Error('索引が壊れています')) }, () => 0),
    );
    expect(__mock.messages.errors[0]).toContain('索引が壊れています');
  });
});
