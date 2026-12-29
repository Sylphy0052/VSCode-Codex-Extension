import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initialChatState, type ChatItem } from '../../src/appserver/chatState';
import { passesHandoffGoalGuard } from '../../src/view/handoffGoalGuard';
import { lineageIdOf, prepareHandoffReplay } from '../../src/view/handoffLineage';
import { recordHandoffLinks } from '../../src/view/sessionLinks';
import { REFLEX_TIMEOUT, reflexAnswers, reflexStub } from '../helpers/reflexStub';

/** 系列のIDの決め方と、照合のログへの記載（Issue #2935）。 */

let dir: string;
let transcriptPath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'handoff-goal-lineage-'));
  transcriptPath = join(dir, 't.jsonl');
  const line = { type: 'user', message: { content: '一覧画面を作って' } };
  await writeFile(transcriptPath, `${JSON.stringify(line)}\n`);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const idOf = (sessionId: string) => lineageIdOf(dir, sessionId, () => undefined);

describe('lineageIdOf', () => {
  it('最初の会話の系列のIDは引き継ぐ前と後で変わらず、引き継ぎ先も同じ系列になる', async () => {
    const before = await idOf('first');
    const replay = await prepareHandoffReplay(
      dir,
      {
        provider: 'claude',
        sessionId: 'first',
        transcriptPath,
        trigger: { kind: 'compactBoundary' },
        createdAt: new Date(),
      },
      () => undefined,
    );
    expect(replay?.ref.lineageId).toBe(before);
    await recordHandoffLinks(dir, {
      provider: 'claude',
      parent: 'first',
      child: 'next',
      ...replay!.ref,
    });
    expect(await idOf('next')).toBe(before);
    expect(await idOf('other')).not.toBe(before);
  });

  it('親子の記録を読めなければ、別の系列とせずにundefinedを返す', async () => {
    await mkdir(join(dir, 'handoff', 'sessions'), { recursive: true });
    await writeFile(join(dir, 'handoff', 'sessions', 'broken.jsonl'), 'broken\n');
    const warns: string[] = [];
    expect(await lineageIdOf(dir, 'broken', (m) => warns.push(m))).toBeUndefined();
    expect(warns).toHaveLength(1);
  });
});

describe('passesHandoffGoalGuardのログ', () => {
  const item = (kind: ChatItem['kind'], text: string): ChatItem => ({
    id: `${kind}-${text}`,
    kind,
    text,
    detail: '',
    status: undefined,
    turnId: undefined,
    diffs: [],
  });
  const answer = (続き: number, 完了: number, 逸脱: number) =>
    reflexAnswers({ probs: { 続き, 完了, 逸脱 } });

  async function linesOf(outcome: Parameters<typeof reflexStub>[0]): Promise<string[]> {
    const lines: string[] = [];
    await passesHandoffGoalGuard({
      provider: 'claude',
      storageDir: dir,
      sessionId: 'next',
      trigger: { kind: 'compactBoundary' },
      nextPrompt: undefined,
      loopRequest: undefined,
      instructions: [],
      deps: reflexStub(outcome).deps,
      resolveTranscriptPath: async () => transcriptPath,
      getState: () => ({
        ...initialChatState,
        autoHandoff: true,
        turnCompletionSeq: 1,
        items: [
          item('userMessage', '一覧画面を作って'),
          item('agentMessage', '半分まで作りました'),
        ],
      }),
      isDisposed: () => false,
      continuesByItself: () => false,
      hasUserSent: () => false,
      trace: { info: (m) => void lines.push(m), warn: (m) => void lines.push(m) },
      note: () => undefined,
    });
    return lines;
  }

  it.each([
    ['通す', answer(0.9, 0.05, 0.05)],
    ['止める', answer(0.1, 0.8, 0.1)],
    ['確かめられない', REFLEX_TIMEOUT],
  ])('%sときも、各行に着手の記録と同じ系列のIDを載せ、本文は載せない', async (_name, outcome) => {
    await recordHandoffLinks(dir, {
      provider: 'claude',
      parent: 'first',
      child: 'next',
      lineageId: 'first',
    });
    const lineageId = await idOf('next');
    expect(lineageId).toBe('first');
    const lines = await linesOf(outcome);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).toContain(`系列 ${lineageId} / 会話 next`);
      expect(line).not.toContain('一覧画面');
      expect(line).not.toContain('半分まで');
    }
  });
});
