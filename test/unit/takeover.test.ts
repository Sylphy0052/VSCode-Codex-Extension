import { describe, expect, it, vi } from 'vitest';
import { initialChatState, type ChatItem, type ChatState } from '../../src/appserver/chatState';
import { TakeoverOwners, type TakeoverRef } from '../../src/takeover/owners';
import {
  draftSummary,
  maskSummary,
  MAX_FIELD_CHARS,
  parseSummary,
  sameSummary,
} from '../../src/takeover/summary';
import { Takeovers, type TakeoverDeps, type TakeoverSuccessor } from '../../src/takeover/transfer';
import type { SourceIdentity } from '../../src/verification/sourceIdentity';

const claude: TakeoverRef = { provider: 'claude', sessionId: 'a' };
const codex: TakeoverRef = { provider: 'codex', sessionId: 'b' };
/** 認証情報とみなされる形の、架空の文字列。 */
const TOKEN = ['ghp', 'A1b2'.repeat(9)].join('_');

const item = (kind: ChatItem['kind'], text: string) => ({ kind, text }) as ChatItem;
const storage = (saved?: unknown) => {
  const store = { value: saved };
  return {
    store,
    get: () => store.value,
    update: (value: unknown) => {
      store.value = structuredClone(value);
      return Promise.resolve();
    },
  };
};

