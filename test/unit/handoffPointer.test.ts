import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { initialChatState, type ChatItem, type ChatState } from '../../src/appserver/chatState';
import {
  advanceCompactionCount,
  buildHandoffPointerMarkdown,
  buildHandoffPrompt,
  countCompactions,
  decideAutoHandoff,
  endsWithUserQuestion,
  handoffPointerFileName,
  passesSafeBoundaryGate,
  safeBoundaryProbeKey,
  recentUserMessages,
  recentAssistantMessages,
  shellQuote,
  waitForDestinationResponse,
  decideOldTabAfterHandoff,
  decideStopTurnAfterHandoff,
  oldTabKeptMessage,
  needsAttentionAfterHandoff,
  writeHandoffPointer,
  type HandoffPointerInput,
} from '../../src/view/handoff';

function baseInput(overrides: Partial<HandoffPointerInput> = {}): HandoffPointerInput {
  return {
    provider: 'claude',
    sessionId: 'session-1',
    transcriptPath: '/home/user/.claude/projects/repo/session-1.jsonl',
    cwd: '/repo',
    gitBranch: 'feat/1079/auto-handoff-pointer',
    model: 'claude-opus-5',
    trigger: { kind: 'manual' },
    turnFailed: false,
    busy: false,
    recentUserMessages: [],
    turnEditedFiles: [],
    createdAt: new Date('2026-09-11T05:06:07.089Z'),
    ...overrides,
  };
}

function item(kind: string, text = ''): ChatItem {
  return {
    id: `${kind}-${text}-${Math.random()}`,
    kind,
    text,
    detail: '',
    status: undefined,
    turnId: undefined,
    diffs: [],
    searchResults: [],
  };
}

describe('ポインタファイルの本文', () => {
  it('transcriptの在処・作業ディレクトリ・ブランチ・モデル・契機を載せる', () => {
    const md = buildHandoffPointerMarkdown(
      baseInput({ trigger: { kind: 'threshold', remainingPercent: 12 } }),
    );

    expect(md).toContain('/home/user/.claude/projects/repo/session-1.jsonl');
    expect(md).toContain('作業ディレクトリ: /repo');
    expect(md).toContain('gitブランチ: feat/1079/auto-handoff-pointer');
    expect(md).toContain('モデル: claude-opus-5');
    expect(md).toContain('残り12%');
  });

  it('契機ごとに表記が変わる', () => {
    expect(buildHandoffPointerMarkdown(baseInput())).toContain('引き継いだ契機: 手動操作');
    expect(
      buildHandoffPointerMarkdown(baseInput({ trigger: { kind: 'compactBoundary' } })),
    ).toContain('引き継いだ契機: 自動圧縮の直後');
    expect(
      buildHandoffPointerMarkdown(
        baseInput({
          trigger: {
            kind: 'softThreshold',
            remainingPercent: 38,
            switchReason: 'PRがマージされた',
          },
        }),
      ),
    ).toContain(
      '引き継いだ契機: コンテキスト残量が緩い閾値を下回り、安全な区切りが来た（残り38%。PRがマージされた）',
    );
    expect(
      buildHandoffPointerMarkdown(
        baseInput({
          trigger: {
            kind: 'profileChanged',
            model: 'opus',
            effort: 'medium',
            switchReason: '設計が終わり次は実装',
          },
        }),
      ),
    ).toContain(
      '引き継いだ契機: 安全な区切りで、次の作業に合うmodel/effortが変わった（opus / medium。設計が終わり次は実装）',
    );
    expect(
      buildHandoffPointerMarkdown(
        baseInput({
          trigger: {
            kind: 'assistantSuggested',
            switchReason: '実装が一段落した',
            suggestReason: '応答が「実装は別セッション推奨」と述べている',
          },
        }),
      ),
    ).toContain(
      '引き継いだ契機: アシスタント自身が引き継ぎを提案した（応答が「実装は別セッション推奨」と述べている。実装が一段落した）',
    );
  });

  it('全文読み込みの禁止と、読む順序を書く', () => {
    const md = buildHandoffPointerMarkdown(
      baseInput({
        recentUserMessages: ['マージはしない。'],
        nextSteps: '実装済み。次は固定比較。',
        turnEditedFiles: ['src/view/handoff.ts'],
      }),
    );
    expect(md).toContain('全文読み込みしない');
    expect(md).toContain('足りない情報だけ');
    expect(md).toMatch(
      /実装済み。次は固定比較。[\s\S]*マージはしない。[\s\S]*src\/view\/handoff\.ts[\s\S]*圧縮前の情報が必要なときに読む/u,
    );
  });

  it('編集ファイルが空でも「編集していない」と読ませない', () => {
    const md = buildHandoffPointerMarkdown(baseInput({ turnEditedFiles: [] }));
    expect(md).toContain('これは「編集していない」ではない');
  });

  it('直近のユーザー指示は1行へ畳んで載せる', () => {
    const md = buildHandoffPointerMarkdown(
      baseInput({ recentUserMessages: ['前半\n\n後半も同じ行にする'] }),
    );
    expect(md).toContain('- 前半 後半も同じ行にする');
  });

  it('provider別に抽出コマンドを埋め込む', () => {
    const claude = buildHandoffPointerMarkdown(baseInput());
    expect(claude).toContain('isCompactSummary');
    expect(claude).toContain('file-history-snapshot');
    expect(claude).not.toContain('response_item');

    const codex = buildHandoffPointerMarkdown(
      baseInput({ provider: 'codex', transcriptPath: '/home/user/.codex/rollout-x.jsonl' }),
    );
    expect(codex).toContain('response_item');
    expect(codex).toContain('compacted');
    // Codexのツール呼び出しからは編集ファイルを確実に取れないため式を載せない
    expect(codex).not.toContain('file-history-snapshot');
  });

  it('埋め込むコマンドは読み過ぎないよう件数と文字数で切ってある', () => {
    const md = buildHandoffPointerMarkdown(baseInput());
    expect(md).toContain('tail -20');
    expect(md).toContain('[0:300]');
  });

  it('transcriptのパスは引用符で包んで埋め込む', () => {
    const md = buildHandoffPointerMarkdown(baseInput({ transcriptPath: "/tmp/a b/it's.jsonl" }));
    expect(md).toContain(`'/tmp/a b/it'\\''s.jsonl'`);
  });

  it('直前のターンが失敗していたらそう書く', () => {
    expect(buildHandoffPointerMarkdown(baseInput({ turnFailed: true }))).toContain(
      '失敗して終わっている',
    );
    expect(buildHandoffPointerMarkdown(baseInput({ turnFailed: false }))).toContain(
      '直前のターンは失敗していない',
    );
  });

  it('作業ディレクトリとブランチが不明でも組み立てられる', () => {
    const md = buildHandoffPointerMarkdown(baseInput({ cwd: undefined, gitBranch: undefined }));
    expect(md).toContain('作業ディレクトリ: 不明');
    expect(md).toContain('gitブランチ: 不明');
  });
});

