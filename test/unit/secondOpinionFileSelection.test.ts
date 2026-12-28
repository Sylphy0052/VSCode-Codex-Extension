/**
 * セカンドオピニオンで送る差分のファイルを選ぶ（Issue #2341）。実gitのリポジトリで確かめる。
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
import { nodeGitCommandRunner } from '../../src/orchestrator/worktree';
import { AdvisorSessionStore } from '../../src/secondOpinion/advisorSession';
import { buildSecondOpinionPrompt } from '../../src/secondOpinion/prompt';
import { SecondOpinionRegistry } from '../../src/secondOpinion/run';
import { captureWorkspaceSnapshot, listSnapshotTargets } from '../../src/secondOpinion/snapshot';
import type { SecondOpinionDisplay } from '../../src/secondOpinion/display';
import {
  startSecondOpinion,
  updateSecondOpinionMaterial,
  type SecondOpinionPanelPort,
} from '../../src/view/secondOpinionCommand';

let repo: string;

const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

const write = (name: string, text: string): void => {
  mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
  writeFileSync(path.join(repo, name), text);
};

beforeEach(() => {
  repo = mkdtempSync(path.join(tmpdir(), 'so-select-'));
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  write('keep.txt', 'keep-before\n');
  write('sub/drop [1].txt', 'drop-before\n');
  write('sub/old.txt', 'renamed-body-1\nrenamed-body-2\nrenamed-body-3\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  write('keep.txt', 'KEEP-AFTER\n');
  write('sub/drop [1].txt', 'DROP-AFTER\n');
  git('mv', 'sub/old.txt', 'sub/new.txt');
  write('sub/untracked-drop.txt', 'UNTRACKED-DROP\n');
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

const exclude = {
  tracked: ['sub/drop [1].txt', 'sub/new.txt', 'sub/old.txt'],
  untracked: ['untracked-drop.txt'],
};

async function capture(cwd: string, options: Parameters<typeof captureWorkspaceSnapshot>[2]) {
  const result = await captureWorkspaceSnapshot(cwd, nodeGitCommandRunner, options);
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result;
}

describe('送るファイルを選んだスナップショット', () => {
  it('一覧はリネームを削除と追加に分け、追跡と未追跡を分ける', async () => {
    const targets = await listSnapshotTargets(repo, nodeGitCommandRunner);

    expect(targets).toMatchObject({
      ok: true,
      tracked: ['keep.txt', 'sub/drop [1].txt', 'sub/new.txt', 'sub/old.txt'],
      untracked: ['sub/untracked-drop.txt'],
    });
  });

  it('サブディレクトリから開き diff.relative を使っていても、外した中身はどの材料にも無い', async () => {
    git('config', 'diff.relative', 'true');

    const { snapshot, material } = await capture(path.join(repo, 'sub'), { exclude });

    const all = JSON.stringify([snapshot.diff, material, snapshot.untrackedFiles]);
    expect(all).toContain('KEEP-AFTER');
    for (const hidden of ['DROP-AFTER', 'drop-before', 'renamed-body', 'UNTRACKED-DROP']) {
      expect(all).not.toContain(hidden);
    }
    expect(material.changedPaths).toEqual(['keep.txt']);
    expect(snapshot.excludedPaths).toEqual([...exclude.tracked, ...exclude.untracked]);
  });

  it('追跡ファイルを全部外しても、全差分には戻らない', async () => {
    const { snapshot, material } = await capture(repo, {
      exclude: { tracked: ['keep.txt', ...exclude.tracked], untracked: [] },
    });

    expect(snapshot.diff).toBe('');
    expect(material.applyDiff).toBe('');
    expect(snapshot.untrackedFiles.map((f) => f.path)).toEqual(['sub/untracked-drop.txt']);
  });

  it('外したファイルの名前だけをプロンプトへ明記する', async () => {
    const { snapshot } = await capture(repo, {
      exclude: { tracked: ['sub/drop [1].txt'], untracked: [] },
    });

    const prompt = buildSecondOpinionPrompt({
      userRequest: '確認して',
      artifact: { kind: 'workspaceChanges', snapshot },
    });

    expect(prompt).toContain('利用者が対象から外したファイル');
    expect(prompt).toContain('sub/drop [1].txt');
    expect(prompt).not.toContain('DROP-AFTER');
  });
});

/** 送られた依頼と、その時点の材料ディレクトリの中身を控える。 */
class FakeSession implements TaskSession {
  readonly sessionId = 'advisor';
  private finished: ((reason: LoopStopReason, state: ChatState) => void) | undefined;

  constructor(
    private readonly host: FakeHost,
    private readonly dir: string,
  ) {}

  private answer(sent: unknown): void {
    this.host.sent.push(JSON.stringify(sent));
    this.host.materials.push(readTree(this.dir));
    this.host.hasAfterTree = existsSync(path.join(this.dir, 'after'));
    this.finished?.('maxReached', { ...initialChatState, turnResultText: '意見' });
  }
  send(text: string): void {
    this.answer(text);
  }
  runLoop(plan: LoopPlan): void {
    this.answer(plan);
  }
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
  async interrupt(): Promise<void> {}
  dispose(): void {}
}

