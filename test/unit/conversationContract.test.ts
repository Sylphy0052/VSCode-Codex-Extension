import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationEvent } from '../../src/provider/conversation';
import type { SessionProvider } from '../../src/orchestrator/sessionBridge';
import { openRig, settle, type Change, type Rig } from '../helpers/conversationContractRig';

/**
 * 接続の契約テスト（Issue #2442）: 共通の操作と通知の対応が、3つのCLIで一致する。
 *
 * 同じ出来事の列を3つの偽のCLIから流し、実物の接続処理と画面側を通した結果を比べる。
 * 期待値は`docs/conversation-operations.md`と各CLIの文書から決める。CLIごとの差は、
 * 文書にあるものだけを`DIFFERENCES`へ書く。
 */

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  lowStorageWarning: vi.fn<() => Promise<string | undefined>>(),
}));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: mocks.spawn,
}));
// agyの導入の有無で結果を変えない
vi.mock('../../src/antigravity/acp', async (original) => ({
  ...(await original<typeof import('../../src/antigravity/acp')>()),
  executable: () => 'agy',
}));
// 端末の空きで結果を変えない
vi.mock('../../src/antigravity/storageSpace', () => ({
  lowStorageWarning: mocks.lowStorageWarning,
}));

const PROVIDERS: SessionProvider[] = ['claude', 'codex', 'antigravity'];

const DIFFERENCES: Record<
  SessionProvider,
  {
    /** 本文を断片ごとに通知する。Claude Codeは最終応答だけ（docs/claude-conversation.md「送信」）。 */
    streamsText: boolean;
    /**
     * 質問への回答を扱う。Claude Codeの許可と回答は通常タブで行い、質問も承認として届く
     * （docs/claude-conversation.md「拒否」と、表の下の説明）。
     */
    answersHere: boolean;
    /**
     * 共通画面の中断と購読解除で、待たせている承認へ取り消しを返す（各CLIの文書の「中断」と
     * 「購読解除」）。Claude Codeは返さない。購読を解除しても通常タブで待ち続け、再開すると
     * 新しい承認IDで届く（docs/claude-conversation.md「購読解除」）。
     */
    cancelsApprovals: boolean;
  }
> = {
  claude: { streamsText: false, answersHere: false, cancelsApprovals: false },
  codex: { streamsText: true, answersHere: true, cancelsApprovals: true },
  antigravity: { streamsText: true, answersHere: true, cancelsApprovals: true },
};

afterEach(() => {
  mocks.spawn.mockReset();
  mocks.lowStorageWarning.mockReset();
});

/** 開始まで済ませる。 */
async function started(provider: SessionProvider): Promise<Rig> {
  const rig = await openRig(provider, mocks.spawn);
  await rig.act('start');
  expect(rig.view()).toMatchObject({ subscribed: true, failure: undefined, completed: 'start' });
  return rig;
}

/** 指示を1件送り、応答中にする。 */
async function sending(provider: SessionProvider): Promise<Rig> {
  const rig = await started(provider);
  await rig.act('send', { text: '依頼' });
  expect(rig.view()).toMatchObject({ running: true, failure: undefined, completed: 'send' });
  return rig;
}

/** CLIごとに違うIDを、出てきた順の記号（T1・R1）へ直す。 */
function trace(events: readonly ConversationEvent[]): object[] {
  const names = new Map<string, string>();
  const name = (prefix: 'T' | 'R', id: string): string => {
    const known = names.get(prefix + id);
    if (known) return known;
    const count = [...names.values()].filter((value) => value.startsWith(prefix)).length;
    names.set(prefix + id, `${prefix}${count + 1}`);
    return `${prefix}${count + 1}`;
  };
  return events.map((event) => {
    switch (event.kind) {
      case 'output':
        return { kind: event.kind, turn: name('T', event.turnId), text: event.text };
      case 'turnEnded':
        return { kind: event.kind, turn: name('T', event.turnId) };
      case 'approval':
        return { kind: event.kind, request: name('R', event.approvalId) };
      case 'question':
        return {
          kind: event.kind,
          turn: name('T', event.turnId),
          request: name('R', String(event.prompt.requestId)),
        };
      case 'resolved':
        return { kind: event.kind, request: name('R', event.pendingRequestId) };
      case 'warning':
        return { kind: event.kind, text: event.text };
    }
  });
}

