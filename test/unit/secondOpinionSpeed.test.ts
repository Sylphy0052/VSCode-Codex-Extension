/**
 * セカンドオピニオンの実行時間に効く選択（Issue #944）。
 *
 * ここで固定するのは2つ。
 * - その場で選んだeffortが、実際に開くセッションへ渡ること（設定の候補は書き換えない）
 * - 会話が短いときは要約セッションを開かず、記録そのものを背景として渡すこと
 *   （要約は本体の前に直列で走るため、開いた回数がそのまま待ち時間になる）
 */

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __mock, window } from '../mocks/vscode';
import { initialChatState, type ChatState } from '../../src/appserver/chatState';
import type { LoopPlan, LoopStopReason } from '../../src/loop/loopController';
import type { Logger } from '../../src/log';
import type {
  TaskSession,
  TaskSessionHost,
  TaskSessionInput,
} from '../../src/orchestrator/taskSession';
import { nodeGitCommandRunner, type GitCommandRunner } from '../../src/orchestrator/worktree';
import { SecondOpinionRegistry } from '../../src/secondOpinion/run';
import {
  startSecondOpinion,
  type SecondOpinionPanelPort,
} from '../../src/view/secondOpinionCommand';
import type { SecondOpinionDisplay } from '../../src/secondOpinion/display';
import { buildVerificationRecord } from '../../src/verification/record';
import { captureSourceIdentity } from '../../src/verification/sourceIdentity';

class FakeSession implements TaskSession {
  readonly sessionId = 'speed-session';
  disposeCalls = 0;
  private finished: ((reason: LoopStopReason, state: ChatState) => void) | undefined;

  send(): void {}
  setPromptTransform(): void {}
  onApprovalResolved(): void {}
  /** `TaskSession.compact`（Issue #1273）。呼ばれた回数だけ数える。 */
  compactCalls = 0;
  compact(): Promise<void> {
    this.compactCalls += 1;
    return Promise.resolve();
  }
  /** `TaskSession.note`（Issue #1273）。会話へ残した文言を控える。 */
  notes: string[] = [];
  note(_id: string, text: string): void {
    this.notes.push(text);
  }
  pauseLoop(): void {}
  resumeLoop(): void {}
  async checkMessagingToolVisible(): Promise<boolean> {
    return true;
  }
  stopLoop(): boolean {
    return true;
  }
  open(): void {}
  decideApproval(): void {}
  reveal(): void {}
  setApprovalHandler(): void {}
  onStateChanged(): void {}
  onFinished(handler: (reason: LoopStopReason, state: ChatState) => void): void {
    this.finished = handler;
  }
  runLoop(_plan: LoopPlan): void {
    this.finished?.('maxReached', { ...initialChatState, turnResultText: '意見です' });
  }
  async interrupt(): Promise<void> {}
  dispose(): void {
    this.disposeCalls += 1;
  }
}

class RecordingHost implements TaskSessionHost {
  readonly inputs: TaskSessionInput[] = [];
  readonly prompts: string[] = [];

  async openTaskSession(input: TaskSessionInput): Promise<TaskSession> {
    this.inputs.push(input);
    const session = new FakeSession();
    const original = session.runLoop.bind(session);
    session.runLoop = (plan: LoopPlan): void => {
      this.prompts.push(plan.initialPrompt);
      original(plan);
    };
    return session;
  }
}

const noopLog: Logger = { info: () => {}, warn: () => {}, error: () => {}, show: () => {} };

const unusedGit: GitCommandRunner = {
  run: async () => {
    throw new Error('追加資料なしではgitを使わない');
  },
};

function port(transcript: string): SecondOpinionPanelPort {
  const notes: SecondOpinionDisplay[] = [];
  return {
    provider: 'codex',
    parentSessionId: 'parent-a',
    cwd: '/repo',
    lastAssistantResponse: () => '',
    conversationTranscript: () => transcript,
    note: (_id, display) => {
      notes.push(display);
    },
    setRunning: () => undefined,
    // 親は暇（Issue #949 の待機には入らない）
    isParentIdle: () => true,
    onParentStateChanged: () => ({ dispose: () => undefined }),
  };
}

/** 依頼先は1件で選ばせない。effortは指定した値、資料は「追加資料なし」を選ぶ。 */
function answerQuickPicks(effort: string): void {
  __mock.showQuickPickAnswer = (items) => {
    const list = items as Array<{ artifactKind?: string; effort?: string }>;
    const artifact = list.find((item) => item.artifactKind === 'none');
    if (artifact !== undefined) {
      return artifact;
    }
    return list.find((item) => item.effort === effort);
  };
}