describe('shellQuote', () => {
  it('単一引用符を閉じ直す', () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });

  it('空白をそのまま包む', () => {
    expect(shellQuote('/a b/c')).toBe(`'/a b/c'`);
  });
});

describe('ポインタファイルの書き出し', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'handoff-pointer-'));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('globalStorage配下のhandoff/へ書き、本文と一致する', async () => {
    const input = baseInput();
    const path = await writeHandoffPointer(dir, input);

    expect(path.startsWith(join(dir, 'handoff'))).toBe(true);
    expect(await readFile(path, 'utf8')).toBe(buildHandoffPointerMarkdown(input));
  });

  it('同じセッションを2回引き継いでもファイル名が衝突しない', () => {
    const a = handoffPointerFileName('s1', new Date('2026-09-11T05:06:07.089Z'));
    const b = handoffPointerFileName('s1', new Date('2026-09-11T05:06:08.089Z'));
    expect(a).not.toBe(b);
    expect(a.endsWith('.md')).toBe(true);
  });

  it('セッションIDにパス区切りが混ざっても別ディレクトリへ書かない', () => {
    expect(handoffPointerFileName('../../etc/passwd', new Date())).not.toContain('/');
  });
});

describe('次にやること（申し送り。Issue #1097）', () => {
  it('nextSteps を渡すと節が現れ、ユーザー指示ではない旨を添える', () => {
    const md = buildHandoffPointerMarkdown(
      baseInput({ nextSteps: '#1098の実装へ進む。squash mergeは使わない。' }),
    );
    expect(md).toContain('## 次にやること（引き継ぎ元のアシスタントの申し送り）');
    expect(md).toContain('#1098の実装へ進む。squash mergeは使わない。');
    expect(md).toContain('**ユーザーの指示ではない**');
    // 新セッションが最初に読む位置（状態の直後・読み方の前）に置く
    expect(md.indexOf('## 引き継ぎ時点の状態')).toBeLessThan(
      md.indexOf('## 次にやること（引き継ぎ元のアシスタントの申し送り）'),
    );
    expect(md.indexOf('## 次にやること（引き継ぎ元のアシスタントの申し送り）')).toBeLessThan(
      md.indexOf('## 読み方（先に守ること）'),
    );
  });

  it('nextSteps が無い・空白だけなら節ごと出さない', () => {
    expect(buildHandoffPointerMarkdown(baseInput())).not.toContain('## 次にやること');
    expect(buildHandoffPointerMarkdown(baseInput({ nextSteps: '   \n ' }))).not.toContain(
      '## 次にやること',
    );
  });

  it('上限を超えたら切り詰め、続きの読み方を1行添える', () => {
    const long = 'あ'.repeat(5000);
    const md = buildHandoffPointerMarkdown(baseInput({ nextSteps: long }));
    expect(md).not.toContain(long);
    expect(md).toContain('あ'.repeat(4000));
    expect(md).toContain('ここで切り詰めてある');
  });
});

