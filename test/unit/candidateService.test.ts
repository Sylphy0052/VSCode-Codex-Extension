import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CandidateComparisons,
  START_GRACE_MS,
  candidateSessionOf,
  type CandidateDeps,
  type CandidateSession,
} from '../../src/candidates/service';
import { CANDIDATES_KEY, loadComparisons, type StoredComparison } from '../../src/candidates/store';
import { nodeGitCommandRunner } from '../../src/orchestrator/worktree';
import { runVerifyCommand } from '../../src/verification/commandRunner';
import { captureSourceIdentity } from '../../src/verification/sourceIdentity';
import type { CandidateStart } from '../../src/webview/missionControl/candidateProtocol';

const LINES = 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n';

let dir: string;
let main: string;
let sessions: CandidateSession[];
let stored: unknown;
let now: number;
let confirm: ReturnType<typeof vi.fn<CandidateDeps['confirm']>>;
let launch: ReturnType<typeof vi.fn<CandidateDeps['launch']>>;
let launchAntigravity: ReturnType<typeof vi.fn<CandidateDeps['launchAntigravity']>>;
let unsaved: string[];

const run = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' });
const write = (root: string, file: string, content: string): void =>
  fs.writeFileSync(path.join(root, file), content);
const read = (root: string, file: string): string => fs.readFileSync(path.join(root, file), 'utf8');

function create(overrides: Partial<CandidateDeps> = {}): CandidateComparisons {
  let worktrees = 0;
  return new CandidateComparisons({
    git: nodeGitCommandRunner,
    memento: {
      get: (key) => (key === CANDIDATES_KEY ? stored : undefined),
      update: async (_key, value) => {
        stored = value;
      },
    },
    sessions: () => sessions,
    createWorktree: async (cwd, base) => {
      worktrees += 1;
      const target = path.join(dir, `wt${worktrees}`);
      run(cwd, 'worktree', 'add', '-q', '-b', `c${worktrees}`, target, base);
      return { ok: true, cwd: target };
    },
    launch,
    launchAntigravity,
    confirm,
    unsaved: () => unsaved,
    capture: captureSourceIdentity,
    runCommand: runVerifyCommand,
    realpath: (target) => fs.promises.realpath(target),
    now: () => now,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    ...overrides,
  });
}

const input = (overrides: Partial<CandidateStart> = {}): CandidateStart => ({
  cwd: main,
  prompt: '直して',
  candidates: [
    { provider: 'claude', settings: {} },
    { provider: 'codex', settings: { model: 'm', effort: 'high' } },
  ],
  parallel: 2,
  ...overrides,
});

/** 会話の一覧を書き換えて、状態の変化を知らせる。 */
function setBusy(service: CandidateComparisons, cwd: string, busy: boolean): void {
  sessions = sessions.map((session) => (session.cwd === cwd ? { ...session, busy } : session));
  service.observe();
}

const states = (service: CandidateComparisons): string[] =>
  service.list()[0]!.candidates.map((candidate) => candidate.state);

const usage = (conversation: string, turnId: string, totalTokens: number) => ({
  cli: 'codex' as const,
  account: '',
  conversation,
  turnId,
  at: now,
  status: 'final' as const,
  models: [{ model: 'm', totalTokens }],
});

