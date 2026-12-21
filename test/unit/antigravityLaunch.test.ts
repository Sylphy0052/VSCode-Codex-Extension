import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  launchAntigravitySession,
  readAntigravityModels,
  launchAntigravityCandidate,
  toBrowserLauncher,
  type AntigravityLauncher,
} from '../../src/view/antigravityLaunch';
import { parseLaunchRequest } from '../../src/view/missionControlLaunch';
import { checkWebMessage } from '../../src/view/missionControlWebPolicy';

const base = { provider: 'antigravity', cwd: '/repo', prompt: '依頼', worktree: false };

describe('Antigravityの起動要求の検証（Issue #2653）', () => {
  it('モデルと実行モードを受け取り、空の指定はCLIの既定として落とす', () => {
    expect(parseLaunchRequest({ ...base, model: 'm', mode: 'auto' })).toEqual({
      ...base,
      model: 'm',
      mode: 'auto',
    });
    expect(parseLaunchRequest({ ...base, model: '', mode: '', draft: ' ' })).toEqual(base);
  });

  it.each(['effort', 'approval', 'preset', 'profile'])(
    '対象外の項目は、項目名を付けて拒否する: %s',
    (key) => {
      const result = parseLaunchRequest({ ...base, [key]: 'x' });
      expect(result).toEqual(expect.stringContaining(key));
    },
  );

  it('ローカルの推論先とモデルの組を受け取る（Issue #2671）', () => {
    expect(
      parseLaunchRequest({
        ...base,
        localEndpoint: 'ollama',
        localModel: 'qwen3:1.7b',
        mode: 'plan',
      }),
    ).toEqual({ ...base, localEndpoint: 'ollama', localModel: 'qwen3:1.7b', mode: 'plan' });
  });

  it.each([{ localEndpoint: 'ollama' }, { localModel: 'qwen3:1.7b' }])(
    'ローカルの推論先とモデルの片方だけでは、クラウドで始めずに拒否する: %j',
    (patch) => {
      expect(parseLaunchRequest({ ...base, ...patch })).toBe(
        'ローカルの推論先とモデルを両方選んでください',
      );
    },
  );

  it('ローカルの推論先とクラウドのモデルは同時に指定できない', () => {
    expect(
      parseLaunchRequest({ ...base, model: 'm', localEndpoint: 'ollama', localModel: 'q' }),
    ).toBe('ローカルの推論先とモデルは同時に指定できません');
  });

  it.each([
    { localEndpoint: 1, localModel: 'q' },
    { localEndpoint: 'o', localModel: 'a\nb' },
  ])('ローカルの推論先の不正な値は拒否する: %j', (patch) => {
    expect(typeof parseLaunchRequest({ ...base, ...patch })).toBe('string');
  });

  it.each([['bypass'], [1], [['auto']], [{}]])('知らない実行モードは拒否する: %j', (mode) => {
    expect(parseLaunchRequest({ ...base, mode })).toBe('実行モードの指定が不正です');
  });

  it.each([{ model: 'a\nb' }, { model: 'm'.repeat(201) }, { cwd: 'repo' }, { prompt: 1 }])(
    '共通の項目も他のCLIと同じく検証する: %j',
    (patch) => {
      expect(typeof parseLaunchRequest({ ...base, ...patch })).toBe('string');
    },
  );
});

describe('ブラウザーからのAntigravityの起動（Issue #2653）', () => {
  const allowed = (patch: object) =>
    checkWebMessage({ type: 'launch', seq: 1, ...base, ...patch }).allowed;

  it.each([{}, { mode: '' }, { mode: 'plan' }, { mode: 'default' }])('許す: %j', (patch) => {
    expect(allowed(patch)).toBe(true);
  });

  it.each([{ mode: 'accept-edits' }, { mode: 'auto' }, { mode: 'unknown' }, { mode: ['auto'] }])(
    '操作を自動で承認するモードと知らない値は拒否する: %j',
    (patch) => {
      expect(allowed(patch)).toBe(false);
    },
  );

  it('CodexとClaudeの起動は変えない', () => {
    expect(allowed({ provider: 'codex' })).toBe(true);
    expect(allowed({ provider: 'claude' })).toBe(true);
  });
});