describe('新セッションへ送る初回プロンプト', () => {
  it('ポインタファイルのパスを指し、全文読み込みを止める', () => {
    const prompt = buildHandoffPrompt('/storage/handoff/s1.md');
    expect(prompt).toContain('/storage/handoff/s1.md');
    expect(prompt).toContain('全文読み込まないこと');
    // 短く保つ（読ませる手順はポインタファイル側にある）
    expect(prompt.length).toBeLessThan(120);
  });
});

describe('自動引き継ぎの発火判定', () => {
  const base = {
    enabled: true,
    busy: false,
    alreadyStarted: false,
    remainingPercent: 50 as number | undefined,
    compacted: false,
    thresholdPercent: 20,
  };

  it('トグルがOFFなら、残量が閾値を下回っていても発火しない', () => {
    expect(decideAutoHandoff({ ...base, enabled: false, remainingPercent: 5 })).toBeUndefined();
  });

  it('ターン実行中は発火しない（安全な区切りまで待つ）', () => {
    expect(decideAutoHandoff({ ...base, busy: true, remainingPercent: 5 })).toBeUndefined();
  });

  it('既に引き継ぎ済みなら、もう一度は発火しない', () => {
    expect(
      decideAutoHandoff({ ...base, alreadyStarted: true, remainingPercent: 5 }),
    ).toBeUndefined();
  });

  it('残量が閾値以下なら閾値契機', () => {
    expect(decideAutoHandoff({ ...base, remainingPercent: 20 })).toEqual({
      kind: 'threshold',
      remainingPercent: 20,
    });
  });

  it('残量が閾値より多ければ発火しない', () => {
    expect(decideAutoHandoff({ ...base, remainingPercent: 21 })).toBeUndefined();
  });

  it('残量が判らなくても、圧縮が走れば発火する', () => {
    expect(decideAutoHandoff({ ...base, remainingPercent: undefined, compacted: true })).toEqual({
      kind: 'compactBoundary',
    });
  });

  it('残量が判らず圧縮も無ければ発火しない', () => {
    expect(
      decideAutoHandoff({ ...base, remainingPercent: undefined, compacted: false }),
    ).toBeUndefined();
  });

  it('圧縮しても残量が足りないときは閾値契機を名乗る（二重には発火しない）', () => {
    expect(decideAutoHandoff({ ...base, remainingPercent: 5, compacted: true })).toEqual({
      kind: 'threshold',
      remainingPercent: 5,
    });
  });

  it('安全な区切りが成立していなければ、緩い閾値以下でも発火しない（Issue #1090）', () => {
    expect(
      decideAutoHandoff({
        ...base,
        remainingPercent: 35,
        softThresholdPercent: 40,
        safeBoundary: false,
        profileChanged: true,
      }),
    ).toBeUndefined();
  });

  it('安全な区切りで残量が緩い閾値以下なら softThreshold 契機（Issue #1090）', () => {
    expect(
      decideAutoHandoff({
        ...base,
        remainingPercent: 40,
        softThresholdPercent: 40,
        safeBoundary: true,
        switchReason: 'PRがマージされた',
      }),
    ).toEqual({ kind: 'softThreshold', remainingPercent: 40, switchReason: 'PRがマージされた' });
  });

  it('残量が十分でも、model/effortが変わるなら profileChanged 契機（Issue #1090）', () => {
    expect(
      decideAutoHandoff({
        ...base,
        remainingPercent: 90,
        softThresholdPercent: 40,
        safeBoundary: true,
        profileChanged: true,
        profile: { model: 'opus', effort: 'medium' },
        switchReason: '設計が終わり次は実装',
      }),
    ).toEqual({
      kind: 'profileChanged',
      model: 'opus',
      effort: 'medium',
      switchReason: '設計が終わり次は実装',
    });
  });

  it('安全な区切りでも、緩い閾値超えでプロファイルが同じなら発火しない（Issue #1090）', () => {
    expect(
      decideAutoHandoff({
        ...base,
        remainingPercent: 90,
        softThresholdPercent: 40,
        safeBoundary: true,
        profileChanged: false,
      }),
    ).toBeUndefined();
  });

  it('残量が十分でプロファイルが同じでも、アシスタントの提案があれば発火する（Issue #1097）', () => {
    expect(
      decideAutoHandoff({
        ...base,
        remainingPercent: 90,
        softThresholdPercent: 40,
        safeBoundary: true,
        profileChanged: false,
        handoffSuggested: true,
        handoffSuggestReason: '応答が「別セッションで実装を」と提案している',
        switchReason: '実装が一段落した',
      }),
    ).toEqual({
      kind: 'assistantSuggested',
      switchReason: '実装が一段落した',
      suggestReason: '応答が「別セッションで実装を」と提案している',
    });
  });

  it('switchSafe が false でも、提案があれば assistantSuggested が立つ（Issue #1097）', () => {
    expect(
      decideAutoHandoff({
        ...base,
        remainingPercent: 90,
        softThresholdPercent: 40,
        boundaryGatePassed: true,
        safeBoundary: false,
        handoffSuggested: true,
        handoffSuggestReason: '応答が引き継ぎを提案している',
        switchReason: 'MRは作成済みだが未マージ',
      }),
    ).toEqual({
      kind: 'assistantSuggested',
      switchReason: 'MRは作成済みだが未マージ',
      suggestReason: '応答が引き継ぎを提案している',
    });
  });

  it('switchSafe が false で提案も無ければ、softThreshold も profileChanged も立たない（Issue #1097）', () => {
    expect(
      decideAutoHandoff({
        ...base,
        remainingPercent: 30,
        softThresholdPercent: 40,
        boundaryGatePassed: true,
        safeBoundary: false,
        handoffSuggested: false,
        profileChanged: true,
        profile: { model: 'opus', effort: 'medium' },
      }),
    ).toBeUndefined();
  });

  it('提案が無ければ、同じ状況で発火しない（Issue #1097）', () => {
    expect(
      decideAutoHandoff({
        ...base,
        remainingPercent: 90,
        softThresholdPercent: 40,
        safeBoundary: true,
        profileChanged: false,
        handoffSuggested: false,
      }),
    ).toBeUndefined();
  });

  it('安全な区切りが成立していなければ、提案があっても発火しない（Issue #1097）', () => {
    // どれも前段で落ちるため `safeBoundary` が立たない
    for (const over of [
      { loopRunning: true },
      { taskManaged: true },
      { backgroundRunning: true },
    ]) {
      const gate = {
        busy: false,
        turnFailed: false,
        pendingApprovals: 0,
        pendingPrompts: 0,
        awaitingUserAnswer: false,
        queued: 0,
        loopRunning: false,
        taskManaged: false,
        backgroundRunning: false,
        ...over,
      };
      expect(passesSafeBoundaryGate(gate)).toBe(false);
      expect(
        decideAutoHandoff({
          ...base,
          remainingPercent: 90,
          softThresholdPercent: 40,
          safeBoundary: passesSafeBoundaryGate(gate),
          handoffSuggested: true,
          handoffSuggestReason: '応答が引き継ぎを提案している',
        }),
      ).toBeUndefined();
    }
  });

  it('バックグラウンド実行中でも、残量の閾値と自動圧縮は発火する（Issue #1307）', () => {
    // 前段を通らないので `safeBoundary` も `boundaryGatePassed` も渡さない
    expect(decideAutoHandoff({ ...base, remainingPercent: 10 })).toEqual({
      kind: 'threshold',
      remainingPercent: 10,
    });
    expect(decideAutoHandoff({ ...base, remainingPercent: 90, compacted: true })).toEqual({
      kind: 'compactBoundary',
    });
  });

  it('残量が緩い閾値以下なら、提案より softThreshold が先に成立する（Issue #1097）', () => {
    expect(
      decideAutoHandoff({
        ...base,
        remainingPercent: 30,
        softThresholdPercent: 40,
        safeBoundary: true,
        handoffSuggested: true,
        switchReason: '実装が一段落した',
      }),
    ).toEqual({ kind: 'softThreshold', remainingPercent: 30, switchReason: '実装が一段落した' });
  });

  it('残量が厳しい閾値以下なら、安全な区切りを待たずに threshold が優先する（Issue #1090）', () => {
    expect(
      decideAutoHandoff({
        ...base,
        remainingPercent: 10,
        softThresholdPercent: 40,
        safeBoundary: true,
        profileChanged: true,
      }),
    ).toEqual({ kind: 'threshold', remainingPercent: 10 });
  });
});