/** 2案を始めて、どちらも止まったところまで進める。 */
async function settled(
  overrides: Partial<CandidateStart> = {},
  deps: Partial<CandidateDeps> = {},
): Promise<{ service: CandidateComparisons; id: string; first: string; second: string }> {
  const service = create(deps);
  const id = (await service.start(input(overrides)))!;
  await vi.waitFor(() => expect(states(service)).toEqual(['running', 'running']));
  const [first, second] = service.list()[0]!.candidates.map((candidate) => candidate.cwd!);
  setBusy(service, first!, false);
  setBusy(service, second!, false);
  expect(states(service)).toEqual(['stopped', 'stopped']);
  return { service, id, first: first!, second: second! };
}

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'candidate-service-')));
  main = path.join(dir, 'main');
  fs.mkdirSync(main);
  run(main, 'init', '-q');
  run(main, 'config', 'user.name', 't');
  run(main, 'config', 'user.email', 't@example.invalid');
  run(main, 'config', 'commit.gpgsign', 'false');
  write(main, 'text.txt', LINES);
  run(main, 'add', '.');
  run(main, 'commit', '-qm', 'base');
  sessions = [];
  stored = undefined;
  now = 1_000_000;
  unsaved = [];
  confirm = vi.fn<CandidateDeps['confirm']>(async () => true);
  launch = vi.fn<CandidateDeps['launch']>(async (request) => {
    const threadId = `t${sessions.length + 1}`;
    sessions = [
      ...sessions,
      { provider: request.provider, threadId, cwd: request.cwd, busy: true, needsReply: false },
    ];
    return { ok: true, threadId };
  });
  launchAntigravity = vi.fn<CandidateDeps['launchAntigravity']>(async (request) => {
    const cwd = fs.realpathSync(request.cwd);
    sessions = [
      ...sessions,
      { provider: 'antigravity', threadId: 'agy1', cwd, busy: true, needsReply: undefined },
    ];
    return { ok: true, threadId: 'agy1', cwd };
  });
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('複数案の並行実行（Issue #2439）', () => {
  it('すべての案を同じ基点・同じ指示で、別の作業フォルダーに始める', async () => {
    const { service, first, second } = await settled();
    const base = run(main, 'rev-parse', 'HEAD').trim();
    expect(first).not.toBe(second);
    expect([
      run(first, 'rev-parse', 'HEAD').trim(),
      run(second, 'rev-parse', 'HEAD').trim(),
    ]).toEqual([base, base]);
    expect(launch.mock.calls.map(([request]) => [request.provider, request.prompt])).toEqual([
      ['claude', '直して'],
      ['codex', '直して'],
    ]);
    expect(service.list()[0]!.candidates[1]!.model).toBe('m / high');
  });

  it('開始の確認で取りやめたら、作業フォルダーも会話も作らない', async () => {
    confirm.mockResolvedValueOnce(false);
    const service = create();
    expect(await service.start(input())).toBeUndefined();
    expect(service.list()).toEqual([]);
    expect(launch).not.toHaveBeenCalled();
  });

  it('未コミットの変更があれば、案に含まれないことを確認に出す', async () => {
    write(main, 'text.txt', `mine\n${LINES}`);
    confirm.mockResolvedValueOnce(false);
    await create().start(input());
    expect(confirm.mock.calls[0]![0].detail).toContain('未コミットの変更');
  });

  it('同時実行数を超える案は、動いている案が止まってから始める', async () => {
    const service = create();
    await service.start(input({ parallel: 1 }));
    await vi.waitFor(() => expect(states(service)).toEqual(['running', 'waiting']));
    service.observe();
    expect(launch).toHaveBeenCalledTimes(1);
    setBusy(service, service.list()[0]!.candidates[0]!.cwd!, false);
    await vi.waitFor(() => expect(states(service)).toEqual(['stopped', 'running']));
  });

  it('開いた直後のまだ動いていない会話を、止まったとみなさない', async () => {
    launch.mockImplementation(async (request) => {
      sessions = [
        { provider: 'claude', threadId: 't1', cwd: request.cwd, busy: false, needsReply: false },
      ];
      return { ok: true, threadId: 't1' };
    });
    const service = create();
    await service.start(input({ parallel: 1 }));
    await vi.waitFor(() => expect(states(service)[0]).toBe('running'));
    service.observe();
    expect(states(service)).toEqual(['running', 'waiting']);
    now += START_GRACE_MS;
    service.observe();
    expect(states(service)[0]).toBe('stopped');
  });

  it('上限に届いたら、待っている案を始めない。同じターンの送り直しは二重に数えない', async () => {
    const service = create();
    await service.start(input({ parallel: 1, tokenLimit: 100 }));
    await vi.waitFor(() => expect(states(service)).toEqual(['running', 'waiting']));
    service.recordUsage(usage('t1', 'turn1', 60));
    service.recordUsage(usage('t1', 'turn1', 70));
    expect(service.list()[0]!.candidates[0]!.tokens).toBe(70);
    service.recordUsage(usage('ほかの会話', 'turn1', 1000));
    service.recordUsage(usage('t1', 'turn2', 30));
    setBusy(service, service.list()[0]!.candidates[0]!.cwd!, false);
    await vi.waitFor(() => expect(states(service)).toEqual(['stopped', 'skipped']));
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('費用は会話の累計を使い、ターンごとの費用と二重に数えない。会話を閉じても残す', async () => {
    const { service } = await settled();
    const turn = (conversation: string, costUsd: number) => ({
      ...usage(conversation, 'turn1', 10),
      models: [{ model: 'm', totalTokens: 10, costUsd }],
    });
    service.recordUsage(turn('t1', 0.2));
    service.recordUsage(turn('t2', 0.3));
    sessions = sessions.map((session) =>
      session.threadId === 't1' ? { ...session, costUsd: 0.5 } : session,
    );
    service.observe();
    sessions = [];
    service.observe();
    const costs = () => service.list()[0]!.candidates.map((candidate) => candidate.costUsd);
    expect(costs()).toEqual([0.5, 0.3]);
  });

  it('1つの案を始められなくても、ほかの案は続ける', async () => {
    launch.mockResolvedValueOnce({ ok: false, error: '開けません' });
    const service = create();
    await service.start(input({ parallel: 1 }));
    await vi.waitFor(() => expect(states(service)).toEqual(['failed', 'running']));
    expect(service.list()[0]!.candidates[0]).toMatchObject({ error: '開けません' });
  });

  it('会話が開いた後に開始が失敗しても、その会話の結果を比べられる', async () => {
    const open = launch.getMockImplementation()!;
    launch.mockImplementationOnce(async (request) => {
      await open(request);
      throw new Error('応答がありません');
    });
    const service = create();
    await service.start(input());
    await vi.waitFor(() => expect(states(service)).toEqual(['running', 'running']));
    const [one] = service.list()[0]!.candidates;
    expect(one).toMatchObject({ error: '応答がありません', threadId: 't1' });
    setBusy(service, one!.cwd!, false);
    expect(states(service)).toEqual(['stopped', 'running']);
  });

  it('開始の途中で再読み込みしたら、会話が開いていた案だけを引き継ぐ', async () => {
    const service = create();
    await service.start(input());
    await vi.waitFor(() => expect(states(service)).toEqual(['running', 'running']));
    service.dispose();
    const [comparison] = stored as StoredComparison[];
    stored = [
      {
        ...comparison!,
        candidates: comparison!.candidates.map((candidate, index) => ({
          ...candidate,
          phase: 'starting',
          threads: index === 0 ? candidate.threads : [],
        })),
      },
    ];
    expect(states(create())).toEqual(['running', 'failed']);
  });

  it('再読み込みの後は、続けるまで待っている案を始めない', async () => {
    const before = create();
    await before.start(input({ parallel: 1 }));
    await vi.waitFor(() => expect(states(before)).toEqual(['running', 'waiting']));
    before.dispose();
    sessions = [];
    const after = create({
      createWorktree: async () => ({ ok: false, error: '作れません' }),
    });
    after.observe();
    expect(states(after)).toEqual(['stopped', 'waiting']);
    expect(after.list()[0]!.paused).toBe(true);
    after.resume(after.list()[0]!.id);
    await vi.waitFor(() => expect(states(after)).toEqual(['stopped', 'failed']));
  });

  it('保存された形の合わない記録は読み飛ばす', () => {
    stored = [{ id: 1 }, 'x', null];
    expect(create().list()).toEqual([]);
  });
});

describe('受入の確認（Issue #2439）', () => {
  it('全案を同じコマンドで確かめ、合格と不合格を分ける', async () => {
    const { service, id, first } = await settled({ command: 'test -f ok.txt' });
    write(first, 'ok.txt', 'ok\n');
    await (
      await service.verify(id)
    ).done;
    const verdicts = service.list()[0]!.candidates.map((candidate) => candidate.verdict);
    expect(verdicts.map((verdict) => [verdict?.outcome, verdict?.stale])).toEqual([
      ['pass', false],
      ['fail', false],
    ]);
  });

  it('確かめた後に案が変わったら、結果を今の内容のものとして扱わない', async () => {
    const { service, id, first } = await settled({ command: 'true' });
    await (
      await service.verify(id)
    ).done;
    write(first, 'later.txt', 'x\n');
    await service.inspect(id);
    const [one, two] = service.list()[0]!.candidates;
    expect([one!.verdict?.stale, two!.verdict?.stale]).toEqual([true, false]);
  });

  it('1つの案を確かめられなくても、残りの案を確かめる', async () => {
    const runCommand = vi
      .fn<CandidateDeps['runCommand']>(runVerifyCommand)
      .mockRejectedValueOnce(new Error('起動できません'));
    const { service, id } = await settled({ command: 'true' }, { runCommand });
    await (
      await service.verify(id)
    ).done;
    const verdicts = service.list()[0]!.candidates.map((candidate) => candidate.verdict);
    expect(verdicts).toMatchObject([
      { outcome: 'unknown', reason: '確認できませんでした: 起動できません' },
      { outcome: 'pass' },
    ]);
  });

  it('差分を読めない案は未確認にして、コマンドを実行せず、残りの案を確かめる', async () => {
    const { service, id, first } = await settled({ command: 'touch ran.txt' });
    write(first, '.git', 'broken');
    await (
      await service.verify(id)
    ).done;
    const verdicts = service.list()[0]!.candidates.map((candidate) => candidate.verdict?.outcome);
    expect(verdicts).toEqual(['unknown', 'pass']);
    expect(fs.existsSync(path.join(first, 'ran.txt'))).toBe(false);
  });

  it('終了コードが無い結果は、不合格ではなく未確認にする', async () => {
    const { service, id } = await settled({ command: 'kill -9 $$' });
    await (
      await service.verify(id)
    ).done;
    expect(service.list()[0]!.candidates[0]!.verdict).toMatchObject({ outcome: 'unknown' });
  });

  it('途中で止めたら、合格にも不合格にもせず、残りの案を確かめない', async () => {
    const { service, id } = await settled({ command: 'sleep 30' });
    const { started, done } = await service.verify(id);
    expect(started).toBe(true);
    expect(service.list()[0]!.candidates[0]!.verifying).toBe(true);
    await expect(service.prepare(id, '1')).rejects.toThrow('受入を確認しています');
    await new Promise((resolve) => setTimeout(resolve, 200));
    service.stopVerify(id);
    await done;
    const [one, two] = service.list()[0]!.candidates;
    expect(one).toMatchObject({
      verifying: false,
      verdict: { outcome: 'unknown', reason: '中断' },
    });
    expect(two!.verdict).toBeUndefined();
  });

  it('確認で取りやめたら実行しない', async () => {
    const { service, id, first } = await settled({ command: 'touch ran.txt' });
    confirm.mockResolvedValueOnce(false);
    await (
      await service.verify(id)
    ).done;
    expect(fs.existsSync(path.join(first, 'ran.txt'))).toBe(false);
  });
});

describe('案の適用（Issue #2439）', () => {
  it('選んだ案だけを適用し、選ばなかった案の作業フォルダーを残す', async () => {
    const { service, id, first, second } = await settled();
    write(first, 'text.txt', LINES.replace('b', 'first'));
    write(second, 'text.txt', LINES.replace('b', 'second'));
    const prepared = await service.prepare(id, '2');
    expect(prepared.blocked).toBeUndefined();
    expect(prepared.diff).toContain('+second');
    expect(read(main, 'text.txt')).toBe(LINES);
    await service.apply(id, '2', prepared.token);
    expect(read(main, 'text.txt')).toBe(LINES.replace('b', 'second'));
    expect(read(first, 'text.txt')).toBe(LINES.replace('b', 'first'));
    const [one, two] = service.list()[0]!.candidates;
    expect([one!.appliedAt, two!.appliedAt]).toEqual([undefined, now]);
  });

  it('準備の後、確認を出している間に同じ行が編集されたら、何も書かずに止める', async () => {
    const { service, id, first } = await settled();
    write(first, 'text.txt', LINES.replace('b', 'first'));
    const { token } = await service.prepare(id, '1');
    const mine = LINES.replace('b', 'mine');
    confirm.mockImplementationOnce(async () => {
      write(main, 'text.txt', mine);
      return true;
    });
    await expect(service.apply(id, '1', token)).rejects.toThrow('適用先が変わりました');
    expect(read(main, 'text.txt')).toBe(mine);
    expect(read(first, 'text.txt')).toBe(LINES.replace('b', 'first'));
  });

  it('準備の後に、案の内容かHEADが変わっても止める', async () => {
    const { service, id, first } = await settled();
    write(first, 'text.txt', LINES.replace('b', 'first'));
    const one = await service.prepare(id, '1');
    write(first, 'extra.txt', 'x\n');
    await expect(service.apply(id, '1', one.token)).rejects.toThrow('案の内容が変わりました');
    const two = await service.prepare(id, '1');
    run(main, 'commit', '-q', '--allow-empty', '-m', 'next');
    await expect(service.apply(id, '1', two.token)).rejects.toThrow('適用先が変わりました');
    expect(read(main, 'text.txt')).toBe(LINES);
  });

  it('適用先が進んでいれば知らせ、同じ行が違えば適用できないようにする', async () => {
    const { service, id, first } = await settled();
    write(first, 'text.txt', LINES.replace('b', 'first'));
    write(main, 'text.txt', LINES.replace('b', 'mine'));
    run(main, 'commit', '-qam', 'mine');
    const prepared = await service.prepare(id, '1');
    expect(prepared.warnings.join()).toContain('HEAD');
    expect(prepared.blocked).toContain('text.txt');
    await expect(service.apply(id, '1', prepared.token)).rejects.toThrow('準備からやり直して');
  });

  it('保存していないファイルがある間と、会話が動いている間は適用しない', async () => {
    const { service, id, first } = await settled();
    write(first, 'text.txt', LINES.replace('b', 'first'));
    const { token } = await service.prepare(id, '1');
    unsaved = ['text.txt'];
    await expect(service.apply(id, '1', token)).rejects.toThrow('保存していないファイル');
    unsaved = [];
    setBusy(service, first, true);
    await expect(service.prepare(id, '1')).rejects.toThrow('止まってから');
    expect(read(main, 'text.txt')).toBe(LINES);
  });

  it('別の案の印や、使い終わった印では適用しない', async () => {
    const { service, id, first, second } = await settled();
    write(first, 'a.txt', 'a\n');
    write(second, 'b.txt', 'b\n');
    const { token } = await service.prepare(id, '1');
    await expect(service.apply(id, '2', token)).rejects.toThrow('準備からやり直して');
    await service.apply(id, '1', token);
    await expect(service.apply(id, '1', token)).rejects.toThrow('準備からやり直して');
    expect(fs.existsSync(path.join(main, 'b.txt'))).toBe(false);
  });

  it('一覧から外しても、作業フォルダーは残る', async () => {
    const { service, id, first, second } = await settled();
    expect(await service.forget(id)).toBe(true);
    expect(service.list()).toEqual([]);
    expect(stored as StoredComparison[]).toEqual([]);
    expect([fs.existsSync(first), fs.existsSync(second)]).toEqual([true, true]);
  });
});

describe('Antigravityの案（Issue #2439）', () => {
  const agyInput = (): CandidateStart =>
    input({
      candidates: [
        { provider: 'antigravity', settings: { model: 'gemini-x', mode: 'plan' } },
        { provider: 'codex', settings: {} },
      ],
    });

  it('Antigravityの案は専用の口で、案の作業フォルダー・課題・モデル・モードを渡して始める', async () => {
    const service = create();
    await service.start(agyInput());
    await vi.waitFor(() => expect(states(service)).toEqual(['running', 'running']));
    const view = service.list()[0]!.candidates;
    expect(launchAntigravity).toHaveBeenCalledTimes(1);
    expect(launchAntigravity).toHaveBeenCalledWith({
      model: 'gemini-x',
      mode: 'plan',
      cwd: view[0]!.cwd,
      prompt: '直して',
    });
    // 通常の口は、Codexの案だけに使う
    expect(launch.mock.calls.map(([request]) => request.provider)).toEqual(['codex']);
    expect(view[0]!.provider).toBe('antigravity');
    expect(view[0]!.model).toBe('gemini-x / plan');
    expect(view[0]!.threadId).toBe('agy1');
  });

  it('開いた会話の実パスを案の作業フォルダーにして、その会話を案のものとして追う', async () => {
    const link = path.join(dir, 'link');
    let made = 0;
    const service = create({
      createWorktree: async (cwd, base) => {
        made += 1;
        const target = path.join(dir, `wt-real${made}`);
        run(cwd, 'worktree', 'add', '-q', '-b', `real${made}`, target, base);
        // 1つ目（Antigravityの案）だけ、リンク経由の道筋で渡す
        if (made > 1) return { ok: true, cwd: target };
        fs.symlinkSync(target, link);
        return { ok: true, cwd: link };
      },
    });
    await service.start(agyInput());
    await vi.waitFor(() => expect(states(service)[0]).toBe('running'));
    expect(service.list()[0]!.candidates[0]!.cwd).toBe(path.join(dir, 'wt-real1'));
    setBusy(service, path.join(dir, 'wt-real1'), false);
    expect(states(service)[0]).toBe('stopped');
  });

  it('承認待ちと費用は取れないので、falseや0にせず分からないままにする', async () => {
    const service = create();
    await service.start(agyInput());
    await vi.waitFor(() => expect(states(service)).toEqual(['running', 'running']));
    const [agy, codex] = service.list()[0]!.candidates;
    expect(agy!.needsReply).toBeUndefined();
    expect(agy!.costUsd).toBeUndefined();
    expect(codex!.needsReply).toBe(false);
  });

  it('Antigravityを始められなければ、その案だけ失敗にして理由を残す', async () => {
    launchAntigravity.mockResolvedValueOnce({ ok: false, error: 'ログインが必要です' });
    const service = create();
    await service.start(agyInput());
    await vi.waitFor(() => expect(states(service)).toEqual(['failed', 'running']));
    expect(service.list()[0]!.candidates[0]!.error).toBe('ログインが必要です');
  });

  it('リンク経由の作業フォルダーで、会話を開いた後に起動が失敗しても、その会話を案のものとして追う', async () => {
    const link = path.join(dir, 'link');
    let made = 0;
    const service = create({
      createWorktree: async (cwd, base) => {
        made += 1;
        const target = path.join(dir, `wt-fail${made}`);
        run(cwd, 'worktree', 'add', '-q', '-b', `fail${made}`, target, base);
        if (made > 1) return { ok: true, cwd: target };
        fs.symlinkSync(target, link);
        return { ok: true, cwd: link };
      },
    });
    // 会話は実パスで開いたが、その後の設定の適用で失敗した
    launchAntigravity.mockImplementationOnce(async (request) => {
      const cwd = fs.realpathSync(request.cwd);
      sessions = [
        ...sessions,
        { provider: 'antigravity', threadId: 'agy1', cwd, busy: true, needsReply: undefined },
      ];
      return { ok: false, error: '設定を適用できません' };
    });
    await service.start(agyInput());
    await vi.waitFor(() => expect(states(service)).toEqual(['running', 'running']));
    const [agy] = service.list()[0]!.candidates;
    expect(agy!.cwd).toBe(path.join(dir, 'wt-fail1'));
    expect(agy!.threadId).toBe('agy1');
  });

  it('Antigravityの起動が例外で終わっても、その案だけ失敗にして理由を残す', async () => {
    launchAntigravity.mockRejectedValueOnce(new Error('CLIが落ちました'));
    const service = create();
    await service.start(agyInput());
    await vi.waitFor(() => expect(states(service)).toEqual(['failed', 'running']));
    expect(service.list()[0]!.candidates[0]!.error).toContain('CLIが落ちました');
  });

  it('Antigravityの案の作業フォルダーを実パスにできなければ、起動せずにその案だけ失敗にし、作業フォルダーは覚えておく', async () => {
    const service = create({
      // 元のフォルダーは読め、作ったばかりの案のworktreeだけ読めない
      realpath: async (target) => {
        if (path.basename(target).startsWith('wt')) throw new Error('実パスを読めません');
        return fs.promises.realpath(target);
      },
    });
    await service.start(agyInput());
    await vi.waitFor(() => expect(states(service)).toEqual(['failed', 'running']));
    const [agy] = service.list()[0]!.candidates;
    expect(agy!.error).toContain('実パスを読めません');
    expect(agy!.cwd).toBe(path.join(dir, 'wt1'));
    expect(launchAntigravity).not.toHaveBeenCalled();
  });

  it('会話の口から状態を読むとき、Antigravityの空の依頼は止まっているとし、承認待ちは分からないとする', () => {
    const base = { threadId: 't', cwd: '/w' };
    // Antigravityは動いている依頼が無いと空文字を返す。実行中のままにしない
    expect(candidateSessionOf({ ...base, provider: 'antigravity', request: '' })).toMatchObject({
      busy: false,
      needsReply: undefined,
    });
    expect(candidateSessionOf({ ...base, provider: 'antigravity', request: '3' })).toMatchObject({
      busy: true,
      needsReply: undefined,
    });
    expect(candidateSessionOf({ ...base, provider: 'codex', request: undefined })).toMatchObject({
      busy: false,
      needsReply: false,
    });
    expect(candidateSessionOf({ ...base, provider: 'claude', request: 'turn1' })).toMatchObject({
      busy: true,
      needsReply: false,
    });
  });

  it('保存した記録のproviderは、antigravityを読み込み、知らないCLIの比較は捨てる', () => {
    const record = (id: string, provider: string) => ({
      id,
      prompt: 'p',
      root: '/r',
      base: 'b',
      createdAt: 1,
      parallel: 1,
      paused: false,
      candidates: [
        {
          id: '1',
          spec: { provider, settings: {} },
          phase: 'failed',
          threads: [],
          sawRunning: false,
          turns: {},
        },
      ],
    });
    const loaded = loadComparisons({
      get: () => [record('ok', 'antigravity'), record('ng', 'gemini')],
      update: async () => undefined,
    });
    expect(loaded.map((item) => item.id)).toEqual(['ok']);
    expect(loaded[0]!.candidates[0]!.spec.provider).toBe('antigravity');
  });
});