function readTree(dir: string): string {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), 'utf8'))
    .join('\n');
}

class FakeHost implements TaskSessionHost {
  readonly sent: string[] = [];
  readonly materials: string[] = [];
  hasAfterTree = false;
  opened = 0;

  async openTaskSession(input: TaskSessionInput): Promise<TaskSession> {
    this.opened += 1;
    return new FakeSession(this, input.cwd);
  }
}

const noopLog: Logger = { info: () => {}, warn: () => {}, error: () => {}, show: () => {} };

class FakePort implements SecondOpinionPanelPort {
  readonly provider = 'claude';
  readonly parentSessionId = 'parent-select';
  readonly notes = new Map<string, SecondOpinionDisplay>();

  constructor(readonly cwd: string) {}

  lastAssistantResponse(): string {
    return '';
  }
  /** 短い会話は要約せず、記録がそのまま背景になる。AIが編集した差分の本文を含む想定。 */
  conversationTranscript(): string {
    return 'TRANSCRIPT: DROP-AFTER を書き込んだ';
  }
  note(id: string, display: SecondOpinionDisplay): void {
    this.notes.set(id, display);
  }
  setRunning(): void {}
  setAdvisorItem(): void {}
  isParentIdle(): boolean {
    return true;
  }
  onParentStateChanged(): { dispose(): void } {
    return { dispose: () => {} };
  }
  async sendApprovedInstruction(): Promise<'sent' | 'queued'> {
    return 'sent';
  }
}

interface PickerItem {
  label: string;
  path?: string;
  chooseFiles?: boolean;
}

/** 「送るファイルを選ぶ」を選び、`choose`が返したファイルにチェックを残す。 */
function answerPicks(choose: (items: PickerItem[]) => PickerItem[] | undefined): void {
  __mock.showQuickPickAnswer = (items) => {
    const list = items as PickerItem[];
    if (list.some((item) => item.path !== undefined)) {
      return choose(list);
    }
    return list.find((item) => item.chooseFiles === true) ?? list[0];
  };
}

const onlyKeep = (items: PickerItem[]) => items.filter((item) => item.path === 'keep.txt');

describe('セカンドオピニオンの開始と材料の更新', () => {
  let store: AdvisorSessionStore;
  let host: FakeHost;

  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder(repo);
    __mock.showInputBoxAnswer = 'この変更を確認して';
    __mock.setConfig('agent', { 'secondOpinion.afterTree': true });
    store = new AdvisorSessionStore();
    host = new FakeHost();
  });

  afterEach(() => {
    store.closeAll('replaced');
    __mock.reset();
  });

  const start = (registry = new SecondOpinionRegistry(), port = new FakePort(repo)) =>
    startSecondOpinion(port, host, registry, noopLog, nodeGitCommandRunner, () => ['high'], store);

  it('外したファイルは、依頼文にも材料にも載らず、写しと会話の背景も渡さない', async () => {
    answerPicks(onlyKeep);
    const port = new FakePort(repo);

    await start(undefined, port);

    const delivered = [...host.sent, ...host.materials].join('\n');
    expect(delivered).toContain('KEEP-AFTER');
    for (const hidden of ['DROP-AFTER', 'renamed-body', 'UNTRACKED-DROP', 'TRANSCRIPT']) {
      expect(delivered).not.toContain(hidden);
    }
    expect(host.hasAfterTree).toBe(false);
    expect(host.opened).toBe(1);
    // 会話に残る項目にも、外したファイルの名前が出る
    const shown = [...port.notes.values()].map((note) => note.text).join('\n');
    expect(shown).toContain('対象から外したファイル');
    expect(shown).toContain('`sub/drop [1].txt`');
    expect(shown).not.toContain('keep.txt');
  });

  it('全部を残したときは、写しと会話の背景をこれまでどおり渡す', async () => {
    answerPicks((items) => items);
    const port = new FakePort(repo);

    await start(undefined, port);

    expect(host.sent.join('\n')).toContain('TRANSCRIPT');
    expect(host.hasAfterTree).toBe(true);
    const shown = [...port.notes.values()].map((note) => note.text).join('\n');
    expect(shown).not.toContain('対象から外したファイル');
  });

  it('材料を更新しても、外したファイルは載らない', async () => {
    answerPicks(onlyKeep);
    const registry = new SecondOpinionRegistry();
    await start(registry);
    write('keep.txt', 'KEEP-UPDATED\n');
    write('sub/drop [1].txt', 'DROP-UPDATED\n');

    await updateSecondOpinionMaterial(new FakePort(repo), registry, store, noopLog);

    const delivered = [...host.sent, ...host.materials].join('\n');
    expect(delivered).toContain('KEEP-UPDATED');
    expect(delivered).not.toContain('DROP-UPDATED');
    expect(delivered).not.toContain('UNTRACKED-DROP');
  });

  it.each([
    ['取りやめた', () => undefined],
    ['全部外した', () => []],
  ])('ファイルの選択を%sら相談を始めない', async (_name, choose) => {
    answerPicks(choose);

    await start();

    expect(host.opened).toBe(0);
  });
});
