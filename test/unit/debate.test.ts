import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatState } from '../../src/appserver/chatState';
import { parseDebateSettings, substituteMember } from '../../src/debate/members';
import {
  DebateService,
  type DebateOrigin,
  type DebateServiceDeps,
  type DebateUi,
} from '../../src/debate/service';
import type { Logger } from '../../src/log';
import type { LoopStopReason } from '../../src/loop/loopController';
import type {
  ApprovalHandler,
  TaskSession,
  TaskSessionHost,
  TaskSessionInput,
} from '../../src/orchestrator/taskSession';
import type { Provider } from '../../src/orchestrator/workflow';
import { openReadOnlySession } from '../../src/readOnlySession/readOnlySession';

type Reply = string | 'fail' | 'hang' | { stop: LoopStopReason };

/** 参加者の会話の代わり。送った指示文を控え、決めた返答でターンを終える。 */
class FakeSession {
  readonly prompts: string[] = [];
  interrupted = 0;
  disposed = false;
  approval: ApprovalHandler | undefined;
  opened: { preserveFocus: boolean } | undefined;
  private readonly states: Array<(state: ChatState) => void> = [];
  private readonly finished: Array<(reason: LoopStopReason, state: ChatState) => void> = [];

  constructor(
    readonly input: TaskSessionInput,
    private readonly reply: (prompt: string, turn: number) => Reply,
  ) {}

  /** 会話の応答中・送信待ちを知らせる。 */
  notify(busy: boolean, queued: unknown[] = []): void {
    for (const listener of this.states) listener({ busy, queued } as unknown as ChatState);
  }

  finish(reason: LoopStopReason, text: string): void {
    const state = {
      turnResultText: text,
      items: [],
      busy: false,
      queued: [],
    } as unknown as ChatState;
    for (const listener of this.finished) listener(reason, state);
  }

  asTaskSession(): TaskSession {
    return {
      sessionId: 's',
      runLoop: (plan: { initialPrompt: string }) => {
        this.prompts.push(plan.initialPrompt);
        const reply = this.reply(plan.initialPrompt, this.prompts.length);
        if (reply === 'hang') return;
        setTimeout(() => {
          if (reply === 'fail') this.finish('failed', '');
          else if (typeof reply === 'string') this.finish('maxReached', reply);
          else this.finish(reply.stop, '途中までの文');
        }, 0);
      },
      onFinished: (listener: (reason: LoopStopReason, state: ChatState) => void) =>
        this.finished.push(listener),
      onStateChanged: (listener: (state: ChatState) => void) => this.states.push(listener),
      setApprovalHandler: (handler: ApprovalHandler) => {
        this.approval = handler;
      },
      interrupt: () => {
        this.interrupted += 1;
        return Promise.resolve();
      },
      open: (options: { preserveFocus: boolean }) => {
        this.opened = options;
      },
      dispose: () => {
        this.disposed = true;
      },
      isDisposed: () => this.disposed,
    } as unknown as TaskSession;
  }
}

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() } as unknown as Logger;

const isChair = (prompt: string): boolean => prompt.includes('進行役です');
const says = (statement: string, stances: [string, 'agree' | 'disagree', string][] = []): string =>
  JSON.stringify({
    statement,
    stances: stances.map(([point, stance, reason]) => ({ point, stance, reason })),
  });
const chairs = (points: string[], done: boolean): string =>
  JSON.stringify({ summary: '要約', points, openQuestions: [], done });

/** 1周目から進行役が「終了」と答え、2周目に論点甲だけ全員が賛成する議論。 */
function usualReply(provider: Provider) {
  return (prompt: string): Reply => {
    if (isChair(prompt)) return chairs(['論点甲', '論点乙'], true);
    if (prompt.includes('第1/')) return says(`${provider}の最初の発言`);
    return says(`${provider}の2周目の発言`, [
      ['P1', 'agree', ''],
      ['P2', provider === 'codex' ? 'disagree' : 'agree', '費用が見合わない'],
    ]);
  };
}

