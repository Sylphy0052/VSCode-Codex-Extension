/**
 * セカンドオピニオンの依頼先に、もう一方のCLIと両方を選ぶ（Issue #2925）。
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { __mock } from '../mocks/vscode';
import { initialChatState, type ChatState } from '../../src/appserver/chatState';
import type { LoopPlan, LoopStopReason } from '../../src/loop/loopController';
import type { Logger } from '../../src/log';
import type {
  TaskSession,
  TaskSessionHost,
  TaskSessionInput,
} from '../../src/orchestrator/taskSession';
import { nodeGitCommandRunner, type GitCommandRunner } from '../../src/orchestrator/worktree';
import { AdvisorSessionStore } from '../../src/secondOpinion/advisorSession';
import { LedgerStore } from '../../src/secondOpinion/ledger';
import { SecondOpinionRegistry } from '../../src/secondOpinion/run';
import type { SecondOpinionDisplay } from '../../src/secondOpinion/display';
import {
  startSecondOpinion,
  stopSecondOpinion,
  type SecondOpinionPanelPort,
} from '../../src/view/secondOpinionCommand';

/** この回答を指定したセッションは、認証の失敗でターンが落ちる。 */
const UNAUTHORIZED = 'unauthorized';

/** `answer` が `undefined` なら返事をしないまま、停止を待つ。 */
class FakeSession implements TaskSession {
  readonly sessionId = 'peer-session';
  private finished: ((reason: LoopStopReason, state: ChatState) => void) | undefined;
  disposed = false;

  constructor(private readonly answer: string | undefined) {}

  send(): void {}
  setPromptTransform(): void {}
  onApprovalResolved(): void {}
  compact(): Promise<void> {
    return Promise.resolve();
  }
  note(): void {}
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
    if (this.answer === UNAUTHORIZED) {
      this.finished?.('failed', { ...initialChatState, turnFailed: true, turnAuthFailed: true });
    } else if (this.answer !== undefined) {
      this.finished?.('maxReached', { ...initialChatState, turnResultText: this.answer });
    }
  }
  async interrupt(): Promise<void> {}
  dispose(): void {
    this.disposed = true;
  }
}

class FakeHost implements TaskSessionHost {
  readonly inputs: TaskSessionInput[] = [];
  readonly sessions: FakeSession[] = [];

  constructor(
    private readonly answer: string | undefined,
    private readonly failure?: string,
  ) {}

  async openTaskSession(input: TaskSessionInput): Promise<TaskSession> {
    this.inputs.push(input);
    if (this.failure !== undefined) {
      throw new Error(this.failure);
    }
    const session = new FakeSession(this.answer);
    this.sessions.push(session);
    return session;
  }
}

const noopLog: Logger = { info: () => {}, warn: () => {}, error: () => {}, show: () => {} };

const unusedGit: GitCommandRunner = {
  run: async () => {
    throw new Error('追加資料なしではgitを使わない');
  },
};

class FakePort implements SecondOpinionPanelPort {
  readonly provider = 'claude';
  readonly claudeProfileId = 'work';
  readonly parentSessionId = 'parent-peer';
  cwd = '/repo';
  readonly notes = new Map<string, SecondOpinionDisplay>();
  readonly sent: string[] = [];
  readonly advisorItems: Array<string | undefined> = [];

  constructor(readonly peerHost: TaskSessionHost) {}

  lastAssistantResponse(): string {
    return '';
  }
  conversationTranscript(): string {
    return '';
  }
  note(id: string, display: SecondOpinionDisplay): void {
    this.notes.set(id, display);
  }
  setRunning(): void {}
  setAdvisorItem(itemId: string | undefined): void {
    this.advisorItems.push(itemId);
  }
  isParentIdle(): boolean {
    return true;
  }
  onParentStateChanged(): { dispose(): void } {
    return { dispose: () => {} };
  }
  async sendApprovedInstruction(text: string): Promise<'sent' | 'queued'> {
    this.sent.push(text);
    return 'sent';
  }
}

interface PickerItem {
  label: string;
  artifactKind?: string;
}

/** 依頼先は `label` を選び、資料は「追加資料なし」を選ぶ。出た項目は `shown` に控える。 */
function answerQuickPicks(label: string, shown: string[][] = []): void {
  __mock.showQuickPickAnswer = (items) => {
    const list = items as PickerItem[];
    shown.push(list.map((item) => item.label));
    return (
      list.find((item) => item.artifactKind === 'none') ??
      list.find((item) => item.label === label) ??
      list[0]
    );
  };
}

function start(port: FakePort, host: FakeHost, registry = new SecondOpinionRegistry()) {
  return startSecondOpinion(port, host, registry, noopLog, unusedGit, () => ['high']);
}