/**
 * 通知は、確定した対象と1つの購読を持つ。版は前の通知より大きく、ターンの通知の版は、
 * そのターンを始めた送信の応答の版より大きい。
 */
function expectConsistent({ events, turns, view }: Rig): void {
  const target = view().entries[0]?.target;
  expect(new Set(events.map((event) => event.subscriptionId)).size).toBeLessThanOrEqual(1);
  events.forEach((event, i) => {
    expect(event.target).toEqual(target);
    expect(event.revision).toBeGreaterThan(events[i - 1]?.revision ?? 0);
    if (!('turnId' in event)) return;
    const sent = turns.find(({ turnId }) => turnId === event.turnId);
    expect(event.revision).toBeGreaterThan(sent?.revision ?? Infinity);
  });
}

/** 最後に出た承認のID。 */
function lastApproval({ events }: Rig): string {
  const event = events.filter(({ kind }) => kind === 'approval').at(-1);
  if (event?.kind !== 'approval') throw new Error('承認の通知がありません');
  return event.approvalId;
}

const stale = { ok: false, reason: 'stale', recovery: 'reload' };

describe.each(PROVIDERS)('接続の契約: %s', (provider) => {
  const { streamsText, answersHere, cancelsApprovals } = DIFFERENCES[provider];

  it('開始で一時IDが確定IDに変わり、購読が付く', async () => {
    const rig = await openRig(provider, mocks.spawn);
    const before = rig.view().entries[0];
    expect(rig.view().subscribed).toBe(false);

    await rig.act('start');

    const after = rig.view().entries[0];
    expect(rig.view()).toMatchObject({ subscribed: true, running: false, failure: undefined });
    expect(after?.target.sessionId).not.toBe(before?.target.sessionId);
    expect(after?.target).toEqual({ ...before?.target, sessionId: after?.target.sessionId });
    expect(after?.revision).toBe(1);
    expect(rig.cli.prompts).toEqual([]);
  });

  it('送信した指示の本文と終了が、同じターンの通知として届く', async () => {
    const rig = await sending(provider);
    rig.cli.text('こん');
    rig.cli.text('にちは');
    await settle();
    rig.cli.endTurn();
    await settle();

    expect(rig.cli.prompts).toEqual(['依頼']);
    expect(trace(rig.events)).toEqual([
      ...(streamsText ? ['こん', 'にちは'] : ['こんにちは']).map((text) => ({
        kind: 'output',
        turn: 'T1',
        text,
      })),
      { kind: 'turnEnded', turn: 'T1' },
    ]);
    expectConsistent(rig);
    expect(rig.view()).toMatchObject({ output: 'こんにちは', running: false });

    // 終わった後は、次の指示を別のターンとして送れる
    await rig.act('send', { text: '次' });
    rig.cli.text('はい');
    rig.cli.endTurn();
    await settle();
    expect(rig.cli.prompts).toEqual(['依頼', '次']);
    expect(trace(rig.events).slice(-2)).toEqual([
      { kind: 'output', turn: 'T2', text: 'はい' },
      { kind: 'turnEnded', turn: 'T2' },
    ]);
  });

  it('応答中の追加送信と空白だけの送信は、CLIへ渡さない', async () => {
    const rig = await started(provider);
    expect(await rig.direct('send', { text: ' \n' })).toMatchObject({ ok: false });
    expect(rig.cli.prompts).toEqual([]);

    await rig.act('send', { text: '依頼' });
    expect(await rig.direct('send', { text: '追加' })).toMatchObject(stale);
    expect(rig.cli.prompts).toEqual(['依頼']);
  });

  it('承認を拒否すると、CLIへ拒否が1回だけ届く', async () => {
    const rig = await sending(provider);
    rig.cli.askApproval('a1');
    rig.cli.askApproval('a1');
    await settle();
    expect(trace(rig.events)).toEqual([{ kind: 'approval', request: 'R1' }]);
    expect(rig.view().approval).toBe(true);
    const approvalId = lastApproval(rig);

    await rig.act('reject', { pendingRequestId: approvalId });
    expect(rig.view()).toMatchObject({ approval: false, running: true, completed: 'reject' });
    expect(await rig.direct('reject', { approvalId })).toMatchObject(stale);
    expect(rig.cli.replies).toEqual([{ key: 'a1', answer: 'reject' }]);
    // 自分で拒否した分には、解決の通知を重ねて出さない
    expect(trace(rig.events)).toEqual([{ kind: 'approval', request: 'R1' }]);

    rig.cli.endTurn();
    await settle();
    expect(rig.view().running).toBe(false);
    expectConsistent(rig);
  });

  it('承認が2件並んだら、古い方から1件ずつ拒否する', async () => {
    const rig = await sending(provider);
    rig.cli.askApproval('a1');
    rig.cli.askApproval('a2');
    await settle();
    // Claude Codeの画面は承認IDを持たず、対象はホストが選ぶ
    await rig.act('reject', { pendingRequestId: rig.view().approvalId });
    expect(rig.view().approval).toBe(true);
    await rig.act('reject', { pendingRequestId: rig.view().approvalId });
    expect(rig.view().approval).toBe(false);
    expect(rig.cli.replies).toEqual([
      { key: 'a1', answer: 'reject' },
      { key: 'a2', answer: 'reject' },
    ]);
    expectConsistent(rig);
  });

  it('承認が2件並び、新しい方だけが別の画面で解決したら、古い方を拒否できる', async () => {
    const rig = await sending(provider);
    rig.cli.askApproval('a1');
    rig.cli.askApproval('a2');
    await settle();
    rig.cli.resolveElsewhere('a2');
    await settle();
    expect(trace(rig.events)).toEqual([
      { kind: 'approval', request: 'R1' },
      { kind: 'approval', request: 'R2' },
      { kind: 'resolved', request: 'R2' },
    ]);
    expect(rig.view()).toMatchObject({ approval: true, failure: undefined });

    await rig.act('reject', { pendingRequestId: rig.view().approvalId });
    expect(rig.view()).toMatchObject({ approval: false, failure: undefined, completed: 'reject' });
    // この画面からの拒否は、待っているa1へ1回だけ届く。解決済みのa2へは届かない
    const rejected = [{ key: 'a1', answer: 'reject' }];
    expect(rig.cli.replies.filter(({ key }) => key === 'a1')).toEqual(rejected);
    expect(rig.cli.replies.filter(({ answer }) => answer === 'reject')).toEqual(rejected);
    expectConsistent(rig);
  });

  it('質問は、この画面で答えられるCLIだけ回答欄を出し、選んだ答えを1回返す', async () => {
    const rig = await sending(provider);
    rig.cli.askQuestion('q');
    await settle();
    const submission = { action: 'submit', values: { q1: ['英語'] } };

    if (!answersHere) {
      expect(trace(rig.events)).toEqual([{ kind: 'approval', request: 'R1' }]);
      expect(
        await rig.direct('answerPrompt', { pendingRequestId: lastApproval(rig), submission }),
      ).toMatchObject({ ok: false, reason: 'unsupported', recovery: 'checkCapabilities' });
      expect(rig.cli.replies).toEqual([]);
      return;
    }

    expect(trace(rig.events)).toEqual([{ kind: 'question', turn: 'T1', request: 'R1' }]);
    const [pendingRequestId = ''] = rig.view().pendingIds;
    expect((await rig.inspect(pendingRequestId)).question).toBeDefined();
    await rig.act('answerPrompt', { pendingRequestId, submission });
    expect(rig.view()).toMatchObject({ pendingIds: [], completed: 'answerPrompt', running: true });
    expect(await rig.direct('answerPrompt', { pendingRequestId, submission })).toMatchObject(stale);
    expect(rig.cli.replies).toEqual([{ key: 'q', answer: { choice: '英語' } }]);
    expectConsistent(rig);
  });

  it('別の画面で解決した承認には、もう応答しない', async () => {
    const rig = await sending(provider);
    rig.cli.askApproval('a1');
    await settle();
    const approvalId = lastApproval(rig);

    rig.cli.resolveElsewhere('a1');
    await settle();
    expect(trace(rig.events)).toEqual([
      { kind: 'approval', request: 'R1' },
      { kind: 'resolved', request: 'R1' },
    ]);
    expect(rig.view()).toMatchObject({ approval: false, pendingIds: [], failure: undefined });
    // 別の画面の決着でCLIへ届く応答は1件まで。この画面からの拒否は混ざらない
    const settled = [...rig.cli.replies];
    expect(settled.length).toBeLessThanOrEqual(1);
    expect(settled.filter(({ answer }) => answer === 'reject')).toEqual([]);
    expect(await rig.direct('reject', { approvalId })).toMatchObject(stale);
    expect(rig.cli.replies).toEqual(settled);

    rig.cli.endTurn();
    await settle();
    expect(rig.view()).toMatchObject({ approval: false, running: false });
  });

  it('別の画面で答えた質問は、この画面からも消える', async () => {
    const rig = await sending(provider);
    rig.cli.askQuestion('q');
    await settle();
    rig.cli.resolveElsewhere('q');
    await settle();
    expect(trace(rig.events).slice(1)).toEqual([{ kind: 'resolved', request: 'R1' }]);
    expect(rig.view()).toMatchObject({ approval: false, pendingIds: [], running: true });
    expectConsistent(rig);
  });

  it('中断すると、保留中の承認と、遅れて届いた本文と承認を画面へ出さない', async () => {
    const rig = await sending(provider);
    rig.cli.askApproval('a1');
    await settle();
    const approvalId = lastApproval(rig);
    const turnId = rig.turns.at(-1)?.turnId;

    await rig.act('interrupt');
    expect(rig.cli.interrupts()).toBe(1);
    expect(rig.view()).toMatchObject({
      running: false,
      approval: false,
      failure: undefined,
      completed: 'interrupt',
    });
    const { output } = rig.view();
    rig.events.length = 0;

    rig.cli.text('遅れた本文');
    rig.cli.askApproval('late');
    await settle();
    expect(rig.view().approval).toBe(false);
    rig.cli.endInterruptedTurn();
    await settle();
    // 止めたターンの終了は、版を合わせるために1回だけ届いてよい。本文と承認は届かない
    expect(rig.events.filter(({ kind }) => kind !== 'turnEnded')).toEqual([]);
    expect(rig.events.length).toBeLessThanOrEqual(1);
    expect(rig.view()).toMatchObject({ running: false, approval: false, output });
    expect(await rig.direct('interrupt', { turnId })).toMatchObject(stale);
    expect(await rig.direct('reject', { approvalId })).toMatchObject(stale);
    expect(rig.cli.interrupts()).toBe(1);
    expect(rig.cli.replies.filter(({ key }) => key === 'a1')).toEqual(
      cancelsApprovals ? [{ key: 'a1', answer: 'cancel' }] : [],
    );
    // 遅れた承認への返し方は文書に無い。許可だけは返さない
    expect(rig.cli.replies.filter(({ answer }) => answer === 'accept')).toEqual([]);

    // 止めた後の指示は、新しいターンとして最後まで届く
    await rig.act('send', { text: '次' });
    rig.cli.text('新しい本文');
    rig.cli.endTurn();
    await settle();
    expect(rig.view()).toMatchObject({ running: false, output: `${output}新しい本文` });
  });

  it('購読を解除しても会話は残り、再開すると新しい購読で続きを送れる', async () => {
    const rig = await sending(provider);
    rig.cli.text('一');
    rig.cli.endTurn();
    await settle();
    const { sessionId } = rig.view().entries[0]?.target ?? {};
    const [first] = rig.events;

    await rig.act('unsubscribe');
    expect(rig.view()).toMatchObject({ subscribed: false, failure: undefined });
    expect(rig.cli.interrupts()).toBe(0);

    await rig.act('resume');
    expect(rig.view()).toMatchObject({ subscribed: true, failure: undefined });
    expect(rig.view().entries[0]?.target.sessionId).toBe(sessionId);
    expect(mocks.spawn).toHaveBeenCalledOnce();
    rig.events.length = 0;

    await rig.act('send', { text: '続き' });
    rig.cli.text('二');
    rig.cli.endTurn();
    await settle();
    expect(rig.cli.prompts).toEqual(['依頼', '続き']);
    expect(rig.view().output).toBe('二');
    expectConsistent(rig);
    expect(rig.events[0]?.subscriptionId).not.toBe(first?.subscriptionId);
  });

  it('購読し直すと、前の承認IDでは拒否できず、待っている承認は新しいIDで届く', async () => {
    const rig = await sending(provider);
    rig.cli.askApproval('a1');
    await settle();
    const approvalId = lastApproval(rig);
    const cancelled = cancelsApprovals ? [{ key: 'a1', answer: 'cancel' }] : [];

    await rig.act('unsubscribe');
    expect(rig.cli.replies).toEqual(cancelled);
    await rig.act('resume');
    expect(rig.view()).toMatchObject({
      subscribed: true,
      failure: undefined,
      approval: !cancelsApprovals,
    });
    expect(await rig.direct('reject', { approvalId })).toMatchObject(stale);
    expect(rig.cli.replies).toEqual(cancelled);
    if (cancelsApprovals) {
      // 取り消した承認を、再開で出し直さない
      expect(rig.events.filter(({ kind }) => kind === 'approval')).toHaveLength(1);
      return;
    }

    expect(lastApproval(rig)).not.toBe(approvalId);
    await rig.act('reject', { pendingRequestId: rig.view().approvalId });
    expect(rig.view()).toMatchObject({ approval: false, failure: undefined, completed: 'reject' });
    expect(rig.cli.replies).toEqual([{ key: 'a1', answer: 'reject' }]);
  });

  it('対象・版・ターン・購読・承認のどれかが違う要求は、CLIへ何も送らず断る', async () => {
    const rig = await sending(provider);
    rig.cli.askApproval('a1');
    await settle();
    const turnId = rig.turns.at(-1)?.turnId;
    const other =
      (fields: object): Change =>
      (request) => ({ ...request, target: { ...request.target, ...fields } });

    for (const change of [
      other({ sessionId: 'other' }),
      other({ generation: 99 }),
      other({ windowId: 'other' }),
      other({ rootId: 'other' }),
      other({ environmentId: 'other' }),
      other({ accountRef: 'other' }),
    ])
      expect(await rig.direct('interrupt', { turnId }, change)).toMatchObject(stale);
    expect(
      await rig.direct('interrupt', { turnId }, (request) => ({
        ...request,
        expectedRevision: request.expectedRevision - 1,
      })),
    ).toMatchObject(stale);
    expect(await rig.direct('interrupt', { turnId: 'other' })).toMatchObject(stale);
    expect(await rig.direct('unsubscribe', { subscriptionId: 'other' })).toMatchObject(stale);
    expect(await rig.direct('reject', { approvalId: 'other' })).toMatchObject(stale);

    expect(rig.cli.interrupts()).toBe(0);
    expect(rig.cli.replies).toEqual([]);
    expect(rig.view()).toMatchObject({ running: true, approval: true, subscribed: true });
  });

  it('応答の途中でCLIが終わると、登録が消え、その後の操作は何も送らない', async () => {
    const rig = await sending(provider);
    rig.cli.askApproval('a1');
    await settle();
    const approvalId = lastApproval(rig);
    const { sessionId } = rig.view().entries[0]?.target ?? {};

    rig.cli.exit();
    await settle();
    expect(rig.view()).toMatchObject({ selected: undefined, subscribed: false, running: false });
    expect(rig.view().failure).toBeDefined();
    expect(rig.view().entries.map(({ target }) => target.sessionId)).not.toContain(sessionId);

    expect(await rig.direct('reject', { approvalId })).toMatchObject({ ok: false });
    expect(await rig.direct('send', { text: '次' })).toMatchObject({ ok: false });
    expect(rig.cli.prompts).toEqual(['依頼']);
    expect(rig.cli.replies).toEqual([]);
  });
});