interface Setup {
  replies?: Partial<Record<Provider, (prompt: string, turn: number) => Reply>>;
  openFails?: (input: TaskSessionInput) => boolean;
  /** 会話を開く処理を差し替える。`open`を呼ぶと開く。 */
  openLate?: (input: TaskSessionInput, open: () => TaskSession) => Promise<TaskSession> | undefined;
  usable?: Provider[];
  deps?: Partial<DebateServiceDeps>;
  ui?: Partial<DebateUi>;
}

function setup(options: Setup = {}) {
  const sessions: { provider: Provider; session: FakeSession }[] = [];
  const host = (provider: Provider): TaskSessionHost => ({
    openTaskSession: (input) => {
      if (options.openFails?.(input) === true) {
        return Promise.reject(new Error('モデルを使えません'));
      }
      const open = (): TaskSession => {
        const session = new FakeSession(input, options.replies?.[provider] ?? usualReply(provider));
        sessions.push({ provider, session });
        return session.asTaskSession();
      };
      return options.openLate?.(input, open) ?? Promise.resolve(open());
    },
  });
  const cancel = new AbortController();
  const documents: string[] = [];
  const notices: string[] = [];
  const confirm = vi.fn((_detail: string, _who: string, _signal: AbortSignal) =>
    Promise.resolve(true),
  );
  const service = new DebateService({
    ui: {
      confirm,
      askTopic: () => Promise.resolve(undefined),
      withProgress: (_title, task) => task(() => undefined, cancel.signal),
      openDocument: (text) => {
        documents.push(text);
        return Promise.resolve();
      },
      notify: (_level, message) => notices.push(message),
      ...options.ui,
    },
    log,
    hosts: { claude: host('claude'), codex: host('codex') },
    readSettings: () => parseDebateSettings({}),
    usableProviders: () => new Set(options.usable ?? ['claude', 'codex']),
    deepModels: { claude: 'opus', codex: 'gpt-6.1-sol' },
    isTrusted: () => true,
    mask: (text) => text.replaceAll('hunter2', '［伏せ字］'),
    wrapRecord: (record) => `<<記録>>${record}<<終>>`,
    ...options.deps,
  });
  return { service, sessions, cancel, documents, notices, confirm };
}