describe('安全な区切りの前段（Issue #1090）', () => {
  const gate = {
    busy: false,
    turnFailed: false,
    pendingApprovals: 0,
    pendingPrompts: 0,
    awaitingUserAnswer: false,
    queued: 0,
    loopRunning: false,
    taskManaged: false,
    backgroundRunning: false,
  };

  it('全部成立していれば通す', () => {
    expect(passesSafeBoundaryGate(gate)).toBe(true);
  });

  it.each([
    ['ターン実行中', { busy: true }],
    ['直前のターンが失敗', { turnFailed: true }],
    ['承認待ち', { pendingApprovals: 1 }],
    ['入力待ち', { pendingPrompts: 1 }],
    ['ユーザーの回答待ち（Issue #1191）', { awaitingUserAnswer: true }],
    ['送信待ちの指示', { queued: 1 }],
    ['ループ実行中', { loopRunning: true }],
    ['タスク用セッション', { taskManaged: true }],
    ['バックグラウンド実行中（Issue #1307）', { backgroundRunning: true }],
  ])('%s なら通さない', (_name, over) => {
    expect(passesSafeBoundaryGate({ ...gate, ...over })).toBe(false);
  });

  it('同じ指示の並びなら同じ鍵になる（分類器を繰り返し起動しない）', () => {
    expect(safeBoundaryProbeKey(['a', 'b'])).toBe(safeBoundaryProbeKey(['a', 'b']));
    expect(safeBoundaryProbeKey(['a', 'b'])).not.toBe(safeBoundaryProbeKey(['a', 'b', 'c']));
  });

  it('ターンが完了して応答が増えれば鍵が変わる（Issue #1097）', () => {
    const messages = ['直しておいて'];
    expect(safeBoundaryProbeKey(messages, ['直した'])).not.toBe(
      safeBoundaryProbeKey(messages, ['直した', '次は別件へ移る']),
    );
  });

  it('同一ターン内でstateが更新されても材料が同じなら鍵は変わらない（Issue #1097）', () => {
    const messages = ['直しておいて'];
    const replies = ['直した'];
    expect(safeBoundaryProbeKey(messages, replies)).toBe(
      safeBoundaryProbeKey([...messages], [...replies]),
    );
  });

  it('指示と応答の境目が動いただけの並びを同じ鍵にしない（Issue #1097）', () => {
    expect(safeBoundaryProbeKey(['a', 'b'], ['c'])).not.toBe(
      safeBoundaryProbeKey(['a'], ['b', 'c']),
    );
  });
});

