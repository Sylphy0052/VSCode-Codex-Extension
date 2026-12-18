import { describe, expect, it, vi } from 'vitest';

import { initialChatState, type ChatItem } from '../../src/appserver/chatState';
import type { HeadlessCliDeps } from '../../src/loop/headlessCli';
import {
  buildMilestonePrompt,
  chooseHandoffPrompt,
  containsHandoffPrompt,
  decideAutoHandoff,
  detectHandoffMilestone,
  HANDOFF_PROMPT_DETECTED_REASON,
  waitForDestinationResponse,
} from '../../src/view/handoff';
import { withHandoffAcceptance } from '../../src/view/handoffAcceptance';
import {
  applyHandoffReflexThresholds,
  judgeHandoffBoundary,
} from '../../src/view/handoffBoundaryReflex';
import { classifyHandoff, type HandoffClassifierInput } from '../../src/view/handoffClassifier';
import { renderLineageReplay, type LineageRecord } from '../../src/view/handoffLineage';
import { reflexAnswers, reflexStub } from '../helpers/reflexStub';

const scope = '目的: PR作成。受入基準: #2320の固定比較。マージはしない。';
const progress = '進捗: 固定比較を実行済み。変更箇所: src/view/handoff.ts。未解決: 独立レビュー。';
const details = [
  progress,
  '比較入力は同一の指示、作業ディレクトリ、モデル設定で固定した。',
  '明示依頼、否定、残量の上下限、節目、受領確認の結果は期待値に一致した。',
  '集計の内訳は初回本文、参照ファイルの読み戻し、失敗した初回送信の再試行。',
  '旧タブの受領確認と承認条件は別に扱う。独立レビューの判定を待つ。',
].join('\n');
const fence = '`'.repeat(4);
const explicit = [
  fence,
  '# 継続',
  'schema: handoff/v1',
  'handoff_id: 20261207T120000-a1b2c3',
  scope,
  progress,
  fence,
].join('\n');
const negative = '引き継ぎは不要です。このセッションで続けます。';
const decision = {
  enabled: true,
  busy: false,
  alreadyStarted: false,
  remainingPercent: undefined,
  compacted: false,
  thresholdPercent: 20,
  boundaryGatePassed: true,
};
const handoffId = '20261207T120000-a1b2c3';

function item(kind: string, text: string, detail = '', status?: string): ChatItem {
  return {
    id: 'item-1',
    kind,
    text,
    detail,
    status,
    turnId: undefined,
    diffs: [],
    searchResults: [],
  };
}