function makeOrigin(overrides: Partial<DebateOrigin> = {}) {
  const state = { open: true, idle: true };
  const listeners = new Set<() => void>();
  const sent: string[] = [];
  const origin: DebateOrigin = {
    key: {},
    title: '元の会話',
    cwd: '/workspace/a',
    port: {
      isOpen: () => state.open,
      isIdle: () => state.idle,
      onStateChanged: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    unavailableReason: () => undefined,
    send: (text) => {
      sent.push(text);
    },
    ...overrides,
  };
  const change = (): void => {
    for (const listener of [...listeners]) listener();
  };
  return { origin, state, sent, change };
}

/** 記録のうち1つの見出しの中身。 */
function part(record: string, title: string): string {
  return record.split(`## ${title}\n`)[1]?.split('\n## ')[0] ?? '';
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(1000);

describe('議論の進行と結論の返却（Issue #2622）', () => {
  it('2つの会話を開き、2人とも賛成した論点だけを合意として元の会話へ1件送る', async () => {
    const { service, sessions } = setup();
    const { origin, sent } = makeOrigin();
    const result = await service.startFromTool(origin, { topic: '議題' });
    expect(result.accepted).toBe(true);
    await settle();

    expect(sessions.map((s) => [s.provider, s.session.input.config.model])).toEqual([
      ['claude', 'fable'],
      ['codex', 'gpt-6.3-astra'],
    ]);
    expect(sessions.every((s) => s.session.input.cwd === '/workspace/a')).toBe(true);
    expect(sessions.every((s) => s.session.opened?.preserveFocus === true)).toBe(true);
    expect(sessions.every((s) => !s.session.disposed)).toBe(true);
    expect(sent).toHaveLength(1);
    const record = sent[0] ?? '';
    // 結論はWebの文を含みうる。書き込める元の会話が、頼まれないまま作業を始めないようにする
    expect(record).toContain('利用者に頼まれるまで始めないでください');
    expect(record).toContain('<<記録>>');
    expect(part(record, '合意した結論')).toContain('論点甲');
    expect(part(record, '合意した結論')).not.toContain('論点乙');
    expect(part(record, '未決')).toContain('論点乙');
    expect(part(record, '少数意見')).toContain('費用が見合わない');
    expect(part(record, '使った組')).toContain('fable');
    expect(part(record, '使った組')).toContain('gpt-6.3-astra');
  });

  it('1周目に進行役が終了と答えても、論点を問う2周目まで続ける', async () => {
    const { service, sessions } = setup();
    const { origin, sent } = makeOrigin();
    await service.startFromTool(origin, { topic: '議題', roundLimit: 3 });
    await settle();
    // 進行役を兼ねる1人目は1周に2回、2人目は1回。2周で終わり、3周目へは進まない
    expect(sessions.map((s) => s.session.prompts.length)).toEqual([4, 2]);
    expect(sent[0]).toContain('周回: 2 / 3');
  });

  it('補足は1周目の発言の指示文にだけ載せ、議題と補足と発言を伏せ字に通す', async () => {
    const { service, sessions } = setup({
      replies: { claude: (p) => (isChair(p) ? usualReply('claude')(p) : says('発言hunter2です')) },
    });
    const { origin } = makeOrigin();
    await service.startFromTool(origin, { topic: '議題hunter2', context: '前提の補足hunter2' });
    await settle();
    const prompts = sessions.flatMap((s) => s.session.prompts);
    expect(prompts.filter((p) => p.includes('前提の補足'))).toHaveLength(2);
    expect(prompts.some((p) => p.includes('hunter2'))).toBe(false);
    expect(prompts.some((p) => p.includes('発言［伏せ字］です'))).toBe(true);
    expect(prompts.every((p) => p.includes('作業フォルダーの読み取りとWeb検索は使えます'))).toBe(
      true,
    );
  });

  it('tierがdeepなら1つ下の段のモデルを使い、effortは設定のままにする', async () => {
    const { service, sessions } = setup();
    await service.startFromTool(makeOrigin().origin, { topic: '議題', tier: 'deep' });
    await settle();
    expect(sessions.map((s) => s.session.input.config)).toMatchObject([
      { model: 'opus', effort: 'high' },
      { model: 'gpt-6.1-sol', effort: 'high' },
    ]);
  });

  it('元の会話が応答中なら、待機に戻ってから送る', async () => {
    const { service } = setup();
    const { origin, state, sent, change } = makeOrigin();
    state.idle = false;
    await service.startFromTool(origin, { topic: '議題' });
    await settle();
    expect(sent).toHaveLength(0);
    state.idle = true;
    change();
    await settle();
    expect(sent).toHaveLength(1);
  });

  it.each(['議論の間', '返却を待つ間'])(
    '%sに元の会話が閉じたら、記録を文書で開く',
    async (when) => {
      const { service, documents } = setup();
      const { origin, state, sent } = makeOrigin();
      state.idle = false;
      await service.startFromTool(origin, { topic: '議題' });
      if (when === '返却を待つ間') await settle();
      state.open = false;
      service.originClosed(origin.key);
      await settle();
      expect(sent).toHaveLength(0);
      expect(documents).toHaveLength(1);
      expect(documents[0]).toContain('論点甲');
    },
  );

  it('元の会話へ送れなかったら、記録を文書で開く', async () => {
    const { service, documents } = setup();
    const { origin } = makeOrigin({ send: () => Promise.reject(new Error('切断')) });
    await service.startFromTool(origin, { topic: '議題' });
    await settle();
    expect(documents).toHaveLength(1);
  });

  it('想定外の例外で終わっても、失敗の理由を伏せ字にして元の会話へ返す', async () => {
    const { service, notices } = setup({
      ui: { withProgress: () => Promise.reject(new Error('壊れた hunter2')) },
    });
    const { origin, sent } = makeOrigin();
    await service.startFromTool(origin, { topic: '議題' });
    await settle();
    expect(notices.join()).toContain('壊れた ［伏せ字］');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('結論は出ていない: 壊れた ［伏せ字］');
    expect(sent[0]).not.toContain('hunter2');
    expect((await service.startFromTool(origin, { topic: '議題' })).accepted).toBe(true);
  });

  it('キャンセルすると実行中のターンを止め、以後は送らず、取消の記録を返す', async () => {
    const { service, sessions, cancel } = setup({ replies: { codex: () => 'hang' } });
    const { origin, sent } = makeOrigin();
    await service.startFromTool(origin, { topic: '議題' });
    await settle();
    expect(sessions[1]?.session.prompts).toHaveLength(1);
    cancel.abort();
    await settle();
    expect(sessions[1]?.session.interrupted).toBe(1);
    expect(sessions.map((s) => s.session.prompts.length)).toEqual([1, 1]);
    expect(sent[0]).toContain('終了の理由: 取り消された');
  });
});

describe('使えないプロバイダーの置き換え', () => {
  it('CLIが見つからない参加者は、もう片方の会話に置き換えて記録に残す', async () => {
    const { service, sessions } = setup({ usable: ['claude'] });
    const { origin, sent } = makeOrigin();
    await service.startFromTool(origin, { topic: '議題' });
    await settle();
    expect(sessions.map((s) => [s.provider, s.session.input.config.model])).toEqual([
      ['claude', 'fable'],
      ['claude', 'fable'],
    ]);
    expect(part(sent[0] ?? '', '置き換え')).toContain('参加者2');
  });

  it('どちらのCLIも無ければ確認も出さずに断る', async () => {
    const { service, confirm } = setup({ usable: [] });
    const result = await service.startFromTool(makeOrigin().origin, { topic: '議題' });
    expect(result).toMatchObject({ accepted: false });
    expect(confirm).not.toHaveBeenCalled();
  });

  const brokenCodex: [string, Setup][] = [
    ['会話を開けない', { openFails: (input) => input.config.model === 'gpt-6.3-astra' }],
    ['最初の発言が失敗する', { replies: { codex: () => 'fail' } }],
  ];
  it.each(brokenCodex)(
    '%s参加者は1回だけ置き換え、同じ指示文でやり直す',
    async (_name, options) => {
      const { service, sessions } = setup(options);
      const { origin, sent } = makeOrigin();
      await service.startFromTool(origin, { topic: '議題' });
      await settle();
      const claude = sessions.filter((s) => s.provider === 'claude');
      expect(claude).toHaveLength(2);
      expect(claude[1]?.session.prompts[0]).toContain('参加者2');
      expect(part(sent[0] ?? '', '使った組')).not.toContain('astra');
      expect(part(sent[0] ?? '', '置き換え')).toContain('astra');
    },
  );

  it('両方のプロバイダーが失敗しても、置き換えを繰り返さない', async () => {
    const { service, sessions } = setup({
      replies: { claude: () => 'fail', codex: () => 'fail' },
    });
    const { origin, sent } = makeOrigin();
    await service.startFromTool(origin, { topic: '議題' });
    await settle();
    // 1人目: claude → codex（失敗）、2人目: codex（置き換え先のclaudeは失敗済み）
    expect(sessions.map((s) => s.provider)).toEqual(['claude', 'codex', 'codex']);
    expect(sent[0]).toContain('終了の理由: 参加者が全員離脱した');
  });

  it('2回目以降の発言の失敗は置き換えない', async () => {
    const { service, sessions } = setup({
      replies: { codex: (p, turn) => (turn === 1 ? usualReply('codex')(p) : 'fail') },
    });
    const { origin, sent } = makeOrigin();
    await service.startFromTool(origin, { topic: '議題' });
    await settle();
    expect(sessions).toHaveLength(2);
    expect(part(sent[0] ?? '', '離脱')).toContain('参加者2');
  });

  it('最初の発言の期限切れは置き換えない', async () => {
    const { service, sessions } = setup({ replies: { codex: () => 'hang' } });
    const { origin, sent } = makeOrigin();
    await service.startFromTool(origin, { topic: '議題' });
    await vi.advanceTimersByTimeAsync(601_000);
    expect(sessions).toHaveLength(2);
    expect(part(sent[0] ?? '', '離脱')).toContain('600秒');
  });

  it('置き換え先のモデルは置き換え先の参加者の値、使えないeffortは置き換え先で使える値にする', () => {
    const claude = { provider: 'claude', model: 'fable', effort: 'max' } as const;
    const codex = { provider: 'codex', model: 'gpt-x', effort: 'ultra' } as const;
    const usable = new Set<Provider>(['claude', 'codex']);
    expect(substituteMember(codex, [claude, codex], [], usable)).toEqual({
      provider: 'claude',
      model: 'fable',
      effort: 'high',
    });
    expect(substituteMember(claude, [claude, codex], [], usable)).toEqual({
      provider: 'codex',
      model: 'gpt-x',
      effort: 'max',
    });
    // 2件ともCodexの設定でClaude Codeへ置き換えるときは、既定の組の値を使う
    expect(substituteMember(codex, [codex, codex], [claude], usable)?.model).toBe('fable');
  });
});

describe('会話を開く処理の期限と取消（Issue #2881）', () => {
  /** 開かないままの会話。後から開かせるか、失敗させる。 */
  function stalled(hangs: (input: TaskSessionInput) => boolean) {
    const pending: { open: () => void; fail: () => void }[] = [];
    const openLate: Setup['openLate'] = (input, open) => {
      if (!hangs(input)) return undefined;
      return new Promise<TaskSession>((resolve, reject) => {
        pending.push({
          open: () => resolve(open()),
          fail: () => reject(new Error('遅れて届いた失敗')),
        });
      });
    };
    return { pending, openLate };
  }

  /** 既定の`turnTimeoutSeconds`。 */
  const DEADLINE_MS = 600_000;
  const isFirst = (input: TaskSessionInput): boolean => input.config.model === 'fable';

  it('期限を過ぎても開かなければ置き換えて続け、後から開いた会話には何も送らない', async () => {
    const { pending, openLate } = stalled(isFirst);
    const { service, sessions } = setup({ openLate });
    const { origin, sent } = makeOrigin();
    await service.startFromTool(origin, { topic: '議題' });
    await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1);
    expect(sessions).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);

    expect(sessions.map((s) => s.provider)).toEqual(['codex', 'codex']);
    expect(sent).toHaveLength(1);
    expect(part(sent[0] ?? '', '合意した結論')).toContain('論点甲');
    expect(sent[0]).toContain('600秒以内に開かなかった');

    pending[0]?.open();
    await settle();
    expect(sessions[2]?.provider).toBe('claude');
    expect(sessions[2]?.session.prompts).toEqual([]);
    expect((await service.startFromTool(origin, { topic: '次' })).accepted).toBe(true);
  });

  it('置き換え先も開かなければ失敗で終わり、次の議論を始められる', async () => {
    const { pending, openLate } = stalled(() => true);
    const { service, sessions } = setup({ openLate });
    const { origin, sent } = makeOrigin();
    await service.startFromTool(origin, { topic: '議題' });
    // 1人目の元の組と置き換え先、続いて2人目（両CLIが失敗済みなので置き換えない）の3回
    await vi.advanceTimersByTimeAsync(3 * DEADLINE_MS + 1000);

    expect(pending).toHaveLength(3);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('600秒以内に開かなかった');
    expect(part(sent[0] ?? '', '合意した結論')).not.toContain('論点甲');
    // 遅れて届く失敗は、未処理の例外にしない（未処理ならvitestが失敗にする）
    for (const wait of pending) wait.fail();
    await settle();
    expect(sessions).toHaveLength(0);
    expect((await service.startFromTool(origin, { topic: '次' })).accepted).toBe(true);
  });

  it('開くのを待つ間の取消で議論が終わり、次の議論を始められる', async () => {
    const { pending, openLate } = stalled(isFirst);
    const { service, sessions, cancel } = setup({ openLate });
    const { origin, sent } = makeOrigin();
    await service.startFromTool(origin, { topic: '議題' });
    await settle();
    expect(pending).toHaveLength(1);
    cancel.abort();
    await settle();

    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('取り消');
    expect(pending).toHaveLength(1);
    pending[0]?.open();
    await settle();
    expect(sessions.flatMap((s) => s.session.prompts)).toEqual([]);
    expect((await service.startFromTool(origin, { topic: '次' })).accepted).toBe(true);
  });
});