describe('セカンドオピニオンの依頼先（Issue #2925）', () => {
  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder('/repo');
    __mock.showInputBoxAnswer = 'この方針で進めてよいか';
    __mock.setConfig('agent', { 'secondOpinion.summary': { enabled: false } });
  });

  afterEach(() => {
    __mock.reset();
  });

  it('会話と同じCLI、もう一方、両方の順に並ぶ', async () => {
    const shown: string[][] = [];
    answerQuickPicks('Sonnet (high)', shown);
    const own = new FakeHost('同じ側');
    const peer = new FakeHost('反対側');

    await start(new FakePort(peer), own);

    expect(shown[0]).toEqual(['Sonnet (high)', 'Luna (high)', '両方に聞く']);
    expect(own.inputs).toHaveLength(1);
    expect(peer.inputs).toHaveLength(0);
  });

  it('両方を選ぶと項目が2つでき、回答は1通にまとめて送る', async () => {
    answerQuickPicks('両方に聞く');
    const own = new FakeHost('同じ側の意見');
    const peer = new FakeHost('反対側の意見');
    const port = new FakePort(peer);

    await start(port, own);

    expect(own.inputs).toHaveLength(1);
    expect(peer.inputs).toHaveLength(1);
    const texts = [...port.notes.values()].map((note) => note.text);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain('Sonnet (high)');
    expect(texts[0]).toContain('同じ側の意見');
    expect(texts[1]).toContain('Luna (high)');
    expect(texts[1]).toContain('反対側の意見');
    expect(port.sent).toHaveLength(1);
    expect(port.sent[0]).toContain('## Sonnet (high)');
    expect(port.sent[0]).toContain('## Luna (high)');
    expect(port.sent[0]).toContain('同じ側の意見');
    expect(port.sent[0]).toContain('反対側の意見');
  });

  it('片方が失敗したら、返った方だけを送る', async () => {
    answerQuickPicks('両方に聞く');
    const port = new FakePort(new FakeHost(undefined, '未ログインです'));

    await start(port, new FakeHost('同じ側の意見'));

    const texts = [...port.notes.values()];
    expect(texts.map((note) => note.status)).toContain('failed');
    expect(port.sent).toHaveLength(1);
    expect(port.sent[0]).toContain('同じ側の意見');
    expect(port.sent[0]).not.toContain('## ');
  });

  it('2件目の項目の停止でも両方が止まる', async () => {
    answerQuickPicks('両方に聞く');
    const own = new FakeHost(undefined);
    const peer = new FakeHost(undefined);
    const port = new FakePort(peer);
    const registry = new SecondOpinionRegistry();

    const running = start(port, own, registry);
    await expect.poll(() => own.inputs.length + peer.inputs.length).toBe(2);
    const peerItemId = [...port.notes.keys()].find((id) => id.endsWith(':peer'));
    stopSecondOpinion(port.parentSessionId, registry, peerItemId ?? '', noopLog);
    await running;

    expect(registry.isRunning(port.parentSessionId)).toBe(false);
    expect(port.notes.size).toBe(2);
    expect([...port.notes.values()].every((note) => note.status !== 'inProgress')).toBe(true);
    expect(port.sent).toHaveLength(0);
  });

  it('相談を続けるのは会話と同じCLIだけで、もう一方のセッションは閉じる', async () => {
    answerQuickPicks('両方に聞く');
    const own = new FakeHost('同じ側');
    const peer = new FakeHost('反対側');
    const port = new FakePort(peer);
    const store = new AdvisorSessionStore();

    await startSecondOpinion(
      port,
      own,
      new SecondOpinionRegistry(),
      noopLog,
      unusedGit,
      () => ['high'],
      store,
    );

    const ownItemId = [...port.notes.keys()].find((id) => !id.endsWith(':peer'));
    expect(port.advisorItems).toEqual([ownItemId]);
    expect(own.sessions[0]?.disposed).toBe(false);
    expect(peer.sessions[0]?.disposed).toBe(true);
    store.closeAll('replaced');
  });

  it('もう一方だけを選ぶと、そちらだけを開き、会話のアカウントは引き継がない', async () => {
    answerQuickPicks('Luna (high)');
    const own = new FakeHost('同じ側');
    const peer = new FakeHost('反対側の意見');
    const port = new FakePort(peer);

    await start(port, own);

    expect(own.inputs).toHaveLength(0);
    expect(peer.inputs).toHaveLength(1);
    expect(JSON.stringify(peer.inputs[0])).not.toContain('work');
    expect(port.sent[0]).toContain('反対側の意見');
  });

  it('会話と同じ側が失敗したら、もう一方の回答だけを送る', async () => {
    answerQuickPicks('両方に聞く');
    const port = new FakePort(new FakeHost('反対側の意見'));

    await start(port, new FakeHost(undefined, '起動できません'));

    expect(port.sent).toHaveLength(1);
    expect(port.sent[0]).toContain('反対側の意見');
  });

  it('未ログインで失敗した項目には理由が出る', async () => {
    answerQuickPicks('両方に聞く');
    const port = new FakePort(new FakeHost(UNAUTHORIZED));

    await start(port, new FakeHost('同じ側の意見'));

    const failed = [...port.notes.values()].find((note) => note.status === 'failed');
    expect(JSON.stringify(failed)).toContain('未ログイン');
  });

  it('台帳の再考はもう一方へ送らない', async () => {
    // 再考は作業ツリーの変更を資料にするので、変更のある実repoを使う
    const repo = mkdtempSync(path.join(tmpdir(), 'second-opinion-peer-'));
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args]);
    try {
      git('init', '-q');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'test');
      git('commit', '-q', '--allow-empty', '-m', 'init');
      writeFileSync(path.join(repo, 'a.txt'), '変更\n');
      const own = new FakeHost('台帳なし');
      const peer = new FakeHost('反対側');
      const port = new FakePort(peer);
      port.cwd = repo;

      await startSecondOpinion(
        port,
        own,
        new SecondOpinionRegistry(),
        noopLog,
        nodeGitCommandRunner,
        () => ['high'],
        undefined,
        { ledgers: new LedgerStore() },
      );

      expect(own.inputs).toHaveLength(1);
      expect(peer.inputs).toHaveLength(0);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
