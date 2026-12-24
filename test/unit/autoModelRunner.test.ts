import { describe, expect, it, vi } from 'vitest';
import { initialChatState, type ChatState } from '../../src/appserver/chatState';
import { AUTO_MODEL_HISTORY_MAX, AutoModelStore } from '../../src/autoModelStore';
import { AutoModelRunner, type AutoModelHost } from '../../src/view/autoModelRunner';

const price = (model: string, unit: number) => ({
  model,
  currency: 'USD',
  effectiveFrom: '2026-01-01',
  input: unit,
  output: unit,
});

/** 難しい作業の分類。段は`tierFor`が決める。 */
const HARD_TASK = JSON.stringify({
  task_type: 'planning',
  difficulty: 2,
  scope: 2,
  ambiguity: 2,
  risk: 2,
  autonomy: 2,
  confidence: 0.9,
  reasons: ['理由'],
});

async function setup(store = new AutoModelStore()) {
  const fake = {
    model: 'light-1',
    state: { ...initialChatState, threadId: 't1' } as ChatState,
    switched: [] as string[],
    prices: [price('light-1', 1), price('heavy-1', 5)],
    refusal: undefined as string | undefined,
    isFixed: false,
    onClassify: (): void => undefined,
    /** Reflexモードがオフか。 */
    isReflexOff: false,
    /** 分類の応答。`undefined`なら時間切れ。 */
    answer: HARD_TASK as string | undefined,
    /** 切り替えの応答を待つ間に起きること。 */
    onSwitching: (): void | Promise<unknown> => undefined,
    classified: 0,
    stops: [] as string[],
    notes: [] as string[],
    undoError: undefined as Error | undefined,
  };
  const host: AutoModelHost = {
    provider: 'claude',
    sessionId: () => 't1',
    currentModel: () => fake.model,
    state: () => fake.state,
    isModelFixed: () => fake.isFixed,
    switchModel: async (model) => {
      if (fake.refusal !== undefined) throw new Error(fake.refusal);
      const before = fake.model;
      fake.model = model;
      fake.switched.push(model);
      await fake.onSwitching();
      return () => {
        if (fake.undoError !== undefined) return Promise.reject(fake.undoError);
        fake.model = before;
        return Promise.resolve();
      };
    },
    note: (text) => void fake.notes.push(text),
    stopped: (text) => void fake.stops.push(text),
    warn: () => undefined,
    usedPercent: () => undefined,
    prices: () => fake.prices,
    today: () => '2026-12-20',
    classifier: (signal) =>
      fake.isReflexOff
        ? 'disabled'
        : {
            provider: 'claude',
            conversationInference: 'cloud',
            executable: 'claude',
            signal,
            run: () => {
              fake.classified += 1;
              fake.onClassify();
              return Promise.resolve(
                fake.answer === undefined
                  ? { ok: false, reason: 'timeout' }
                  : { ok: true, text: fake.answer },
              );
            },
          },
  };
  const runner = new AutoModelRunner(host, store);
  expect(await runner.enable('light-1', 'heavy-1', 1)).toBeUndefined();
  let count = 0;
  // 同じ文面は分類の結果が再利用されうるため、毎回変える
  const prepare = (text = `設計を見直す${count++}`, signal = new AbortController().signal) =>
    runner.prepare(text, 0, signal);
  return { fake, runner, prepare };
}