describe('開始の確認と制限', () => {
  it('断られたら始めず、次の依頼は受け付ける', async () => {
    const { service, sessions, confirm } = setup();
    confirm.mockResolvedValueOnce(false);
    const { origin } = makeOrigin();
    expect(await service.startFromTool(origin, { topic: '議題' })).toMatchObject({
      accepted: false,
    });
    expect(sessions).toHaveLength(0);
    expect((await service.startFromTool(origin, { topic: '議題' })).accepted).toBe(true);
  });

  it('確認が10分で済まなければ始めず、後から承諾されても動かない', async () => {
    let answer: (value: boolean) => void = () => undefined;
    const { service, sessions } = setup({
      ui: {
        // 実際のモーダルと同じく、期限が来ても閉じられない確認
        confirm: () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      },
    });
    const pending = service.startFromTool(makeOrigin().origin, { topic: '議題' });
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    answer(true);
    expect(await pending).toEqual({ accepted: false, reason: expect.stringContaining('10分') });
    await settle();
    expect(sessions).toHaveLength(0);
  });

  it('確認中に会話が閉じたら始めない', async () => {
    const { service, sessions } = setup({
      ui: {
        confirm: (_detail, _who, signal) =>
          new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve(false));
          }),
      },
    });
    const { origin } = makeOrigin();
    const pending = service.startFromTool(origin, { topic: '議題' });
    service.originClosed(origin.key);
    expect(await pending).toEqual({ accepted: false, reason: expect.stringContaining('閉じ') });
    expect(sessions).toHaveLength(0);
  });

  it('確認の画面に、伏せ字にした議題・補足・組・最大の送信数を出す', async () => {
    const { service, confirm } = setup();
    await service.startFromTool(makeOrigin().origin, {
      topic: '議題hunter2',
      context: '補足の文',
      roundLimit: 2,
    });
    const detail = confirm.mock.calls[0]?.[0] ?? '';
    expect(detail).not.toContain('hunter2');
    for (const text of ['補足の文', 'fable', 'gpt-6.3-astra', '6回', '/workspace/a']) {
      expect(detail).toContain(text);
    }
  });

  it('同時に進められる議論は1件だけ。終われば次を始められる', async () => {
    const { service } = setup();
    const first = makeOrigin();
    const second = makeOrigin();
    await service.startFromTool(first.origin, { topic: '議題' });
    expect((await service.startFromTool(second.origin, { topic: '別' })).accepted).toBe(false);
    await settle();
    expect((await service.startFromTool(second.origin, { topic: '別' })).accepted).toBe(true);
  });

  it.each([
    [{ topic: '  ' }, false],
    [{ topic: 'あ'.repeat(4000), context: 'い'.repeat(4000) }, true],
    [{ topic: 'あ'.repeat(4001) }, false],
    [{ topic: '議題', context: 'い'.repeat(4001) }, false],
    [{ topic: '議題', roundLimit: 1 }, false],
    [{ topic: '議題', roundLimit: 2 }, true],
    [{ topic: '議題', roundLimit: 4 }, false],
  ])('入力の範囲を確かめる（%#）', async (request, accepted) => {
    const { service } = setup();
    const result = await service.startFromTool(makeOrigin().origin, request);
    expect(result.accepted).toBe(accepted);
  });

  it('信頼していないワークスペースでは始めない', async () => {
    const { service, confirm } = setup({ deps: { isTrusted: () => false } });
    const result = await service.startFromTool(makeOrigin().origin, { topic: '議題' });
    expect(result.accepted).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('ボタンは入力の確定だけで始まり、やめたら何も開かない', async () => {
    const askTopic = vi.fn<DebateUi['askTopic']>();
    const { service, sessions, confirm } = setup({ ui: { askTopic } });
    const { origin, sent } = makeOrigin();
    askTopic.mockResolvedValueOnce(undefined);
    await service.startFromButton(origin, '書きかけ');
    expect(askTopic.mock.calls[0]?.[0]).toBe('書きかけ');
    expect(sessions).toHaveLength(0);
    askTopic.mockResolvedValueOnce({ topic: '議題', tier: 'deep' });
    await service.startFromButton(origin, '');
    await settle();
    expect(confirm).not.toHaveBeenCalled();
    expect(sessions[0]?.session.input.config.model).toBe('opus');
    expect(sent).toHaveLength(1);
  });

  it('議題を入力する間に会話が閉じたら始めず、次の議論は始められる', async () => {
    const closing = makeOrigin();
    const askTopic = vi.fn<DebateUi['askTopic']>(() => {
      closing.state.open = false;
      return Promise.resolve({ topic: '議題', tier: 'top' });
    });
    const { service, sessions, notices } = setup({ ui: { askTopic } });
    await service.startFromButton(closing.origin, '');
    await settle();
    expect(sessions).toHaveLength(0);
    expect(notices.join()).toContain('閉じられた');
    expect(await service.startFromTool(makeOrigin().origin, { topic: '議題' })).toMatchObject({
      accepted: true,
    });
  });

  it('確認中に拡張機能が終了したら始めない', async () => {
    const { service, sessions } = setup({
      ui: {
        confirm: (_detail, _who, signal) =>
          new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve(true));
          }),
      },
    });
    const pending = service.startFromTool(makeOrigin().origin, { topic: '議題' });
    service.dispose();
    expect(await pending).toMatchObject({ accepted: false });
    await settle();
    expect(sessions).toHaveLength(0);
  });

  it('進行中に拡張機能が終了したら、実行中のターンを止めて何も送らない', async () => {
    const { service, sessions, documents } = setup({ replies: { claude: () => 'hang' } });
    const { origin, sent } = makeOrigin();
    await service.startFromTool(origin, { topic: '議題' });
    await settle();
    service.dispose();
    await settle();
    expect(sessions[0]?.session.interrupted).toBe(1);
    expect(sent).toEqual([]);
    expect(documents).toEqual([]);
  });
});