// 通常タブと同じプロセスを使うのはClaude Codeだけ（docs/claude-conversation.md）
describe('接続の契約: Claude Codeの通常タブとの共有', () => {
  async function shared(): Promise<Rig & { tab: NonNullable<Rig['cli']['otherTab']> }> {
    const rig = await started('claude');
    if (!rig.cli.otherTab) throw new Error('通常タブの操作がありません');
    return { ...rig, tab: rig.cli.otherTab };
  }

  it('共通画面から送ったターンを通常タブで中断すると、保留中の承認も消える', async () => {
    const rig = await shared();
    await rig.act('send', { text: '依頼' });
    rig.cli.askApproval('a1');
    await settle();
    expect(rig.view()).toMatchObject({ approval: true, running: true });

    rig.tab.interrupt();
    await settle();
    rig.cli.endInterruptedTurn();
    await settle();
    expect(rig.view()).toMatchObject({ approval: false, running: false, failure: undefined });
    expectConsistent(rig);
  });

  it('通常タブから始めたターンの承認は、通常タブで中断すると消え、次の承認を拒否できる', async () => {
    const rig = await shared();
    rig.tab.send('通常タブから');
    await settle();
    rig.cli.askApproval('a1');
    await settle();
    expect(rig.view().approval).toBe(true);

    rig.tab.interrupt();
    await settle();
    rig.cli.endInterruptedTurn();
    await settle();
    expect(rig.view()).toMatchObject({ approval: false, failure: undefined });

    rig.tab.send('もう一度');
    await settle();
    rig.cli.askApproval('a2');
    await settle();
    await rig.act('reject');
    expect(rig.view()).toMatchObject({ approval: false, failure: undefined, completed: 'reject' });
    expect(rig.cli.replies).toEqual([{ key: 'a2', answer: 'reject' }]);
    expectConsistent(rig);
  });

  it('共通画面で中断した後に、通常タブから始めたターンの承認も拒否できる', async () => {
    const rig = await shared();
    await rig.act('send', { text: '依頼' });
    await rig.act('interrupt');
    rig.cli.endInterruptedTurn();
    await settle();

    rig.tab.send('通常タブから');
    await settle();
    rig.cli.askApproval('a1');
    await settle();
    expect(rig.view()).toMatchObject({ approval: true, failure: undefined });
    await rig.act('reject');
    expect(rig.view()).toMatchObject({ approval: false, failure: undefined, completed: 'reject' });
    expect(rig.cli.replies).toEqual([{ key: 'a1', answer: 'reject' }]);
    expectConsistent(rig);
  });

  it('購読を解除している間に通常タブで決着した承認は、再開しても出ない', async () => {
    const rig = await shared();
    await rig.act('send', { text: '依頼' });
    rig.cli.askApproval('a1');
    await settle();
    await rig.act('unsubscribe');
    rig.cli.resolveElsewhere('a1');
    await settle();

    await rig.act('resume');
    expect(rig.view()).toMatchObject({ subscribed: true, approval: false, failure: undefined });
    expect(rig.events.filter(({ kind }) => kind === 'approval')).toHaveLength(1);
    expect(rig.cli.replies).toEqual([{ key: 'a1', answer: 'accept' }]);
  });

  it('通知を画面へ渡せなくても、残りの承認を外し、終わったプロセスの登録を消す', async () => {
    const rig = await shared();
    rig.tab.send('通常タブから');
    await settle();
    rig.cli.askApproval('a1');
    rig.cli.askApproval('a2');
    await settle();
    const { sessionId } = rig.view().entries[0]?.target ?? {};

    rig.failNextEvent();
    rig.cli.exit();
    await settle();
    expect(trace(rig.events)).toEqual([
      { kind: 'approval', request: 'R1' },
      { kind: 'approval', request: 'R2' },
      { kind: 'resolved', request: 'R1' },
      { kind: 'resolved', request: 'R2' },
    ]);
    expect(rig.reportedFailures()).toBe(1);
    expect(rig.view().entries.map(({ target }) => target.sessionId)).not.toContain(sessionId);
  });

  it('共通画面から送ったターンでも、通知を渡せないまま終わったプロセスの登録を消す', async () => {
    const rig = await shared();
    await rig.act('send', { text: '依頼' });
    const { sessionId } = rig.view().entries[0]?.target ?? {};

    rig.failNextEvent();
    rig.cli.exit();
    await settle();
    expect(trace(rig.events)).toEqual([{ kind: 'turnEnded', turn: 'T1' }]);
    expect(rig.reportedFailures()).toBe(1);
    expect(rig.view().entries.map(({ target }) => target.sessionId)).not.toContain(sessionId);
  });

  it('本文の通知を画面へ渡せなくても、ターンの終了は届き、次の指示を送れる', async () => {
    const rig = await shared();
    await rig.act('send', { text: '依頼' });
    rig.cli.text('本文');
    rig.failNextEvent();
    rig.cli.endTurn();
    await settle();
    expect(trace(rig.events)).toEqual([
      { kind: 'output', turn: 'T1', text: '本文' },
      { kind: 'turnEnded', turn: 'T1' },
    ]);
    expect(rig.reportedFailures()).toBe(1);
    expect(rig.view()).toMatchObject({ running: false, failure: undefined });

    await rig.act('send', { text: '次' });
    expect(rig.view()).toMatchObject({ running: true, failure: undefined, completed: 'send' });
    expect(rig.cli.prompts).toEqual(['依頼', '次']);
  });
});

