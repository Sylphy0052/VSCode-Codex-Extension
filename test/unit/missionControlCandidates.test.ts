import { describe, expect, it, vi } from 'vitest';
import {
  parseCandidateRequest,
  runCandidateRequest,
  type CandidatePort,
} from '../../src/view/missionControlCandidates';

const start = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'start',
  cwd: '/w/app',
  prompt: '直して',
  candidates: [
    { provider: 'claude', settings: {} },
    { provider: 'codex', settings: { model: 'm', effort: 'high' } },
  ],
  parallel: 2,
  ...overrides,
});

const port = () => ({
  list: vi.fn(() => []),
  start: vi.fn<CandidatePort['start']>(async () => 'c1'),
  resume: vi.fn(),
  inspect: vi.fn(async () => undefined),
  verify: vi.fn<CandidatePort['verify']>(async () => ({
    started: true,
    // 終わらない実行を待たずに応答する
    done: new Promise<void>(() => undefined),
  })),
  stopVerify: vi.fn(),
  prepare: vi.fn<CandidatePort['prepare']>(),
  apply: vi.fn<CandidatePort['apply']>(async () => '適用しました'),
  forget: vi.fn(async () => false),
});

describe('複数案の要求の検証（Issue #2439）', () => {
  it('正しい開始の要求を通し、コマンドの前後の空白を除く', () => {
    expect(parseCandidateRequest(start({ command: ' npm test ', tokenLimit: 1000 }))).toMatchObject(
      {
        kind: 'start',
        cwd: '/w/app',
        prompt: '直して',
        candidates: [
          { provider: 'claude', settings: {} },
          { provider: 'codex', settings: { model: 'm', effort: 'high' } },
        ],
        parallel: 2,
        tokenLimit: 1000,
        command: 'npm test',
      },
    );
  });

  it('Antigravityの案は、モデルと実行モードだけを設定に持つ', () => {
    const parsed = parseCandidateRequest(
      start({
        candidates: [
          { provider: 'antigravity', settings: { model: 'gemini-x', mode: 'plan' } },
          { provider: 'antigravity', settings: {} },
        ],
      }),
    );
    expect(parsed).toMatchObject({
      kind: 'start',
      candidates: [
        { provider: 'antigravity', settings: { model: 'gemini-x', mode: 'plan' } },
        { provider: 'antigravity', settings: {} },
      ],
    });
  });

  it.each([
    ['案が1つ', { candidates: [{ provider: 'claude', settings: {} }], parallel: 1 }],
    [
      '案が5つ',
      { candidates: Array.from({ length: 5 }, () => ({ provider: 'claude', settings: {} })) },
    ],
    [
      '未知のCLI',
      {
        candidates: [
          { provider: 'gemini', settings: {} },
          { provider: 'codex', settings: {} },
        ],
      },
    ],
    [
      'Antigravityに指定できない項目（effort）',
      {
        candidates: [
          { provider: 'antigravity', settings: { effort: 'high' } },
          { provider: 'codex', settings: {} },
        ],
      },
    ],
    [
      'Antigravityにない実行モード',
      {
        candidates: [
          { provider: 'antigravity', settings: { mode: 'yolo' } },
          { provider: 'codex', settings: {} },
        ],
      },
    ],
    [
      'プリセット',
      {
        candidates: [
          { provider: 'claude', settings: { preset: 'p' } },
          { provider: 'codex', settings: {} },
        ],
      },
    ],
    ['相対パス', { cwd: 'app' }],
    ['空の課題', { prompt: ' \n' }],
    ['同時実行数が0', { parallel: 0 }],
    ['同時実行数が案の数より多い', { parallel: 3 }],
    ['同時実行数が小数', { parallel: 1.5 }],
    ['上限が0', { tokenLimit: 0 }],
    ['上限が文字', { tokenLimit: '100' }],
    ['改行を含むコマンド', { command: 'npm test\nrm -r x' }],
    ['向きを変える文字を含むコマンド', { command: 'npm \u202e test' }],
    ['空のコマンド', { command: ' ' }],
  ])('%sの開始は断る', (_name, overrides) => {
    expect(parseCandidateRequest(start(overrides))).toEqual(expect.any(String));
  });

  it.each([
    [undefined],
    [{ kind: 'unknown', id: 'a' }],
    [{ kind: 'verify' }],
    [{ kind: 'prepare', id: 'a' }],
    [{ kind: 'apply', id: 'a', candidateId: '1' }],
  ])('読み取れない要求は断る: %j', (raw) => {
    expect(parseCandidateRequest(raw)).toEqual(expect.any(String));
  });

  it('信頼していないワークスペースでは、一覧だけを返す', async () => {
    const service = port();
    expect(await runCandidateRequest(service, { kind: 'list' }, false)).toEqual({
      comparisons: [],
    });
    for (const request of [
      start(),
      { kind: 'verify', id: 'a' },
      { kind: 'apply', id: 'a', candidateId: '1', token: 't' },
    ]) {
      await expect(runCandidateRequest(service, request, false)).rejects.toThrow('信頼済み');
    }
    expect(service.start).not.toHaveBeenCalled();
    expect(service.verify).not.toHaveBeenCalled();
    expect(service.apply).not.toHaveBeenCalled();
  });

  it('受入は終わりを待たずに応答し、取りやめは作った比較を返さない', async () => {
    const service = port();
    expect(await runCandidateRequest(service, { kind: 'verify', id: 'a' }, true)).toMatchObject({
      message: '受入の確認を始めました。',
    });
    expect(await runCandidateRequest(service, start(), true)).toMatchObject({ startedId: 'c1' });
    service.start.mockResolvedValueOnce(undefined);
    expect(await runCandidateRequest(service, start(), true)).toEqual({
      comparisons: [],
      message: '取りやめました。',
    });
  });

  it('適用は、画面から届いた案と印だけを渡す', async () => {
    const service = port();
    await runCandidateRequest(
      service,
      { kind: 'apply', id: 'a', candidateId: '2', token: 't', cwd: '/etc', diff: 'x' },
      true,
    );
    expect(service.apply).toHaveBeenCalledWith('a', '2', 't');
  });
});