describe('設定の読み取り', () => {
  it.each([
    [{}, true],
    [{ maxRounds: 1 }, false],
    [{ maxRounds: 2 }, true],
    [{ maxRounds: 5 }, true],
    [{ maxRounds: 6 }, false],
    [{ maxRounds: 2.5 }, false],
    [{ turnTimeoutSeconds: 59 }, false],
    [{ turnTimeoutSeconds: 60 }, true],
    [{ turnTimeoutSeconds: 1800 }, true],
    [{ turnTimeoutSeconds: 1801 }, false],
    [{ participants: [{ provider: 'claude', model: 'opus', effort: 'high' }] }, false],
    [{ participants: 'claude' }, false],
  ])('%j → 受け付けるか: %s', (raw, ok) => {
    expect(parseDebateSettings(raw).ok).toBe(ok);
  });

  it.each([
    [{ provider: 'antigravity', model: 'x', effort: 'high' }, false],
    [{ provider: 'claude', model: '--settings', effort: 'high' }, false],
    [{ provider: 'claude', model: '', effort: 'high' }, false],
    [{ provider: 'claude', model: 'opus', effort: 'ultra' }, false],
    [{ provider: 'codex', model: 'gpt-x', effort: 'ultra' }, true],
    [null, false],
  ])('参加者 %j → 受け付けるか: %s', (member, ok) => {
    const other = { provider: 'codex', model: 'gpt-x', effort: 'high' };
    expect(parseDebateSettings({ participants: [other, member] }).ok).toBe(ok);
  });
});