describe('引き継ぎの固定再生（#2320）', () => {
  it('明示依頼・否定・残量の閾値・PR作成の節目を再生する', async () => {
    expect(containsHandoffPrompt(explicit)).toBe(true);
    expect(containsHandoffPrompt(negative)).toBe(false);
    expect(
      decideAutoHandoff({
        ...decision,
        handoffSuggested: true,
        handoffSuggestReason: HANDOFF_PROMPT_DETECTED_REASON,
      })?.kind,
    ).toBe('assistantSuggested');
    expect(decideAutoHandoff({ ...decision, remainingPercent: 20 })?.kind).toBe('threshold');
    expect(decideAutoHandoff({ ...decision, remainingPercent: 21 })).toBeUndefined();

    const command = item(
      'commandExecution',
      'https://github.com/example/repo/pull/12',
      'gh pr create',
      'exit 0',
    );
    const milestone = detectHandoffMilestone([command]);
    expect(
      decideAutoHandoff({ ...decision, ...(milestone === undefined ? {} : { milestone }) })?.kind,
    ).toBe('milestone');
    expect(
      buildMilestonePrompt({
        trigger: { kind: 'milestone', milestone: 'prCreated', command: command.detail },
        cwd: '/repo',
        createdReferences: [{ kind: 'pr', number: '12', url: command.text }],
      }),
    ).toContain('PR #12を自己レビュー');

    const reflex = reflexStub(
      reflexAnswers({ p: 0.1 }, { p: 0.1 }, { probs: { 区切り: 0.1, 判断待ち: 0.1, 途中: 0.8 } }),
    );
    const verdict = await judgeHandoffBoundary(reflex.deps, {
      userMessage: '引き継がないで',
      assistantMessage: negative,
    });
    expect(verdict).toBeDefined();
    if (verdict === undefined) return;
    const reading = applyHandoffReflexThresholds(verdict, {
      enabled: true,
      suggestThreshold: 0.8,
      readingThreshold: 0.8,
      boundaryThreshold: 0.8,
    });
    expect(
      decideAutoHandoff({
        ...decision,
        handoffSuggested: reading.handoffSuggested,
        safeBoundary: reading.switchSafe,
      }),
    ).toBeUndefined();
  });

  it.each([
    ['正しいID', handoffId, true],
    ['別ID', 'other-id', false],
  ] as const)('受領確認を再生する（%s）', async (_label, receivedId, succeeded) => {
    const watcher = {
      session: { getState: () => initialChatState },
      stateListeners: [] as Array<(state: typeof initialChatState) => void>,
    };
    const fallback = vi.fn().mockResolvedValue(false);
    const pending = waitForDestinationResponse(
      watcher,
      undefined,
      undefined,
      handoffId,
      undefined,
      fallback,
    );
    watcher.stateListeners[0]?.({
      ...initialChatState,
      turnCompletionSeq: 1,
      items: [item('agentMessage', `HANDOFF_ACCEPTED ${receivedId}`)],
    });
    expect((await pending).succeeded).toBe(succeeded);
    expect(fallback).toHaveBeenCalledTimes(succeeded ? 0 : 1);
  });

  it('申し送りを復元するまでの入力を再試行込みで計測する', async () => {
    const input: HandoffClassifierInput & { profileOnly: boolean } = {
      profileOnly: true,
      recentUserMessages: [scope],
      recentAssistantMessages: [negative],
      turnFailed: false,
      cwd: '/repo',
      gitBranch: 'feature/replay',
      turnEditedFiles: ['src/view/handoff.ts'],
    };
    const run = vi
      .fn<(deps: HeadlessCliDeps, prompt: string) => Promise<{ ok: true; text: string }>>()
      .mockResolvedValue({
        ok: true,
        text: '{"task_type":"implementation","difficulty":1,"scope":1,"ambiguity":0,"risk":0,"autonomy":1,"confidence":0.9,"reasons":["局所変更"]}',
      });
    expect(
      (
        await classifyHandoff(
          { provider: 'codex', conversationInference: 'cloud', executable: 'codex', run },
          input,
        )
      )?.reasons,
    ).toEqual(['局所変更']);
    const calls = run.mock.calls;
    const classification = calls[0]?.[1] ?? '';
    const records: LineageRecord[] = [
      {
        kind: 'user',
        id: 'U1',
        gen: 1,
        sessionId: 's1',
        at: undefined,
        text: scope,
        source: 'human',
      },
      { kind: 'assistant', id: 'A1', gen: 1, sessionId: 's1', at: undefined, text: details },
      {
        kind: 'user',
        id: 'U2',
        gen: 1,
        sessionId: 's1',
        at: undefined,
        text: '比較結果を再掲して。',
        source: 'human',
      },
      { kind: 'assistant', id: 'A2', gen: 1, sessionId: 's1', at: undefined, text: details },
      {
        kind: 'user',
        id: 'U3',
        gen: 1,
        sessionId: 's1',
        at: undefined,
        text: 'この結果で続けて。マージはしない。',
        source: 'human',
      },
    ];
    const snapshotPath = '/fixtures/lineage/0001.jsonl';
    const replay = renderLineageReplay({
      ref: { lineageId: 'fixed', snapshot: '0001' },
      records,
      snapshotPath,
      parentMissing: false,
    });
    const text = withHandoffAcceptance(
      chooseHandoffPrompt('/fixtures/pointer.md', undefined, replay).text,
      handoffId,
      true,
    );
    const readOldLog = vi.fn(() => '旧ログの照合結果: 例外IDは R-123。');
    const deliver = vi
      .fn<(payload: string) => string>()
      .mockImplementationOnce(() => {
        throw new Error('固定の送信失敗');
      })
      .mockImplementationOnce((payload) => payload);
    expect(() => deliver(text)).toThrow('固定の送信失敗');
    const received = deliver(text);
    for (const fact of [scope, progress, 'この結果で続けて。マージはしない。', snapshotPath]) {
      expect(received).toContain(fact);
    }
    expect(received).not.toContain('R-123');
    const lookup = readOldLog();
    expect(/例外IDは (R-123)/u.exec(lookup)?.[1]).toBe('R-123');
    const initialBytes = Buffer.byteLength(text);
    const oldLogBytes = Buffer.byteLength(snapshotPath) + Buffer.byteLength(lookup);
    const classifierBytes = Buffer.byteLength(classification);
    if (process.env['HANDOFF_REPLAY'] === '1') {
      const stats = {
        model: calls[0]?.[0].model,
        provider: calls[0]?.[0].provider,
        classifierCalls: calls.length,
        redundantQuestions: ['switch_safe', 'handoff_suggested', 'awaiting_user_answer'].filter(
          (field) => classification.includes(`"${field}"`),
        ).length,
        classifierBytes,
        initialBytes,
        oldLogBytes,
        reads: readOldLog.mock.calls.length,
        successful: deliver.mock.results.filter((result) => result.type === 'return').length,
        failed: deliver.mock.results.filter((result) => result.type === 'throw').length,
        retries: deliver.mock.calls.length - 1,
        cumulativeBytes:
          classifierBytes +
          deliver.mock.calls.reduce(
            (sum, [payload]) => sum + Buffer.byteLength(payload),
            oldLogBytes,
          ),
        providerTokens: null,
      };
      process.stdout.write(`[handoffReplay] ${JSON.stringify(stats)}\n`);
    }
  });
});