describe('圧縮回数の数え方', () => {
  it('contextCompaction の件数を数える', () => {
    const state: ChatState = {
      ...initialChatState,
      items: [
        item('userMessage', 'a'),
        item('contextCompaction'),
        item('contextCompactionStarted'),
        item('contextCompaction'),
      ],
    };
    expect(countCompactions(state)).toBe(2);
  });
});

describe('圧縮契機の材料の進め方（Issue #1101）', () => {
  it('最初の同期では圧縮が走ったことにしない', () => {
    // 復元や履歴からの再開では、最初の同期で過去の圧縮がまとめて届く
    expect(advanceCompactionCount(undefined, 21)).toEqual({
      compacted: false,
      lastCompactionCount: 21,
    });
  });

  it('最初の同期で件数が0でも基準だけ作る', () => {
    expect(advanceCompactionCount(undefined, 0)).toEqual({
      compacted: false,
      lastCompactionCount: 0,
    });
  });

  it('基準ができた後に件数が増えたら圧縮が走ったとする', () => {
    expect(advanceCompactionCount(21, 22)).toEqual({
      compacted: true,
      lastCompactionCount: 22,
    });
  });

  it('件数が変わらなければ圧縮は走っていない', () => {
    expect(advanceCompactionCount(21, 21)).toEqual({
      compacted: false,
      lastCompactionCount: 21,
    });
  });
});

describe('直近のユーザー指示', () => {
  it('末尾から指定件数だけを会話順で返し、空文は落とす', () => {
    const state: ChatState = {
      ...initialChatState,
      items: [
        item('userMessage', '1件目'),
        item('assistantMessage', '応答'),
        item('userMessage', '   '),
        item('userMessage', '2件目'),
        item('userMessage', '3件目'),
      ],
    };
    expect(recentUserMessages(state, 2)).toEqual(['2件目', '3件目']);
  });
});

describe('直前のアシスタント応答（Issue #1097）', () => {
  it('末尾から指定件数だけを会話順で返し、空文と他の種類は落とす', () => {
    const state: ChatState = {
      ...initialChatState,
      items: [
        item('agentMessage', '1件目'),
        item('userMessage', '指示'),
        item('agentMessage', '   '),
        item('reasoning', '考えている'),
        item('agentMessage', '2件目'),
        item('agentMessage', '3件目'),
      ],
    };
    expect(recentAssistantMessages(state, 2)).toEqual(['2件目', '3件目']);
  });

  it('応答がまだ無ければ空', () => {
    const state: ChatState = { ...initialChatState, items: [item('userMessage', '指示')] };
    expect(recentAssistantMessages(state)).toEqual([]);
  });
});