describe('交代の担当の記録（Issue #2428）', () => {
  it('移した後は前任だけを断り、再起動しても続く', () => {
    const saved = storage();
    const owners = new TakeoverOwners(saved);
    expect(owners.hold(claude)).toBe(true);
    owners.receiving(codex);
    expect(owners.refusal(claude)).toBeDefined();
    expect(owners.refusal(codex)).toBeDefined();
    expect(owners.move(claude, codex)).toBe(true);
    expect(owners.move(claude, codex)).toBe(false);
    const restarted = new TakeoverOwners(saved);
    expect(restarted.state(claude)).toBe('moved');
    expect(restarted.peer(claude)).toEqual(codex);
    expect(restarted.refusal(codex)).toBeUndefined();
  });

  it('途中で再起動したら、前任を解放して後任を無効にする', () => {
    const saved = storage();
    const owners = new TakeoverOwners(saved);
    owners.hold(claude);
    owners.receiving(codex);
    const restarted = new TakeoverOwners(saved);
    expect(restarted.refusal(claude)).toBeUndefined();
    expect(restarted.state(codex)).toBe('void');
  });

  it.each([
    ['拒否', () => Promise.reject(new Error('保存できない'))],
    [
      '同期の例外',
      () => {
        throw new Error('保存できない');
      },
    ],
  ])(
    '保存の失敗（%s）は続いても1回だけ知らせ、このウィンドウでは断り続ける',
    async (_name, update) => {
      const onError = vi.fn();
      const owners = new TakeoverOwners({ get: () => undefined, update }, onError);
      owners.hold(claude);
      owners.receiving(codex);
      expect(owners.move(claude, codex)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(onError).toHaveBeenCalledTimes(1);
      expect(owners.refusal(claude)).toBeDefined();
    },
  );

  it('保存できた後にまた失敗したら、もう一度知らせる', async () => {
    const onError = vi.fn();
    let fails = true;
    const update = () => (fails ? Promise.reject(new Error('保存できない')) : Promise.resolve());
    const owners = new TakeoverOwners({ get: () => undefined, update }, onError);
    for (const next of [true, false, true]) {
      fails = next;
      owners.void(codex);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('交代を重ねても、担当を渡した古い会話の記録を捨てない', () => {
    const saved = storage();
    const owners = new TakeoverOwners(saved);
    for (let i = 0; i < 600; i += 1) {
      const from: TakeoverRef = { provider: 'claude', sessionId: `from-${String(i)}` };
      const to: TakeoverRef = { provider: 'codex', sessionId: `to-${String(i)}` };
      owners.hold(from);
      owners.receiving(to);
      owners.move(from, to);
    }
    const first: TakeoverRef = { provider: 'claude', sessionId: 'from-0' };
    expect(new TakeoverOwners(saved).refusal(first)).toBeDefined();
  });

  it('壊れた保存内容は読み飛ばし、読める記録は残す', () => {
    const rows = [
      null,
      ['x'],
      ['y', null],
      ['z', { state: 'other' }],
      ['codex:b', { state: 'void' }],
    ];
    expect(new TakeoverOwners(storage('x')).state(claude)).toBeUndefined();
    expect(new TakeoverOwners(storage(rows)).state(codex)).toBe('void');
  });
});

describe('交代の要約（Issue #2428）', () => {
  it('発言だけから下書きを作り、思考とツールの出力を入れない', () => {
    const summary = draftSummary(
      [
        item('userMessage', '最初の依頼'),
        item('reasoning', '秘密の思考'),
        item('commandExecution', 'ツールの出力'),
        item('agentMessage', '途中の報告'),
        item('userMessage', '次の指示'),
        item('agentMessage', '最後の報告'),
      ],
      ' M a.ts',
    );
    expect(summary).toEqual({
      goal: '最初の依頼',
      progress: '最後の報告',
      remaining: '直近の指示: 次の指示',
      changes: ' M a.ts'.trim(),
    });
  });

  it('認証情報を伏せ、長さを収める。もう一度通しても文面は変わらない', () => {
    const masked = maskSummary({
      goal: `鍵は ${TOKEN} です`,
      progress: 'あ'.repeat(MAX_FIELD_CHARS + 10),
      remaining: '',
      changes: '',
    });
    expect(masked.goal).not.toContain(TOKEN);
    expect(masked.progress.length).toBeLessThanOrEqual(MAX_FIELD_CHARS);
    expect(sameSummary(maskSummary(masked), masked)).toBe(true);
    expect(parseSummary(masked)).toEqual(masked);
  });

  it('欠けた項目・長すぎる項目・空の目的は受けない', () => {
    const ok = { goal: 'a', progress: '', remaining: '', changes: '' };
    expect(parseSummary(ok)).toEqual(ok);
    for (const bad of [
      null,
      { ...ok, changes: 1 },
      { ...ok, goal: ' ' },
      { ...ok, progress: 'a'.repeat(MAX_FIELD_CHARS + 1) },
    ])
      expect(() => parseSummary(bad)).toThrow();
  });
});

describe('交代の進行（Issue #2428）', () => {
  const summary = { goal: '目的', progress: '進捗', remaining: '残り', changes: 'なし' };

  function setup(over: Partial<TakeoverDeps> = {}) {
    const owners = new TakeoverOwners(storage());
    const identity = {
      repoId: 'r',
      worktreeId: 'w',
      head: 'h1',
      dirtyStateId: 'd1',
    } as unknown as SourceIdentity;
    const world = { identity, blocked: undefined as string | undefined, stopped: true };
    let state: ChatState | undefined = initialChatState;
    const set = (patch: Partial<ChatState> | undefined) => {
      state = patch && { ...(state ?? initialChatState), ...patch };
    };
    const sent: string[] = [];
    const events: string[] = [];
    const notices: string[] = [];
    const successor: TakeoverSuccessor = {
      ref: codex,
      deliver: async (text) => {
        sent.push(text);
        set({ busy: true });
      },
      state: () => state,
      prepare: async () => void events.push('prepare'),
      activate: () =>
        void events.push(`activate:${owners.state(claude)}:${String(owners.state(codex))}`),
      stop: vi.fn(async () => world.stopped),
    };
    const deps: TakeoverDeps = {
      owners,
      source: () => ({
        cwd: '/w',
        items: () => [item('userMessage', '依頼')],
        blocked: () => world.blocked,
      }),
      open: async (_provider, _cwd, onRef) => {
        onRef(codex);
        return successor;
      },
      isOpen: () => true,
      capture: async () => world.identity,
      changes: async () => '',
      notify: (outcome) => void notices.push(outcome),
      log: { info: () => undefined, warn: () => undefined },
      pollMs: 1,
      timeoutMs: 2000,
      ...over,
    };
    const takeovers = new Takeovers(deps);
    /** 後任の応答を終わらせる。`accept`なら受領の行を付ける。 */
    const answer = (accept: boolean, extra: ChatItem[] = []) => {
      const line = sent[0]?.split('\n').at(-1) ?? '';
      set({
        busy: false,
        turnCompletionSeq: 1,
        items: [...extra, item('agentMessage', accept ? `理解した\n${line}` : '理解した')],
      });
    };
    const start = async () => {
      const draft = await takeovers.draft(claude);
      const started = takeovers.transfer(claude, draft.id, 'codex', summary);
      if (!('done' in started)) throw new Error('始まっていない');
      return started.done;
    };
    const begin = async () => {
      const draft = await takeovers.draft(claude);
      const started = takeovers.transfer(claude, draft.id, 'codex', summary);
      if (!('done' in started)) throw new Error('始まっていない');
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      return started;
    };
    return {
      answer,
      begin,
      events,
      notices,
      owners,
      sent,
      set,
      start,
      successor,
      takeovers,
      world,
    };
  }

  /** 失敗の後、前任が担当のまま続けられること。 */
  const expectReturned = (t: ReturnType<typeof setup>, reason: string) => {
    expect(t.takeovers.status(claude)).toMatchObject({
      state: 'idle',
      outcome: expect.stringContaining(reason),
    });
    expect(t.owners.refusal(claude)).toBeUndefined();
    expect(t.owners.state(codex)).toBe('void');
    expect(t.events.some((e) => e.startsWith('activate'))).toBe(false);
  };

  it('受領と版を確かめてから担当を移し、その後で編集を許す', async () => {
    const t = setup();
    const { done } = await t.begin();
    expect(t.owners.state(claude)).toBe('held');
    expect(t.owners.state(codex)).toBe('receiving');
    expect(t.takeovers.status(claude).state).toBe('running');
    for (const text of Object.values(summary)) expect(t.sent[0]).toContain(text);
    expect(t.sent[0]).not.toContain('依頼');
    t.answer(true);
    await done;
    expect(t.events).toEqual(['prepare', 'activate:moved:undefined']);
    expect(t.takeovers.status(claude).state).toBe('moved');
    expect(t.notices).toEqual([expect.stringContaining('Codexへ交代しました')]);
    expect(t.successor.stop).not.toHaveBeenCalled();
  });

  it('受領の前にhookの差し戻しや別のセッションからの連絡が届いても、担当を移す', async () => {
    const t = setup();
    const { done } = await t.begin();
    t.answer(true, [item('hookFeedback', '根拠を添えて'), item('peerMessage', '進めて')]);
    await done;
    expect(t.takeovers.status(claude).state).toBe('moved');
  });

  it.each([
    ['受領の行が無い', (t: ReturnType<typeof setup>) => t.answer(false), '受領を返しませんでした'],
    [
      '受領と一緒にツールを動かした',
      (t: ReturnType<typeof setup>) => t.answer(true, [item('commandExecution', 'ls')]),
      'ツール',
    ],
    [
      '応答の遅延中にHEADが変わった',
      (t: ReturnType<typeof setup>) => {
        t.world.identity = { ...t.world.identity, head: 'h2' } as SourceIdentity;
        t.answer(true);
      },
      '変わっている',
    ],
    [
      '応答の遅延中に未コミットの変更が変わった',
      (t: ReturnType<typeof setup>) => {
        t.world.identity = { ...t.world.identity, dirtyStateId: 'd2' } as SourceIdentity;
        t.answer(true);
      },
      '変わっている',
    ],
    ['後任が閉じた', (t: ReturnType<typeof setup>) => t.set(undefined), '閉じられました'],
    [
      '応答が失敗した',
      (t: ReturnType<typeof setup>) => t.set({ busy: false, turnFailed: true }),
      '失敗しました',
    ],
    [
      '取り消した',
      (t: ReturnType<typeof setup>) => expect(t.takeovers.cancel(claude)).toBe(true),
      '取り消しました',
    ],
  ])('%sなら後任を止めて前任へ戻す', async (_name, act, reason) => {
    const t = setup();
    const { done } = await t.begin();
    act(t);
    await done;
    expectReturned(t, reason);
    expect(t.notices).toEqual([expect.stringContaining(reason)]);
    expect(t.successor.stop).toHaveBeenCalledTimes(1);
  });

  it('受領を待つ時間が過ぎたら前任へ戻す', async () => {
    const t = setup({ timeoutMs: 5 });
    await t.start();
    expectReturned(t, '時間が過ぎました');
  });

  it('後任が止まるまで、前任を解放しない', async () => {
    const t = setup();
    const { done } = await t.begin();
    const during: unknown[] = [];
    vi.mocked(t.successor.stop).mockImplementation(async () => {
      during.push(t.owners.refusal(claude), t.owners.refusal(codex));
      await Promise.resolve();
      during.push(t.owners.refusal(claude), t.owners.refusal(codex));
      return true;
    });
    t.answer(false);
    await done;
    expect(during).toHaveLength(4);
    expect(during.every((reason) => reason !== undefined)).toBe(true);
    expectReturned(t, '受領を返しませんでした');
  });

  it('開く途中の例外でも、IDの決まった後任を無効にして前任へ戻す', async () => {
    const t = setup({
      open: async (_provider, _cwd, onRef) => {
        onRef(codex);
        throw new Error('開く途中で失敗');
      },
    });
    await t.start();
    expectReturned(t, '開く途中で失敗');
  });

  it('本文を送れなければ、後任を止めて前任へ戻す', async () => {
    const t = setup();
    t.successor.deliver = () => Promise.reject(new Error('送れない'));
    await t.start();
    expectReturned(t, '送れない');
    expect(t.successor.stop).toHaveBeenCalledTimes(1);
  });

  it('停止の処理が例外を投げたら、止まったとみなさず両方を止めておく', async () => {
    const t = setup();
    const { done } = await t.begin();
    vi.mocked(t.successor.stop).mockRejectedValueOnce(new Error('止められない'));
    t.answer(false);
    await done;
    expect(t.takeovers.status(claude).state).toBe('unconfirmed');
    expect(t.owners.refusal(claude)).toBeDefined();
    expect(await t.takeovers.recheck(claude)).toBe(true);
    expectReturned(t, '');
  });

  it.each([
    [
      '版が変わった',
      (t: ReturnType<typeof setup>) => {
        t.world.identity = { ...t.world.identity, head: 'h2' } as SourceIdentity;
      },
      '変わっているため',
    ],
    ['取り消された', (t: ReturnType<typeof setup>) => t.takeovers.cancel(claude), '取り消しました'],
  ])('受領の後、編集を許す準備の間に%sら担当を移さない', async (_name, act, reason) => {
    const t = setup();
    t.successor.prepare = async () => void act(t);
    const { done } = await t.begin();
    t.answer(true);
    await done;
    expectReturned(t, reason);
  });

  it('後任を開けなければ前任へ戻す', async () => {
    const t = setup({ open: async () => undefined });
    await t.start();
    expect(t.owners.refusal(claude)).toBeUndefined();
    expect(t.takeovers.status(claude).outcome).toContain('開けませんでした');
  });

  it('後任の停止を確かめられない間は両方を止め、確かめ直せたら前任へ戻す', async () => {
    const t = setup();
    const { done } = await t.begin();
    t.world.stopped = false;
    t.answer(false);
    await done;
    expect(t.takeovers.status(claude).state).toBe('unconfirmed');
    expect(t.owners.refusal(claude)).toBeDefined();
    expect(t.owners.refusal(codex)).toBeDefined();
    expect(t.takeovers.cancel(claude)).toBe(false);
    expect(await t.takeovers.recheck(claude)).toBe(false);
    expect(t.owners.refusal(claude)).toBeDefined();
    t.world.stopped = true;
    expect(await t.takeovers.recheck(claude)).toBe(true);
    expectReturned(t, '停止を確かめました');
    expect(t.notices.at(-1)).toContain('停止を確かめました');
  });

  it('伏せ字で文面が変わるときは始めず、直した文面の承認を求める', async () => {
    const t = setup();
    const draft = await t.takeovers.draft(claude);
    const result = t.takeovers.transfer(claude, draft.id, 'codex', { ...summary, goal: TOKEN });
    if (!('review' in result)) throw new Error('始まってしまった');
    expect(result.review.summary.goal).not.toContain(TOKEN);
    expect(t.owners.state(claude)).toBeUndefined();
    expect(t.takeovers.transfer(claude, draft.id, 'codex', result.review.summary)).toHaveProperty(
      'done',
    );
  });

  it('使えない前任・古い下書き・同じCLI・二重の開始を断る', async () => {
    const t = setup();
    t.world.blocked = '応答中です';
    await expect(t.takeovers.draft(claude)).rejects.toThrow('応答中です');
    t.world.blocked = undefined;
    const draft = await t.takeovers.draft(claude);
    const transfer = (id: string, to: 'claude' | 'codex' = 'codex') =>
      t.takeovers.transfer(claude, id, to, summary);
    expect(() => transfer('old')).toThrow('古くなっています');
    expect(() => transfer(draft.id, 'claude')).toThrow('同じCLI');
    t.world.blocked = '応答中です';
    expect(() => transfer(draft.id)).toThrow('応答中です');
    t.world.blocked = undefined;
    const other: TakeoverRef = { provider: 'claude', sessionId: 'c' };
    const second = await t.takeovers.draft(other);
    transfer(draft.id);
    expect(() => transfer(draft.id)).toThrow('古くなっています');
    expect(() => t.takeovers.transfer(other, second.id, 'codex', summary)).toThrow('別の会話');
  });

  it('Gitで版を確かめられないフォルダーでは下書きを作らない', async () => {
    for (const capture of [
      async () => undefined,
      async () => ({ worktreeId: 'w' }) as unknown as SourceIdentity,
    ])
      await expect(setup({ capture }).takeovers.draft(claude)).rejects.toThrow('Git');
  });

  it('担当を戻せるのは、交代先を閉じ、その先の交代も戻した後だけ', async () => {
    let open = true;
    const t = setup({ isOpen: () => open });
    const { done } = await t.begin();
    t.answer(true);
    await done;
    expect(() => t.takeovers.release(claude)).toThrow('開いています');
    open = false;
    const third: TakeoverRef = { provider: 'claude', sessionId: 'c' };
    t.owners.hold(codex);
    t.owners.receiving(third);
    t.owners.move(codex, third);
    expect(() => t.takeovers.release(claude)).toThrow('さらに別の会話');
    t.takeovers.release(codex);
    t.takeovers.release(claude);
    expect(t.notices.at(-1)).toContain('戻しました');
    expect(t.owners.refusal(claude)).toBeUndefined();
    expect(t.owners.state(codex)).toBe('void');
    expect(() => t.takeovers.release(claude)).toThrow('戻す担当がありません');
  });
});