describe('セカンドオピニオンの実行時の選択（Issue #944）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/repo');
    __mock.showInputBoxAnswer = '設計判断について意見がほしい';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    __mock.reset();
  });

  it('その場で選んだeffortでセッションを開く', async () => {
    answerQuickPicks('low');
    const host = new RecordingHost();
    await startSecondOpinion(
      port(''),
      host,
      new SecondOpinionRegistry(),
      noopLog,
      unusedGit,
      () => ['low', 'medium', 'high'],
    );
    expect(host.inputs).toHaveLength(1);
    expect(host.inputs[0]?.config.effort).toBe('low');
    // 権限とMCPの扱いは選択に関係なく固定
    expect(host.inputs[0]?.config.approvalMode).toBe('never');
    expect(host.inputs[0]?.disableMcpServers).toBe(true);
  });

  it('effortを選ばずに閉じたら何も起動しない', async () => {
    const shown: unknown[][] = [];
    __mock.showQuickPickAnswer = (items) => {
      shown.push([...items]);
      return undefined;
    };
    const host = new RecordingHost();
    const registry = new SecondOpinionRegistry();
    await startSecondOpinion(port(''), host, registry, noopLog, unusedGit, () => ['low', 'high']);
    // 最初に出るのがeffortの選択（依頼先は候補1件なので出ない）
    expect(shown).toHaveLength(1);
    expect(host.inputs).toHaveLength(0);
    expect(registry.isRunning('parent-a')).toBe(false);
  });

  it('選べるeffortが1つしか無ければ選ばせない', async () => {
    const shown: unknown[][] = [];
    __mock.showQuickPickAnswer = (items) => {
      shown.push([...items]);
      const list = items as Array<{ artifactKind?: string }>;
      return list.find((item) => item.artifactKind === 'none');
    };
    const host = new RecordingHost();
    await startSecondOpinion(
      port(''),
      host,
      new SecondOpinionRegistry(),
      noopLog,
      unusedGit,
      () => ['high'],
    );
    // 出たのは資料の選択だけ
    expect(shown).toHaveLength(1);
    expect(host.inputs[0]?.config.effort).toBe('high');
  });

  it('会話が短いときは要約セッションを開かず、記録そのものを背景に渡す', async () => {
    answerQuickPicks('high');
    const host = new RecordingHost();
    await startSecondOpinion(
      port('利用者: 直近の設計はこれで良いか\nCodex: 判断材料はこれ'),
      host,
      new SecondOpinionRegistry(),
      noopLog,
      unusedGit,
      () => ['high'],
    );
    // 開いたのは本体の1本だけ（要約セッションを開いていない）
    expect(host.inputs).toHaveLength(1);
    expect(host.prompts[0]).toContain('会話の記録そのもの');
    expect(host.prompts[0]).toContain('直近の設計はこれで良いか');
  });

  it('会話が長いときは要約セッションを開き、その要約を背景に渡す', async () => {
    answerQuickPicks('high');
    const host = new RecordingHost();
    await startSecondOpinion(
      port('あ'.repeat(5_000)),
      host,
      new SecondOpinionRegistry(),
      noopLog,
      unusedGit,
      () => ['high'],
    );
    // 要約セッション → 本体の2本
    expect(host.inputs).toHaveLength(2);
    expect(host.prompts[1]).toContain('別のセッションが記録から作った要約');
    // 要約セッションもMCPを載せない
    expect(host.inputs[0]?.disableMcpServers).toBe(true);
  });

  const evidenceVariants = [
    'current',
    'stale',
    'otherHead',
    'otherWorktree',
    'reported',
    'noEvidence',
    'noCriteria',
    'incomplete',
    'submodule',
    'subdirectory',
    'ordinary',
  ] as const;
  it.each(evidenceVariants)(
    '選んだ資料と検証対象が揃う場合だけ要約を省く（%s）',
    async (variant) => {
      const root = await mkdtemp(join(tmpdir(), 'second-opinion-evidence-'));
      try {
        const cwd = join(root, 'repo');
        const git = (...args: string[]): void => {
          execFileSync('git', args, { cwd });
        };
        const commit = (directory: string, message: string): void => {
          execFileSync(
            'git',
            [
              '-c',
              'user.name=Test',
              '-c',
              'user.email=test@example.invalid',
              'commit',
              '-qm',
              message,
              '--allow-empty',
            ],
            { cwd: directory },
          );
        };
        execFileSync('git', ['init', '-q', cwd]);
        const file = join(cwd, 'average.js');
        await writeFile(file, 'export const average = () => 0;\n');
        git('add', 'average.js');
        const moduleDir = join(cwd, 'module');
        if (variant === 'submodule') {
          execFileSync('git', ['init', '-q', moduleDir]);
          commit(moduleDir, 'base module');
          git('add', '--no-warn-embedded-repo', 'module');
        }
        commit(cwd, 'base');
        let evidenceCwd = cwd;
        if (variant === 'otherWorktree') {
          evidenceCwd = join(root, 'other');
          git('worktree', 'add', '-qd', evidenceCwd);
          await writeFile(join(evidenceCwd, 'average.js'), 'export const average = () => 1;\n');
        }
        await writeFile(file, 'export const average = () => 1;\n');
        if (variant === 'submodule') commit(moduleDir, 'tested module');
        const reviewCwd = variant === 'subdirectory' ? join(cwd, 'nested') : cwd;
        if (variant === 'subdirectory') {
          await mkdir(reviewCwd);
          await writeFile(join(cwd, 'extra.js'), 'changes omitted by ls-files in nested/\n');
        }
        const source = await captureSourceIdentity(evidenceCwd);
        expect(source).toBeDefined();
        if (variant === 'otherWorktree') {
          const current = await captureSourceIdentity(cwd);
          expect(current).toEqual({ ...source, worktreeId: current?.worktreeId });
          expect(current?.worktreeId).not.toBe(source?.worktreeId);
        }

        const selfReported = variant === 'reported';
        const record = buildVerificationRecord({
          before: source,
          after: source,
          cwd: evidenceCwd,
          command: 'node check.mjs',
          acquisition: selfReported ? 'agent-reported' : 'observed',
          actor: selfReported ? 'worker:codex' : 'extension',
          exitCode: 1,
          startedAt: undefined,
          endedAt: undefined,
          output: 'at average.js:1:1',
          link: { criterionIds: ['average'] },
        });
        if (variant === 'stale') {
          await writeFile(file, 'export const average = () => 2;\n');
        }
        if (variant === 'otherHead') commit(cwd, 'new head');
        if (variant === 'submodule') {
          commit(moduleDir, 'changed module');
          expect(await captureSourceIdentity(cwd)).toEqual(source);
        }

        __mock.setConfig('agent', { 'secondOpinion.autoSend': false });
        __mock.showQuickPickAnswer = (items) =>
          (items as Array<{ artifactKind?: string; directReview?: boolean }>).find(
            (item) =>
              item.artifactKind === 'workspaceChanges' &&
              item.directReview === (variant !== 'ordinary'),
          );
        vi.spyOn(window, 'showInputBox')
          .mockResolvedValueOnce('空配列を確認してください')
          .mockResolvedValueOnce(variant === 'noCriteria' ? '' : '空配列の平均は0');
        const host = new RecordingHost();
        const transcript = vi.fn(() => '他の相談の会話\n'.repeat(600));
        const list = vi.fn(async () => (variant === 'noEvidence' ? [] : [record]));
        const gitRunner: GitCommandRunner = {
          run: (args, workingDirectory, options) =>
            variant === 'incomplete' && args[0] === 'ls-files' && args.includes('--others')
              ? Promise.resolve({ code: 1, stdout: '', stderr: 'cannot list files' })
              : nodeGitCommandRunner.run(args, workingDirectory, options),
        };

        await startSecondOpinion(
          {
            ...port(''),
            cwd: reviewCwd,
            conversationTranscript: transcript,
            reviewEvidenceStore: { list },
          },
          host,
          new SecondOpinionRegistry(),
          noopLog,
          gitRunner,
          () => ['high'],
        );

        const advisorPrompt = host.prompts.at(-1);
        expect(advisorPrompt).toContain('空配列を確認してください');
        if (variant === 'current') {
          expect(host.inputs).toHaveLength(1);
          expect(transcript).not.toHaveBeenCalled();
          expect(advisorPrompt).toContain('空配列の平均は0');
          expect(advisorPrompt).toContain(source?.head);
          expect(advisorPrompt).toContain('"failureLocations":["average.js:1:1"]');
          expect(advisorPrompt).toContain('"criterionIds":["average"]');
          expect(advisorPrompt).toContain('"exitCode":1');
        } else {
          expect(host.inputs).toHaveLength(2);
          expect(transcript).toHaveBeenCalledOnce();
          expect(advisorPrompt).not.toContain('差分と同じソースで実行した検証記録');
          if (variant === 'ordinary') expect(list).not.toHaveBeenCalled();
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