describe('新セッションの初回応答を待つ', () => {
  function watcher(initial: ChatState): {
    session: { getState: () => ChatState };
    stateListeners: Array<(state: ChatState) => void>;
    emit: (state: ChatState) => void;
  } {
    let current = initial;
    const stateListeners: Array<(state: ChatState) => void> = [];
    return {
      session: { getState: () => current },
      stateListeners,
      emit: (state) => {
        current = state;
        for (const listener of [...stateListeners]) {
          listener(state);
        }
      },
    };
  }

  it('CLIが項目を返し始めれば succeeded:true を返し、listenerを外す', async () => {
    const w = watcher({ ...initialChatState, items: [item('userMessage', '引き継ぎ')] });
    const done = waitForDestinationResponse(w);
    expect(w.stateListeners).toHaveLength(1);

    w.emit({
      ...initialChatState,
      items: [item('userMessage', '引き継ぎ'), item('agentMessage', '読みます')],
    });

    expect(await done).toEqual({ succeeded: true });
    expect(w.stateListeners).toHaveLength(0);
  });

  it('ターンの完了は待たない（応答が始まった時点で決める。Issue #1165）', async () => {
    const w = watcher({ ...initialChatState, turnCompletionSeq: 3 });
    const done = waitForDestinationResponse(w, 50);

    // 完了の世代は動かないまま、ツール実行の項目だけが現れる
    w.emit({ ...initialChatState, turnCompletionSeq: 3, busy: true, items: [item('reasoning')] });

    expect(await done).toEqual({ succeeded: true });
  });

  it('送った側の項目・横からの通知が増えただけでは決めない', async () => {
    const w = watcher({ ...initialChatState, items: [] });
    const done = waitForDestinationResponse(w, 50);

    w.emit({
      ...initialChatState,
      busy: true,
      items: [
        // 初回プロンプトの送信そのもの
        item('userMessage', '引き継ぎ'),
        item('skillContext', 'skill'),
        // 起動直後のstatus通知（モデルの出力ではない）
        item('settingsChanged', ''),
        // CLIが利用者側の行として足した文（Issue #2833）
        item('hookFeedback', '続けて'),
        item('peerMessage', '進めて'),
      ],
    });
    expect(w.stateListeners).toHaveLength(1);

    expect(await done).toEqual({ succeeded: false, reason: 'noResponse' });
  });

  it('応答を1件も返さないままターンが終われば reason:turnFailed を返す（旧セッションを残す）', async () => {
    const w = watcher({ ...initialChatState, turnCompletionSeq: 0 });
    const done = waitForDestinationResponse(w);

    w.emit({ ...initialChatState, turnCompletionSeq: 1, turnFailed: true });

    expect(await done).toEqual({ succeeded: false, reason: 'turnFailed' });
  });

  it('時間切れなら reason:noResponse を返す', async () => {
    const w = watcher({ ...initialChatState });
    expect(await waitForDestinationResponse(w, 1)).toEqual({
      succeeded: false,
      reason: 'noResponse',
    });
    expect(w.stateListeners).toHaveLength(0);
  });

  it('呼んだ時点でbaselineとlistenerが確定する（送信前に張れば取りこぼさない。Issue #1162）', async () => {
    const w = watcher({ ...initialChatState, items: [item('agentMessage', '前の応答')] });

    // 初回プロンプトの送信より前に監視を張る想定。awaitを一度も挟まずに登録が終わる
    const done = waitForDestinationResponse(w, 50);
    expect(w.stateListeners).toHaveLength(1);

    // 送信の完了を待っている間に応答が来ても、baselineは呼び出し時点の1件のままなので拾える
    w.emit({
      ...initialChatState,
      items: [item('agentMessage', '前の応答'), item('agentMessage', '新しい応答')],
    });

    expect(await done).toEqual({ succeeded: true });
  });

  it('監視を打ち切ったら reason:abandoned を返し、listenerを外す（送信に失敗したとき）', async () => {
    const w = watcher({ ...initialChatState });
    const giveUp = new AbortController();
    const done = waitForDestinationResponse(w, 60_000, giveUp.signal);
    expect(w.stateListeners).toHaveLength(1);

    giveUp.abort();

    expect(await done).toEqual({ succeeded: false, reason: 'abandoned' });
    expect(w.stateListeners).toHaveLength(0);
  });

  it('既にabort済みのsignalを渡したら、その場で打ち切る', async () => {
    const w = watcher({ ...initialChatState });
    const giveUp = new AbortController();
    giveUp.abort();

    expect(await waitForDestinationResponse(w, 60_000, giveUp.signal)).toEqual({
      succeeded: false,
      reason: 'abandoned',
    });
    expect(w.stateListeners).toHaveLength(0);
  });

  it('応答が先に来れば、後からabortしても結果は変わらない', async () => {
    const w = watcher({ ...initialChatState });
    const giveUp = new AbortController();
    const done = waitForDestinationResponse(w, 60_000, giveUp.signal);

    w.emit({ ...initialChatState, items: [item('agentMessage', '読みます')] });
    giveUp.abort();

    expect(await done).toEqual({ succeeded: true });
  });
});