describe('AutoModelRunner（Issue #2426）', () => {
  it('送ったときも止めたときも、履歴を足した後に知らせる（Issue #2761）', async () => {
    const store = new AutoModelStore();
    const { fake, prepare } = await setup(store);
    const seen: (string | undefined)[] = [];
    store.onDidChange = () => void seen.push(store.get('claude', 't1')?.history[0]?.kind);
    expect(store.lastRecordedAt('claude', 't1')).toBeUndefined();

    const sent = await prepare();
    if (sent.kind === 'send') await sent.onSent('sent');
    await vi.waitFor(() => expect(seen).toEqual(['use']));
    expect(store.lastRecordedAt('claude', 't1')).toBeTypeOf('number');

    fake.prices = [];
    expect((await prepare()).kind).toBe('stop');
    await vi.waitFor(() => expect(seen).toEqual(['use', 'stop']));
  });

  it('解除を保存できなくても選び直さず、もう一度解除すると保存する', async () => {
    const store = new AutoModelStore();
    const { fake, runner, prepare } = await setup(store);
    vi.spyOn(store, 'disable').mockRejectedValueOnce(new Error('書けない'));
    expect(await runner.disable('手動')).toContain('書けない');
    expect((await prepare()).kind).toBe('send');
    expect(fake.classified).toBe(0);
    expect(runner.session()?.settings).toBeDefined();

    expect(await runner.disable('手動')).toBeUndefined();
    expect(runner.session()).toMatchObject({ history: [{ kind: 'off', reason: '手動' }] });
    expect(runner.session()?.settings).toBeUndefined();
  });

  it('単価の分からないモデルとローカルの会話では有効にできない', async () => {
    const { fake, runner } = await setup();
    expect(await runner.enable('light-1', 'unknown-9', 1)).toContain('unknown-9');
    fake.isFixed = true;
    expect(await runner.enable('light-1', 'heavy-1', 1)).toContain('ローカル');
  });

  it('重い作業では重い作業用へ切り替え、送れたときだけ履歴に残す', async () => {
    const { fake, runner, prepare } = await setup();
    const prepared = await prepare();
    expect(fake.model).toBe('heavy-1');
    expect(runner.session()?.history).toEqual([]);
    if (prepared.kind === 'send') await prepared.onSent('sent');
    expect(runner.session()?.history[0]).toMatchObject({ kind: 'use', model: 'heavy-1' });
  });

  it('送れなかったときは元のモデルへ戻し、履歴に残さない', async () => {
    const { fake, runner, prepare } = await setup();
    const prepared = await prepare();
    if (prepared.kind === 'send') await prepared.onFailed();
    expect(fake.model).toBe('light-1');
    expect(runner.session()?.history).toEqual([]);
  });

  it('切り替えを待つ間に別の送信が始まったら、元のモデルへ戻し、解除も記録もしない', async () => {
    const { fake, runner, prepare } = await setup();
    fake.onSwitching = () => void (fake.state = { ...fake.state, busy: true });
    const prepared = await prepare();
    expect(fake.switched).toEqual(['heavy-1']);
    expect(fake.model).toBe('light-1');
    if (prepared.kind === 'send') await prepared.onSent('queued');
    runner.observe({ ...fake.state, observedModel: { model: 'light-1', source: 'messageStart' } });
    expect(runner.session()).toMatchObject({ settings: { light: 'light-1' }, history: [] });
  });

  it('選んだ後に別の送信が始まって待ち行列へ入ったら、元のモデルへ戻し、解除も記録もしない', async () => {
    const { fake, runner, prepare } = await setup();
    const prepared = await prepare();
    expect(fake.model).toBe('heavy-1');
    fake.state = { ...fake.state, busy: true };
    if (prepared.kind === 'send') await prepared.onSent('queued');
    expect(fake.model).toBe('light-1');
    runner.observe({ ...fake.state, observedModel: { model: 'light-1', source: 'messageStart' } });
    expect(runner.session()).toMatchObject({ settings: { light: 'light-1' }, history: [] });
  });

  it('元のモデルへ戻せなくても、済んだ送信を失敗にしない', async () => {
    const { fake, prepare } = await setup();
    fake.undoError = new Error('戻せない');
    const prepared = await prepare();
    fake.state = { ...fake.state, busy: true };
    if (prepared.kind !== 'send') throw new Error('送れない');
    await expect(prepared.onSent('queued')).resolves.toBeUndefined();
    expect(fake.notes.at(-1)).toContain('戻せない');
  });

  it('CLIの休止を待つために待ち行列へ入ったときは、選んだモデルのまま記録する', async () => {
    const { fake, runner, prepare } = await setup();
    const prepared = await prepare();
    if (prepared.kind === 'send') await prepared.onSent('queued');
    expect(fake.model).toBe('heavy-1');
    expect(runner.session()?.history[0]).toMatchObject({ kind: 'use', model: 'heavy-1' });
  });

  it('切り替えを待つ間に利用者がモデルを変えたら、そのモデルのまま送り、選んだ記録を残さない', async () => {
    const { fake, runner, prepare } = await setup();
    fake.onSwitching = async () => {
      await runner.changedByHand('free-1');
      fake.model = 'free-1';
    };
    const prepared = await prepare();
    expect(prepared.kind).toBe('send');
    if (prepared.kind === 'send') await prepared.onSent('sent');
    expect(fake.model).toBe('free-1');
    expect(runner.session()?.history.map((h) => h.kind)).toEqual(['off']);
  });

  it('切り替えを待つ間に取り消したら、元のモデルへ戻して送らない', async () => {
    const { fake, prepare } = await setup();
    const cancel = new AbortController();
    fake.onSwitching = () => cancel.abort();
    expect((await prepare('設計を見直す（取り消し）', cancel.signal)).kind).toBe('stop');
    expect(fake.model).toBe('light-1');
  });

  it('切り替えを拒否されたら、元のモデルのまま送信を止める', async () => {
    const { fake, runner, prepare } = await setup();
    fake.refusal = '使えないモデル';
    expect((await prepare()).kind).toBe('stop');
    expect(fake.stops).toHaveLength(1);
    expect(fake.model).toBe('light-1');
    expect(runner.session()?.history[0]).toMatchObject({ kind: 'stop' });
  });

  it('有効にした後に単価が分からなくなったら、切り替えずに送信を止める', async () => {
    const { fake, prepare } = await setup();
    fake.prices = [price('light-1', 1)];
    expect((await prepare()).kind).toBe('stop');
    expect(fake.switched).toEqual([]);
  });

  it('分類が無効なときと失敗したときで、会話に出す理由を分ける', async () => {
    const { fake, prepare } = await setup();
    fake.isReflexOff = true;
    expect((await prepare()).kind).toBe('send');
    expect(fake.classified).toBe(0);
    expect(fake.notes.at(-1)).toContain('作業の分類が無効（Reflexモードがオフ）のため');

    fake.isReflexOff = false;
    for (const answer of [undefined, '読めない応答']) {
      fake.answer = answer;
      expect((await prepare()).kind).toBe('send');
      expect(fake.notes.at(-1)).toContain('作業の分類に失敗したため');
    }
    expect(fake.classified).toBe(2);
  });

  it('応答中は、分類も切り替えもせずに送る', async () => {
    const { fake, prepare } = await setup();
    fake.state = { ...fake.state, busy: true };
    expect((await prepare()).kind).toBe('send');
    expect(fake.classified).toBe(0);
    expect(fake.switched).toEqual([]);
  });

  it('分類を待つ間に応答が始まったら、動いているターンのモデルを変えない', async () => {
    const { fake, prepare } = await setup();
    fake.onClassify = () => {
      fake.state = { ...fake.state, busy: true };
    };
    expect((await prepare()).kind).toBe('send');
    expect(fake.classified).toBe(1);
    expect(fake.switched).toEqual([]);
  });

  it('分類を待つ間に手でモデルを変えたら、そのモデルのまま送る', async () => {
    const { fake, runner, prepare } = await setup();
    fake.onClassify = () => {
      void runner.changedByHand('other-1');
      fake.model = 'other-1';
    };
    expect((await prepare()).kind).toBe('send');
    expect(fake.model).toBe('other-1');
    expect(runner.isActive).toBe(false);
  });

  it('分類の途中で停止されたら送らず、切り替えもしない', async () => {
    const { fake, prepare } = await setup();
    const controller = new AbortController();
    fake.onClassify = () => controller.abort();
    expect((await prepare('停止する依頼', controller.signal)).kind).toBe('stop');
    expect(fake.stops).toEqual([]);
    expect(fake.switched).toEqual([]);
  });

  it('手でモデルを変えた後は、次の送信でも選び直さない', async () => {
    const { fake, runner, prepare } = await setup();
    await runner.changedByHand('other-1');
    fake.model = 'other-1';
    expect((await prepare()).kind).toBe('send');
    expect(fake.model).toBe('other-1');
    expect(runner.session()?.history[0]).toMatchObject({ kind: 'off' });
  });

  it('/modelの入力では解除し、切り替えずに送る', async () => {
    const { fake, runner, prepare } = await setup();
    expect((await prepare('/model other-1')).kind).toBe('send');
    expect(fake.switched).toEqual([]);
    expect(runner.isActive).toBe(false);
  });

  it('違うモデルで動いたら解除し、次の送信を1回だけ止める', async () => {
    const { fake, runner, prepare } = await setup();
    fake.state = { ...fake.state, observedModel: { model: 'light-1', source: 'messageStart' } };
    await prepare();
    // 前のターンの値が残っているだけの間は、違うとみなさない
    runner.observe(fake.state);
    expect(runner.session()?.settings).toBeDefined();
    runner.observe({ ...fake.state, observedModel: { model: 'light-1', source: 'messageStart' } });
    expect(runner.session()?.settings).toBeUndefined();
    expect((await prepare()).kind).toBe('stop');
    expect(fake.stops[0]).toContain('会話タブの入力欄へ戻しました');
    expect((await prepare()).kind).toBe('send');
  });

  it('起動時の値と、ターンが終わった後の値では解除しない', async () => {
    const { fake, runner, prepare } = await setup();
    await prepare();
    runner.observe({ ...fake.state, observedModel: { model: 'light-1', source: 'systemInit' } });
    runner.observe({ ...fake.state, turnCompletionSeq: fake.state.turnCompletionSeq + 1 });
    runner.observe({ ...fake.state, observedModel: { model: 'light-1', source: 'messageStart' } });
    expect(runner.session()?.settings).toBeDefined();
  });
});

describe('AutoModelStore（Issue #2426）', () => {
  it('履歴は新しい順に上限まで残し、解除しても消さない', async () => {
    const store = new AutoModelStore();
    const budget = { amount: 1, currency: 'USD' };
    await store.enable('codex', 's', { light: 'a', heavy: 'b', budget });
    for (let i = 0; i < AUTO_MODEL_HISTORY_MAX + 5; i++) {
      await store.record('codex', 's', { kind: 'stop', reason: `${i}` });
    }
    await store.disable('codex', 's', '手で変えた');
    const session = store.get('codex', 's');
    expect(session?.settings).toBeUndefined();
    expect(session?.history).toHaveLength(AUTO_MODEL_HISTORY_MAX);
    expect(session?.history[0]).toMatchObject({ kind: 'off', reason: '手で変えた' });
    expect(session?.history[1]?.reason).toBe(`${AUTO_MODEL_HISTORY_MAX + 4}`);
    expect(store.get('claude', 's')).toBeUndefined();
  });
});