describe('Antigravityの会話を始める処理（Issue #2653）', () => {
  const antigravity = {
    findLaunchProblem: vi.fn<AntigravityLauncher['findLaunchProblem']>(),
    launchModels: vi.fn<AntigravityLauncher['launchModels']>(),
    recordWorktree: vi.fn<AntigravityLauncher['recordWorktree']>(),
    launch: vi.fn<AntigravityLauncher['launch']>(),
  };
  const createWorktree = vi.fn();
  const removeWorktree = vi.fn();
  const warn = vi.fn();
  const deps = { antigravity, createWorktree, removeWorktree, warn };
  const request = {
    provider: 'antigravity' as const,
    cwd: '/repo',
    prompt: '依頼',
    worktree: true,
    model: 'm',
  };

  beforeEach(() => {
    vi.resetAllMocks();
    antigravity.launch.mockResolvedValue('s');
    createWorktree.mockResolvedValue({ ok: true, cwd: '/link/wt' });
    antigravity.recordWorktree.mockResolvedValue('/real/wt');
  });

  it('作ったworktreeを記録し、その実パスで始める', async () => {
    await expect(launchAntigravitySession(request, true, deps)).resolves.toEqual({
      ok: true,
      cwd: '/real/wt',
      threadId: 's',
    });
    expect(antigravity.recordWorktree).toHaveBeenCalledWith('/link/wt');
    expect(antigravity.launch).toHaveBeenCalledWith({
      cwd: '/real/wt',
      model: 'm',
      mode: '',
      prompt: '依頼',
      draft: '',
      canChoose: true,
    });
  });

  it('ローカルの推論先を、会話を開く側へ渡す（Issue #2671）', async () => {
    await launchAntigravitySession(
      {
        provider: 'antigravity',
        cwd: '/repo',
        prompt: '依頼',
        worktree: false,
        localEndpoint: 'ollama',
        localModel: 'qwen3:1.7b',
      },
      true,
      deps,
    );
    expect(antigravity.launch).toHaveBeenCalledWith(
      expect.objectContaining({
        model: '',
        local: { endpointId: 'ollama', modelId: 'qwen3:1.7b' },
      }),
    );
  });

  it('始められないフォルダーでは、worktreeも会話も作らない', async () => {
    antigravity.findLaunchProblem.mockReturnValue('許していない');
    await expect(launchAntigravitySession(request, true, deps)).resolves.toEqual({
      ok: false,
      error: '許していない',
    });
    expect(createWorktree).not.toHaveBeenCalled();
    expect(antigravity.launch).not.toHaveBeenCalled();
  });

  it('始められなければ、作ったworktreeを撤去して理由だけを返す', async () => {
    antigravity.launch.mockRejectedValue(new Error('接続できない'));
    removeWorktree.mockResolvedValue(undefined);
    await expect(launchAntigravitySession(request, true, deps)).resolves.toEqual({
      ok: false,
      error: '接続できない',
    });
    expect(removeWorktree.mock.calls).toEqual([['/link/wt']]);
  });

  it.each([
    [() => Promise.resolve('ブランチが残った: mc/1'), 'ブランチが残った: mc/1'],
    [() => Promise.reject(new Error('gitが無い')), '/real/wt'],
  ])('撤去しきれなければ、残ったものも返す: %#', async (remove, left) => {
    antigravity.launch.mockRejectedValue(new Error('接続できない'));
    removeWorktree.mockImplementation(remove);
    const result = JSON.stringify(await launchAntigravitySession(request, true, deps));
    expect(result).toContain('接続できない');
    expect(result).toContain(left);
  });

  it('始められたときと、もとのフォルダーで始めるときは何も撤去しない', async () => {
    await launchAntigravitySession(request, true, deps);
    antigravity.launch.mockRejectedValue(new Error('接続できない'));
    await expect(
      launchAntigravitySession({ ...request, worktree: false }, true, deps),
    ).resolves.toEqual({ ok: false, error: '接続できない' });
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it('作成済みのworktreeを渡すときは、開く前に記録し、フォーカスを奪わずに開く。失敗しても撤去しない', async () => {
    const given = { ...request, cwd: '/link/given', worktree: false };
    await expect(
      launchAntigravitySession(given, false, deps, {
        background: true,
        allowAnyMode: true,
        recordGivenWorktree: true,
      }),
    ).resolves.toEqual({ ok: true, cwd: '/real/wt', threadId: 's' });
    expect(createWorktree).not.toHaveBeenCalled();
    expect(antigravity.recordWorktree).toHaveBeenCalledWith('/link/given');
    expect(antigravity.launch).toHaveBeenCalledWith({
      cwd: '/real/wt',
      model: 'm',
      mode: '',
      prompt: '依頼',
      draft: '',
      canChoose: false,
      allowAnyMode: true,
      background: true,
    });
    antigravity.launch.mockRejectedValue(new Error('接続できない'));
    await expect(
      launchAntigravitySession(given, false, deps, { background: true, recordGivenWorktree: true }),
    ).resolves.toEqual({ ok: false, error: '接続できない' });
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it('作成済みのworktreeは記録前の信頼の確認で断らず、記録してから開く', async () => {
    // 記録するまでは信頼済みの場所ではない
    antigravity.findLaunchProblem.mockReturnValue('信頼済みではない');
    const given = { ...request, cwd: '/link/given', worktree: false };
    await expect(
      launchAntigravitySession(given, false, deps, { recordGivenWorktree: true }),
    ).resolves.toEqual({ ok: true, cwd: '/real/wt', threadId: 's' });
    expect(antigravity.recordWorktree).toHaveBeenCalledWith('/link/given');
    // 記録しない起動では、従来どおり先に断る
    await expect(
      launchAntigravitySession({ ...request, worktree: false }, true, deps),
    ).resolves.toEqual({ ok: false, error: '信頼済みではない' });
  });

  it('既定の起動は、記録もbackgroundも、実行モードを絞らない指定も付けない', async () => {
    await launchAntigravitySession({ ...request, worktree: false }, true, deps);
    expect(antigravity.recordWorktree).not.toHaveBeenCalled();
    expect(antigravity.launch.mock.calls[0]![0]).not.toHaveProperty('background');
    expect(antigravity.launch.mock.calls[0]![0]).not.toHaveProperty('allowAnyMode');
  });

  it('ブラウザー版へ渡す口では、選び直しを求めない', async () => {
    const launchAntigravity = vi.fn().mockResolvedValue({ ok: true, cwd: '/repo' });
    const launcher = { options: vi.fn(), pickFolder: vi.fn(), launch: vi.fn() };
    await toBrowserLauncher({ ...launcher, launchAntigravity }).launchAntigravity?.(request);
    expect(launchAntigravity).toHaveBeenCalledWith(request, { canChoose: false });
    expect(toBrowserLauncher(launcher).launchAntigravity).toBeUndefined();
  });

  it('案の口は、作成済みのworktreeを記録して背面で開き、選び直しを出さずモードも絞らない（Issue #2439）', async () => {
    const launchAntigravity = vi
      .fn()
      .mockResolvedValue({ ok: true, cwd: '/real/wt', threadId: 's' });
    const launcher = { options: vi.fn(), pickFolder: vi.fn(), launch: vi.fn() };
    await expect(
      launchAntigravityCandidate(
        { ...launcher, launchAntigravity },
        { cwd: '/wt', prompt: '依頼', mode: 'auto' },
      ),
    ).resolves.toEqual({ ok: true, threadId: 's', cwd: '/real/wt' });
    expect(launchAntigravity).toHaveBeenCalledWith(
      { provider: 'antigravity', cwd: '/wt', prompt: '依頼', worktree: false, mode: 'auto' },
      {
        canChoose: false,
        allowAnyMode: true,
        background: true,
        remember: false,
        recordGivenWorktree: true,
      },
    );
    launchAntigravity.mockResolvedValue({ ok: false, error: '信頼済みではない' });
    await expect(
      launchAntigravityCandidate(
        { ...launcher, launchAntigravity },
        { cwd: '/wt', prompt: '依頼' },
      ),
    ).resolves.toEqual({ ok: false, error: '信頼済みではない' });
    // Antigravityを使えない環境では、開かずに理由を返す
    await expect(
      launchAntigravityCandidate(launcher, { cwd: '/wt', prompt: '依頼' }),
    ).resolves.toEqual({ ok: false, error: 'Antigravityは使えません' });
  });

  it('モデルの一覧だけ取れないときは、CLIの既定で始められる', async () => {
    antigravity.launchModels.mockRejectedValue(new Error('timeout'));
    await expect(readAntigravityModels('/repo', deps)).resolves.toMatchObject({ models: [] });
    antigravity.findLaunchProblem.mockReturnValue('CLIが無い');
    await expect(readAntigravityModels('/repo', deps)).resolves.toEqual({ error: 'CLIが無い' });
  });
});