describe('引き継ぎ後に旧タブを閉じるかの判定（Issue #1158 / #1162）', () => {
  function input(overrides: Partial<Parameters<typeof decideOldTabAfterHandoff>[0]> = {}) {
    return {
      outcome: { succeeded: true } as const,
      oldDisposed: false,
      oldBusy: false,
      closeOldTab: true,
      ...overrides,
    };
  }

  it('引き継ぎ先が応答を始めていて旧が空いていれば閉じる', () => {
    expect(decideOldTabAfterHandoff(input())).toEqual({ action: 'close' });
  });

  it('引き継ぎ先が応答を始めなければ、closeOldTabが有効でも残す', () => {
    expect(
      decideOldTabAfterHandoff(input({ outcome: { succeeded: false, reason: 'noResponse' } })),
    ).toEqual({ action: 'keep', reason: 'noResponse' });
  });

  it('初回ターンが失敗したら、closeOldTabが有効でも残す', () => {
    expect(
      decideOldTabAfterHandoff(input({ outcome: { succeeded: false, reason: 'turnFailed' } })),
    ).toEqual({ action: 'keep', reason: 'turnFailed' });
  });

  it('送信に失敗して監視を打ち切ったら残す', () => {
    expect(
      decideOldTabAfterHandoff(input({ outcome: { succeeded: false, reason: 'abandoned' } })),
    ).toEqual({ action: 'keep', reason: 'abandoned' });
  });

  it('旧タブが既に破棄済みなら後片付けは要らない', () => {
    expect(decideOldTabAfterHandoff(input({ oldDisposed: true }))).toEqual({
      action: 'keep',
      reason: 'disposed',
    });
  });

  it('利用者が旧タブで続けたターンが実行中なら閉じない', () => {
    expect(decideOldTabAfterHandoff(input({ oldBusy: true, oldResumedByUser: true }))).toEqual({
      action: 'keep',
      reason: 'oldBusy',
    });
  });

  it('旧セッションが自分で始めたターンは止めて閉じる（Issue #1790）', () => {
    expect(decideOldTabAfterHandoff(input({ oldBusy: true }))).toEqual({ action: 'close' });
  });

  it('closeOldTabが無効なら人に聞く', () => {
    expect(decideOldTabAfterHandoff(input({ closeOldTab: false }))).toEqual({
      action: 'confirm',
    });
  });

  it('closeOldTabが無効でも、初回ターンが失敗していれば聞かずに残す', () => {
    expect(
      decideOldTabAfterHandoff(
        input({ closeOldTab: false, outcome: { succeeded: false, reason: 'turnFailed' } }),
      ),
    ).toEqual({ action: 'keep', reason: 'turnFailed' });
  });

  it('closeOldTabが無効でも、旧が破棄済みなら聞かない', () => {
    expect(decideOldTabAfterHandoff(input({ closeOldTab: false, oldDisposed: true }))).toEqual({
      action: 'keep',
      reason: 'disposed',
    });
  });

  it('回答待ちで終わっているときは契機を全部止める（Issue #1191 / #2727）', () => {
    const base = {
      enabled: true,
      busy: false,
      alreadyStarted: false,
      remainingPercent: 90 as number | undefined,
      compacted: false,
      thresholdPercent: 20,
      softThresholdPercent: 40,
      boundaryGatePassed: true,
      safeBoundary: true,
      awaitingUserAnswer: true,
    };
    // 提案（`switchSafe` を要求しない契機）でも止まる
    expect(decideAutoHandoff({ ...base, handoffSuggested: true })).toBeUndefined();
    expect(decideAutoHandoff({ ...base, profileChanged: true })).toBeUndefined();
    // 残量が緩い閾値以下でも、区切りを待つ契機であれば止まる
    expect(decideAutoHandoff({ ...base, remainingPercent: 30 })).toBeUndefined();
    // 残量が厳しい閾値以下・自動圧縮でも止まる（Issue #2727）
    expect(decideAutoHandoff({ ...base, remainingPercent: 10 })).toBeUndefined();
    expect(decideAutoHandoff({ ...base, compacted: true })).toBeUndefined();
    // 回答待ちでなければ残量・自動圧縮で発火する
    const answered = { ...base, awaitingUserAnswer: false };
    expect(decideAutoHandoff({ ...answered, remainingPercent: 10 })).toEqual({
      kind: 'threshold',
      remainingPercent: 10,
    });
    expect(decideAutoHandoff({ ...answered, compacted: true })).toEqual({
      kind: 'compactBoundary',
    });
    // 回答待ちでなければ従来どおり提案で発火する
    expect(
      decideAutoHandoff({ ...base, awaitingUserAnswer: false, handoffSuggested: true }),
    ).toMatchObject({ kind: 'assistantSuggested' });
  });

  it('残した理由はreason付きの1行になる', () => {
    expect(oldTabKeptMessage('noResponse')).toContain('reason=noResponse');
    expect(oldTabKeptMessage('turnFailed')).toContain('reason=turnFailed');
    expect(oldTabKeptMessage('abandoned')).toContain('reason=abandoned');
    expect(oldTabKeptMessage('disposed')).toContain('reason=disposed');
    expect(oldTabKeptMessage('oldBusy')).toContain('reason=oldBusy');
    expect(oldTabKeptMessage('userDismissed')).toContain('reason=userDismissed');
  });

  it('人へ見せる理由だけをAttention Indexの対象にする（Issue #1165）', () => {
    expect(needsAttentionAfterHandoff('noResponse')).toBe(true);
    expect(needsAttentionAfterHandoff('turnFailed')).toBe(true);
    expect(needsAttentionAfterHandoff('abandoned')).toBe(true);
    expect(needsAttentionAfterHandoff('oldBusy')).toBe(true);
    // 旧タブがもう無い・人が自分で残すと決めた分は、改めて知らせても新しい情報にならない
    expect(needsAttentionAfterHandoff('disposed')).toBe(false);
    expect(needsAttentionAfterHandoff('userDismissed')).toBe(false);
  });
});

