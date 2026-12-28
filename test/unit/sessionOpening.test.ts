import { describe, expect, it, vi } from 'vitest';
import { MissionControlConversations } from '../../src/view/missionControlConversations';
import type { HistoryBody } from '../../src/view/historyBodySearch';
import { SessionOpenings, type SessionEndpoint } from '../../src/view/sessionOpening';

function recorded(text: string, complete = true): HistoryBody {
  return { text, recorded: true, complete };
}

function endpoint(provider: SessionEndpoint['provider']): SessionEndpoint {
  return {
    provider,
    threadId: 'same',
    cwd: '/work',
    title: 'same',
    process: { pid: 123 },
    session: {},
    request: 'turn',
    history: () => provider + 'の履歴',
    reveal: vi.fn(),
  };
}

it.each(['codex', 'antigravity'] as const)(
  '共通画面だけで開いた%sに復帰し、同じID・PIDの再登録後は元の履歴を返す',
  async (provider) => {
    const post = vi.fn();
    const execute = vi.fn();
    const host = new MissionControlConversations(post, vi.fn());
    const openings = new SessionOpenings('w', () => host.sessionEndpoints(), vi.fn(), vi.fn());
    host.onSessionEnded = openings.ended;
    const register = (generation: number) => {
      const live = endpoint(provider);
      live.history = () => '履歴' + String(generation);
      const target = {
        provider,
        generation,
        sessionId: live.threadId,
        rootId: live.cwd,
        environmentId: 'local',
        accountRef: 'account',
        windowId: 'w',
      };
      return host.register(
        { target, revision: 0 },
        { provider, capabilities: {}, execute, endpoint: () => live },
        () => 0,
      );
    };
    const original = register(1);
    const { generation, status } = openings.list([])[0]!.opening!;
    expect(status).toBe('running');
    const open = () => openings.openSession('w', 'same', generation, 'terminal');
    for (let i = 0; i < 2; i++) {
      expect(await open()).toEqual({ kind: 'terminal' });
      expect(post).toHaveBeenLastCalledWith(
        expect.objectContaining({ reveal: true, selected: expect.any(String) }),
      );
    }
    if (provider === 'antigravity') {
      // 再読込は選択を残して購読と表示を消す。ACPは終了していない。
      host.receive({ action: 'reload', seq: 1 });
      expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ output: '' }));
      expect(await open()).toEqual({ kind: 'terminal' });
      expect(post).toHaveBeenLastCalledWith(
        expect.objectContaining({ reveal: true, subscribed: false, output: '履歴1' }),
      );
    }
    original.dispose();
    register(2);
    post.mockClear();
    expect(await open()).toMatchObject({ kind: 'history', text: '履歴1' });
    expect(post).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  },
);