// Claude Codeは1プロセスに1会話なので、別の会話の行は同じstdoutに届かない
describe.each(['codex', 'antigravity'] as const)('接続の契約: %sの別会話の通知', (provider) => {
  it('別の会話の本文を、この会話へ出さない', async () => {
    const rig = await sending(provider);
    rig.cli.text('別の会話', 'other');
    rig.cli.text('この会話');
    await settle();
    expect(trace(rig.events)).toEqual([{ kind: 'output', turn: 'T1', text: 'この会話' }]);
    expect(rig.view().output).toBe('この会話');
  });
});

// 会話を保存するagyは、保存に失敗しても成功として応答を返す（Issue #2850、#2856）
describe('接続の契約: Antigravityの会話の保存先の空き', () => {
  const LOW = '空きがほとんどありません';
  const isStorageLow = (low: boolean): void => {
    mocks.lowStorageWarning.mockResolvedValue(low ? LOW : undefined);
  };
  const warningsOf = (rig: Rig): object[] =>
    trace(rig.events.filter(({ kind }) => kind === 'warning'));

  it('空きがほとんど無ければ、送信は止めずに警告を1回知らせ、応答の後も出し続ける', async () => {
    isStorageLow(true);
    const rig = await started('antigravity');
    expect(rig.view().warning).toBeUndefined();

    await rig.act('send', { text: '依頼' });
    await settle();
    expect(rig.cli.prompts).toEqual(['依頼']);
    expect(rig.view()).toMatchObject({ running: true, failure: undefined, warning: LOW });

    rig.cli.text('本文');
    rig.cli.endTurn();
    await settle();
    expect(rig.view()).toMatchObject({ running: false, output: '本文', warning: LOW });
    expect(warningsOf(rig)).toEqual([{ kind: 'warning', text: LOW }]);
    expectConsistent(rig);
  });

  it('応答の途中で空きが無くなったら、応答の後に出し、空きが戻った後の送信で消す', async () => {
    const rig = await sending('antigravity');
    await settle();
    expect(rig.view().warning).toBeUndefined();

    isStorageLow(true);
    rig.cli.endTurn();
    await settle();
    expect(rig.view()).toMatchObject({ running: false, warning: LOW });

    isStorageLow(false);
    await rig.act('send', { text: '次' });
    await settle();
    expect(rig.view()).toMatchObject({ running: true, failure: undefined });
    expect(rig.view().warning).toBeUndefined();
    expect(rig.cli.prompts).toEqual(['依頼', '次']);
  });

  it('遅れて届いた古い測定の結果で、新しい結果を上書きしない', async () => {
    let finishFirst: (text: string | undefined) => void = () => undefined;
    mocks.lowStorageWarning.mockReturnValueOnce(
      new Promise((resolve) => {
        finishFirst = resolve;
      }),
    );
    const rig = await sending('antigravity');
    isStorageLow(true);
    rig.cli.endTurn();
    await settle();
    finishFirst(undefined);
    await settle();
    expect(rig.view().warning).toBe(LOW);
    expect(warningsOf(rig)).toEqual([{ kind: 'warning', text: LOW }]);
  });

  it('購読を解除しても警告は残り、その間に終わった応答の分は再開で測る', async () => {
    const rig = await sending('antigravity');
    await rig.act('unsubscribe');
    isStorageLow(true);
    rig.cli.endTurn();
    await settle();
    expect(rig.view().warning).toBeUndefined();

    await rig.act('resume');
    await settle();
    expect(rig.view()).toMatchObject({ subscribed: true, failure: undefined, warning: LOW });
    await rig.act('unsubscribe');
    expect(rig.view()).toMatchObject({ subscribed: false, warning: LOW });
  });

  it.each(['claude', 'codex'] as const)('%sでは空きを測らず、警告も出さない', async (provider) => {
    isStorageLow(true);
    const rig = await sending(provider);
    rig.cli.endTurn();
    await settle();
    expect(mocks.lowStorageWarning).not.toHaveBeenCalled();
    expect(rig.view().warning).toBeUndefined();
  });
});