describe('読み取り専用の会話', () => {
  async function open(reply: (prompt: string, turn: number) => Reply, provider: Provider) {
    const fakes: FakeSession[] = [];
    const host: TaskSessionHost = {
      openTaskSession: (input) => {
        const fake = new FakeSession(input, reply);
        fakes.push(fake);
        return Promise.resolve(fake.asTaskSession());
      },
    };
    const input = { provider, model: 'm', effort: 'high', cwd: '/w', title: '題', openTab: true };
    const session = await openReadOnlySession(host, input, log);
    const [fake] = fakes;
    if (fake === undefined) throw new Error('会話が開かれていない');
    return { session, fake };
  }

  it('Web検索だけを通し、拒否した操作を数える', async () => {
    const { session, fake } = await open(() => '答え', 'claude');
    const decide = async (tool: string): Promise<unknown> =>
      fake.approval?.({} as never, { tool_name: tool });
    expect(await decide('WebSearch')).toMatchObject({ kind: 'auto', decision: 'accept' });
    expect(session.deniedCount()).toBe(0);
    for (const tool of ['Bash', 'Write', 'WebFetch', 'websearch', 'mcp__x__WebSearch']) {
      expect(await decide(tool)).toMatchObject({ kind: 'auto', decision: 'decline' });
    }
    expect(session.deniedCount()).toBe(5);
  });

  it('読み取り専用の設定で開き、MCPサーバー・skill・自動引き継ぎを使わない', async () => {
    const { fake } = await open(() => '答え', 'codex');
    expect(fake.input).toMatchObject({
      researchOnly: true,
      disableMcpServers: true,
      disableSkills: true,
      disableAutoHandoff: true,
    });
  });

  it('利用者が直接送った発言への応答が終わるまで、次の問いを送らない', async () => {
    const { session, fake } = await open(() => '問いの答え', 'claude');
    fake.notify(true);
    const asked = session.ask('問い', { timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(5000);
    fake.notify(false, ['送信待ち']);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fake.prompts).toEqual([]);
    // 利用者への応答の完了は、問いの答えにならない
    fake.finish('done', '利用者への答え');
    await vi.advanceTimersByTimeAsync(1000);
    expect(await asked).toEqual({ ok: true, text: '問いの答え' });
    expect(fake.prompts).toEqual(['問い']);
  });

  it('CLIが落ちて送信待ちの発言が残った会話は、期限を待たずに失敗とする', async () => {
    const { session, fake } = await open(() => '答え', 'claude');
    fake.notify(true, ['送信待ち']);
    const asked = session.ask('問い', { timeoutMs: 600_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    fake.notify(false, ['送信待ち']);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await asked).toMatchObject({ ok: false, kind: 'failed' });
    expect(fake.prompts).toEqual([]);
  });

  it('応答が終わらなければ期限切れ、待つ間に取り消されたか閉じられたら問いを送らない', async () => {
    const { session, fake } = await open(() => '答え', 'claude');
    fake.notify(true);
    const late = session.ask('問い', { timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await late).toMatchObject({ ok: false, kind: 'timeout' });

    const abort = new AbortController();
    const cancelled = session.ask('問い', { timeoutMs: 60_000, signal: abort.signal });
    abort.abort();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await cancelled).toMatchObject({ ok: false, kind: 'cancelled' });

    const closed = session.ask('問い', { timeoutMs: 60_000 });
    fake.disposed = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(await closed).toMatchObject({ ok: false, kind: 'failed' });
    expect(fake.prompts).toEqual([]);
  });

  it('期限切れの後に遅れて届いた完了を、次の問いの答えにしない', async () => {
    const { session, fake } = await open(() => 'hang', 'claude');
    const first = session.ask('1つ目', { timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await first).toMatchObject({ ok: false, kind: 'timeout' });
    const second = session.ask('2つ目', { timeoutMs: 1000 });
    fake.finish('maxReached', '1つ目への遅い答え');
    expect(await second).toMatchObject({ ok: false, kind: 'failed' });
    expect(fake.prompts).toEqual(['1つ目']);
  });

  it.each<[string, Reply]>([
    ['途中で止められたターン', { stop: 'interrupted' }],
    ['会話を閉じて止まったターン', { stop: 'manual' }],
    ['失敗したターン', 'fail'],
    ['本文が空のターン', ' '],
  ])('%sは答えとして扱わない', async (_name, reply) => {
    const { session } = await open(() => reply, 'claude');
    const pending = session.ask('問い', { timeoutMs: 1000 });
    await settle();
    expect(await pending).toMatchObject({ ok: false, kind: 'failed' });
  });
});