describe('ユーザーへの質問で終わっているかの検知（Issue #1191）', () => {
  it.each([
    ['疑問符あり', 'PR #1187 をマージした。次は #1190 に着手してよいか？'],
    ['疑問符なしの問い', 'A案とB案を比べた。A案で実装してよいか。'],
    ['選択を求める', '選択肢は3つ。どれで進めるか選んでください。'],
    ['末尾が判断を仰ぐ形', '影響範囲はここまで。この方針でいい。'],
    ['箇条書きの最後が質問', '- A: 既存を直す\n- B: 作り直す\n- どちらにするか？'],
  ])('%s は回答待ちと判定する', (_name, text) => {
    expect(endsWithUserQuestion(text)).toBe(true);
  });

  it.each([
    ['完了報告', '実装とテストが通った。PRを作成済み。'],
    ['次にやることの説明', '次はCIの確認を行う。結果が出たら報告する。'],
    ['途中の自問は拾わない', '本当に原因はここか？ 調べた結果、原因はキャッシュだった。'],
    [
      'コードブロックの中の疑問符は見ない',
      '修正した。\n\n```ts\n// これでよいか？\nconst a = 1;\n```',
    ],
    ['空文字', ''],
  ])('%s は回答待ちと判定しない', (_name, text) => {
    expect(endsWithUserQuestion(text)).toBe(false);
  });
});

describe('回答待ちのままの引き継ぎはポインタへ明記する（Issue #1191）', () => {
  it('回答待ちなら注意書きを出す', () => {
    const md = buildHandoffPointerMarkdown(
      baseInput({ awaitingUserAnswer: true, nextSteps: 'この方針で実装してよいか。' }),
    );
    expect(md).toContain('ユーザーへ質問して回答を待っていた');
    expect(md).toContain('承諾されたものではない');
  });

  it('回答待ちでなければ出さない', () => {
    const md = buildHandoffPointerMarkdown(baseInput());
    expect(md).not.toContain('ユーザーへ質問して回答を待っていた');
  });
});

describe('decideStopTurnAfterHandoff（Issue #1793）', () => {
  it('実行中で止められるなら止め、同じターンでは二度止めない', () => {
    const hold = { resumedByUser: false, interrupting: false };
    expect(decideStopTurnAfterHandoff(hold, true, true)).toBe(true);
    expect(decideStopTurnAfterHandoff(hold, true, true)).toBe(false);
  });

  it('turn id確定前は印を立てず、確定した次の状態変化で止める', () => {
    const hold = { resumedByUser: false, interrupting: false };
    expect(decideStopTurnAfterHandoff(hold, true, false)).toBe(false);
    expect(hold.interrupting).toBe(false);
    expect(decideStopTurnAfterHandoff(hold, true, true)).toBe(true);
  });

  it('ターンが終われば印を戻し、次のターンでまた止める', () => {
    const hold = { resumedByUser: false, interrupting: false };
    decideStopTurnAfterHandoff(hold, true, true);
    expect(decideStopTurnAfterHandoff(hold, false, true)).toBe(false);
    expect(hold.interrupting).toBe(false);
    expect(decideStopTurnAfterHandoff(hold, true, true)).toBe(true);
  });

  it('引き継ぎ前と、利用者が続けた後は止めない', () => {
    expect(decideStopTurnAfterHandoff(undefined, true, true)).toBe(false);
    expect(
      decideStopTurnAfterHandoff({ resumedByUser: true, interrupting: false }, true, true),
    ).toBe(false);
  });
});
