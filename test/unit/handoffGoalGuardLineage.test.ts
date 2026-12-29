import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initialChatState, type ChatItem } from '../../src/appserver/chatState';
import { passesHandoffGoalGuard } from '../../src/view/handoffGoalGuard';
import { lineageRootOf, recordHandoffLinks } from '../../src/view/sessionLinks';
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

const idOf = (sessionId: string) => lineageRootOf(dir, sessionId, () => undefined);

const link = (parent: string, child: string, lineageId?: string) =>
  recordHandoffLinks(dir, { provider: 'claude', parent, child, lineageId });

describe('lineageRootOf', () => {
  it('引き継ぎを何度重ねても、系列ファイルを作れなかった世代があっても、最初の会話のIDを返す', async () => {
    expect(await idOf('first')).toBe('first');
    await link('first', 'second', 'L1');
    await link('second', 'third');
    await link('third', 'fourth', 'L2');
    expect(await Promise.all(['first', 'second', 'third', 'fourth'].map(idOf))).toEqual([
      'first',
      'first',
      'first',
      'first',
    ]);
    expect(await idOf('other')).toBe('other');
  });

  it('途中の記録を読めないときと、親子が循環しているときは、IDを決めずに警告する', async () => {
    await link('broken', 'child');
    await writeFile(join(dir, 'handoff', 'sessions', 'broken.jsonl'), 'broken\n');
    await link('x', 'y');
    await link('y', 'x');
    for (const id of ['child', 'x']) {
      const warns: string[] = [];
      expect(await lineageRootOf(dir, id, (m) => warns.push(m))).toBeUndefined();
      expect(warns).toHaveLength(1);
    }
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
    await link('first', 'next');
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