describe.each(['claude', 'codex', 'antigravity'] as const)('%sの履歴と復帰', (provider) => {
  function setup() {
    const original = endpoint(provider);
    const other = endpoint(provider === 'codex' ? 'claude' : 'codex');
    const terminals = [original, other];
    const resume = vi.fn(async (_item: unknown): Promise<string | undefined> => undefined);
    const sessions = new SessionOpenings(
      'window',
      () => terminals,
      async () => recorded('記録'),
      resume,
    );
    const row = () => sessions.list([]).find((i) => i.provider === provider)!.opening!;
    return { original, other, terminals, resume, sessions, row };
  }

  it('復帰を繰り返しても表示だけで、同じIDの別CLIへ渡さない', async () => {
    const { original, other, sessions, row, resume } = setup();
    const { generation, status } = row();
    expect(status).toBe('running');
    for (let i = 0; i < 2; i++)
      expect(await sessions.openSession('window', 'same', generation, 'terminal')).toEqual({
        kind: 'terminal',
      });
    expect(original.reveal).toHaveBeenCalledTimes(2);
    expect(await sessions.openSession('other', 'same', generation, 'terminal')).toEqual({
      kind: 'unknown',
    });
    expect(await sessions.openSession('window', 'another', generation, 'terminal')).toEqual({
      kind: 'unknown',
    });
    expect(other.reveal).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it('表示直前の終了とPID再利用では元の履歴を返す', async () => {
    const { original, terminals, sessions, row, resume } = setup();
    const { generation } = row();
    sessions.ended(original);
    terminals.shift();
    expect(await sessions.openSession('window', 'same', generation, 'terminal')).toMatchObject({
      kind: 'history',
      status: 'ended',
      text: provider + 'の履歴',
    });
    const replacement = endpoint(provider);
    terminals.push(replacement);
    expect(await sessions.openSession('window', 'same', generation, 'terminal')).toMatchObject({
      kind: 'history',
      text: provider + 'の履歴',
    });
    expect(replacement.reveal).not.toHaveBeenCalled();
    expect(original.reveal).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it('同じID・PIDの交代先も閉じた後、元の行には元の履歴だけを返す', async () => {
    const { original, terminals, sessions, row } = setup();
    const { generation } = row();
    sessions.ended(original);
    terminals.shift();
    const replacement = { ...endpoint(provider), history: () => '交代後' };
    terminals.push(replacement);
    sessions.ended(replacement);
    terminals.pop();
    expect(await sessions.openSession('window', 'same', generation, 'terminal')).toMatchObject({
      kind: 'history',
      text: provider + 'の履歴',
    });
    expect(await sessions.openSession('window', 'same', row().generation, 'history')).toMatchObject(
      {
        text: '交代後',
      },
    );
  });

  it('記録ファイルが消えても終了タブの発話は閲覧でき、再開はできない', async () => {
    const { original, terminals, sessions, resume } = setup();
    const item = sessions.list([]).find((i) => i.provider === provider)!;
    sessions.ended(original);
    terminals.shift();
    const saved = sessions.list([{ ...item, transcriptMissing: true }])[0]!;
    expect(saved.transcriptMissing).not.toBe(true);
    expect(saved.opening?.resumable).toBe(false);
    const generation = saved.opening!.generation;
    expect(await sessions.openSession('window', 'same', generation, 'history')).toMatchObject({
      text: provider + 'の履歴',
    });
    await sessions.openSession('window', 'same', generation, 'resume');
    expect(resume).not.toHaveBeenCalled();
  });

  it('プロセスだけが終了した場合もタブに残る履歴を読む', async () => {
    const { original, sessions, row, resume } = setup();
    const { generation } = row();
    original.process = undefined;
    original.ended = true;
    expect(await sessions.openSession('window', 'same', generation, 'terminal')).toEqual({
      kind: 'history',
      status: 'ended',
      text: provider + 'の履歴',
    });
    expect(row().status).toBe('ended');
    expect(original.reveal).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it('画面の復元待ちで発話が空でも記録を読める', async () => {
    const { original, sessions, row, resume } = setup();
    original.process = undefined;
    original.history = () => '';
    expect(await sessions.openSession('window', 'same', row().generation, 'history')).toMatchObject(
      {
        kind: 'history',
        text: '記録',
      },
    );
    expect(resume).not.toHaveBeenCalled();
  });

  it('同じタブでも処理交代と接続断を検出し、再送しない', async () => {
    const { original, sessions, row, resume } = setup();
    const { generation } = row();
    original.request = 'next';
    expect(await sessions.openSession('window', 'same', generation, 'terminal')).toMatchObject({
      kind: 'history',
    });
    original.request = 'turn';
    original.process = { pid: 123 };
    expect(await sessions.openSession('window', 'same', generation, 'terminal')).toMatchObject({
      kind: 'history',
    });
    original.process = undefined;
    const unknown = row();
    expect(unknown).toMatchObject({ status: 'unknown', resumable: false });
    expect(await sessions.openSession('window', 'same', unknown.generation, 'resume')).toEqual({
      kind: 'unknown',
    });
    expect(original.reveal).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it('一覧外でタブにだけ残る履歴は、直接ロードできるAntigravityだけ再開できる', async () => {
    const { original, sessions, terminals, row, resume } = setup();
    sessions.ended(original);
    terminals.shift();
    const { generation, resumable } = row();
    expect(resumable).toBe(provider === 'antigravity');
    await sessions.openSession('window', 'same', generation, 'resume');
    expect(resume).toHaveBeenCalledTimes(provider === 'antigravity' ? 1 : 0);
  });

  it('再読込しても過去の要求を拒否し、明示した再開だけを一度行う', async () => {
    const { original, terminals, sessions, resume } = setup();
    const [stored] = sessions.list([]);
    const row = () => sessions.list([stored!])[0]!.opening!;
    sessions.ended(original);
    terminals.shift();
    const first = row();
    expect(first.status).toBe('ended');
    expect(await sessions.openSession('window', 'same', first.generation, 'history')).toMatchObject(
      { kind: 'history', text: provider + 'の履歴' },
    );
    const second = row();
    expect(await sessions.openSession('window', 'same', first.generation, 'resume')).toEqual({
      kind: 'unknown',
    });
    expect(resume).not.toHaveBeenCalled();
    const pending = sessions.openSession('window', 'same', second.generation, 'resume');
    const duplicate = sessions.openSession('window', 'same', second.generation, 'resume');
    const reload = sessions.openSession('window', 'same', row().generation, 'resume');
    expect(await pending).toEqual({ kind: 'resumable' });
    expect(await duplicate).toEqual({ kind: 'unknown' });
    expect(await reload).toEqual({ kind: 'unknown' });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume.mock.calls[0]?.[0]).not.toHaveProperty('text');
  });
});

describe('forView（ブラウザーのタブ。Issue #2517）', () => {
  it('別の画面の一覧の読み込みで、先に渡した行を消さない', async () => {
    const live = endpoint('claude');
    const openings = new SessionOpenings('w', () => [live], vi.fn(), vi.fn());
    const view = openings.forView(() => [live]);
    const { generation } = openings.list([])[0]!.opening!;
    view.list([]);
    view.reset();
    expect(await openings.openSession('w', 'same', generation, 'terminal')).toEqual({
      kind: 'terminal',
    });
  });

  it('画面ごとに照合する接続を分け、終了の控えは共有する', async () => {
    const shown = endpoint('claude');
    const other = { ...endpoint('claude'), session: {}, reveal: vi.fn() };
    const openings = new SessionOpenings('w', () => [shown], vi.fn(), vi.fn());
    const view = openings.forView(() => [other]);
    const row = view.list([])[0]!.opening!;
    expect(await view.openSession('w', 'same', row.generation, 'terminal')).toEqual({
      kind: 'terminal',
    });
    expect(other.reveal).toHaveBeenCalled();
    expect(shown.reveal).not.toHaveBeenCalled();
    // ブラウザーで終えた会話も、VS Code版の履歴に終了として出る
    openings.ended({ ...shown, process: undefined, history: () => '終えた履歴' });
    view.dispose();
    const parent = openings.forView(() => []);
    expect(parent.list([])[0]!.opening!.status).toBe('ended');
  });

  it('切れ目が絵文字の途中でも、終了の控えの末尾を書き換えない', async () => {
    const live = endpoint('claude');
    const history = `${'a'.repeat(10)}😀${'b'.repeat(63999)}`;
    const openings = new SessionOpenings('w', () => [], vi.fn(), vi.fn());
    openings.ended({ ...live, process: undefined, history: () => history });
    const row = openings.list([])[0]!.opening!;
    expect(await openings.openSession('w', 'same', row.generation, 'history')).toMatchObject({
      text: `…（直近の発話を表示）\n${history.slice(-64000)}`,
    });
  });

  it('画面に渡した履歴の読み方を使い、VS Code版の読み方を使わない（Issue #2518）', async () => {
    const live = endpoint('claude');
    const read = vi.fn(async () => recorded('VS Code版の履歴'));
    const viewRead = vi.fn(async () => recorded('タブの履歴'));
    const openings = new SessionOpenings('w', () => [live], read, vi.fn());
    const view = openings.forView(() => [], viewRead, vi.fn());
    openings.ended({ ...live, process: undefined, history: () => '' });
    const row = view.list([])[0]!.opening!;
    expect(await view.openSession('w', 'same', row.generation, 'history')).toMatchObject({
      kind: 'history',
      text: 'タブの履歴',
    });
    expect(viewRead).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  });
});
