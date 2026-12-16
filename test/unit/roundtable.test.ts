import { describe, expect, it } from 'vitest';
import {
  parseRoundtableRequest,
  parseStatement,
  parseSummary,
  plannedSends,
  runRoundtable,
  StatementLedger,
  type AskResult,
  type Participant,
  type RoundtableRequest,
} from '../../src/roundtable/roundtable';

const participants: Participant[] = [
  { id: 'c', provider: 'claude', label: 'Claude Code', share: 'statements' },
  { id: 'x', provider: 'codex', label: 'Codex', share: 'summary' },
  { id: 'a', provider: 'antigravity', label: 'Antigravity', share: 'statements' },
];

function request(overrides: Partial<RoundtableRequest> = {}): RoundtableRequest {
  return {
    discussionId: 'd1',
    topic: '設定の既定値をどうするか',
    participants,
    chair: 'rotate',
    roundLimit: 3,
    sendLimit: 60,
    ...overrides,
  };
}

const summary = (done = false, extra = '') =>
  `論点: 既定値\n合意: 既定は無効にする\n異論: Codexは有効を推す\n未決: 移行の時期\n${extra}終了: ${done ? 'はい' : 'いいえ'}`;

type Call = { id: string; role: 'chair' | 'member'; prompt: string };

function port(answer: (call: Call, index: number) => AskResult | Promise<AskResult>) {
  const calls: Call[] = [];
  return {
    calls,
    port: {
      ask: async (p: Participant, prompt: string) => {
        const call: Call = {
          id: p.id,
          role: prompt.includes('進行役「') ? 'chair' : 'member',
          prompt,
        };
        calls.push(call);
        return answer(call, calls.length - 1);
      },
    },
  };
}

const member = (stance: string) => ({ ok: true as const, text: `立場: ${stance}\n理由です` });

describe('runRoundtable', () => {
  it('進行役を周ごとに交代し、周回の上限で止め、反論を最終記録に残す', async () => {
    const { calls, port: p } = port((call) =>
      call.role === 'chair'
        ? { ok: true, text: summary() }
        : member(call.id === 'x' ? '反論' : '賛成'),
    );
    const record = await runRoundtable(request(), p, { signal: new AbortController().signal });
    expect(record.endedBy).toBe('roundLimit');
    expect(record.summaries.map((s) => s.chair)).toEqual(['c', 'x', 'a']);
    expect(calls.filter((c) => c.role === 'chair').map((c) => c.id)).toEqual(['c', 'x', 'a']);
    expect(record.sends.used).toBe(plannedSends(request()));
    expect(record.dissents.some((d) => d.from === 'x')).toBe(true);
    expect(record.agreements[0]).toMatchObject({ supporters: ['c', 'a'], objectors: ['x'] });
    expect(record.openQuestions).toContain('移行の時期');
  });

  it('各CLIが固定の進行役も務められ、進行役が終了と答えたら閉じる', async () => {
    for (const chair of ['c', 'x', 'a']) {
      const { calls, port: p } = port((call) =>
        call.role === 'chair' ? { ok: true, text: summary(true) } : member('提案'),
      );
      const record = await runRoundtable(request({ chair }), p, {
        signal: new AbortController().signal,
      });
      expect(record.endedBy).toBe('chair');
      expect(record.summaries).toHaveLength(1);
      expect(calls.filter((c) => c.role === 'chair').map((c) => c.id)).toEqual([chair]);
    }
  });

  it('離脱した参加者を賛成に数えず、以後の周回へ送らない', async () => {
    const { calls, port: p } = port((call) => {
      if (call.role === 'chair') return { ok: true, text: summary() };
      if (call.id === 'a') return { ok: false, reason: 'timeout' };
      return member('賛成');
    });
    const record = await runRoundtable(request({ chair: 'c', roundLimit: 2 }), p, {
      signal: new AbortController().signal,
    });
    expect(calls.filter((c) => c.id === 'a')).toHaveLength(1);
    expect(record.left).toEqual([{ id: 'a', round: 1, reason: 'timeout' }]);
    for (const agreement of record.agreements) {
      expect(agreement.supporters).not.toContain('a');
      expect(agreement.absent).toContain('a');
    }
    expect(record.openQuestions.some((q) => q.includes('Antigravityは第1周で離脱'))).toBe(true);
  });

  it('送信回数の上限を超えて送らず、未送信の発言を取り消して閉じる', async () => {
    const { calls, port: p } = port((call) =>
      call.role === 'chair' ? { ok: true, text: summary() } : member('賛成'),
    );
    const record = await runRoundtable(request({ sendLimit: 5 }), p, {
      signal: new AbortController().signal,
    });
    expect(calls).toHaveLength(5);
    expect(record.sends).toEqual({ used: 5, limit: 5 });
    expect(record.endedBy).toBe('sendLimit');
  });

  it('失敗した送信も回数に数え、払い戻さない', async () => {
    const { calls, port: p } = port(() => ({ ok: false, reason: 'failed' }));
    const record = await runRoundtable(request({ sendLimit: 2 }), p, {
      signal: new AbortController().signal,
    });
    expect(calls).toHaveLength(2);
    expect(record.sends.used).toBe(2);
  });

  it('取り消したら応答を採らず、次の送信をしない', async () => {
    const controller = new AbortController();
    const { calls, port: p } = port((_call, index) => {
      if (index === 1) controller.abort();
      return member('賛成');
    });
    const record = await runRoundtable(request(), p, { signal: controller.signal });
    expect(calls).toHaveLength(2);
    expect(record.endedBy).toBe('cancelled');
    expect(record.statements).toHaveLength(1);
  });

  it('進行役の整理を読めない周は合意を採らず、未決に残す', async () => {
    const { port: p } = port((call) =>
      call.role === 'chair' ? { ok: true, text: '合意: 全部\nよしなに' } : member('賛成'),
    );
    const record = await runRoundtable(request({ roundLimit: 1 }), p, {
      signal: new AbortController().signal,
    });
    expect(record.agreements).toEqual([]);
    expect(record.openQuestions).toContain('第1周の進行役の整理を読めなかった。');
  });

  it('共有範囲がsummaryの参加者には前周の発言を渡さない', async () => {
    const { calls, port: p } = port((call) =>
      call.role === 'chair' ? { ok: true, text: summary() } : member('賛成'),
    );
    await runRoundtable(request({ roundLimit: 2, chair: 'c' }), p, {
      signal: new AbortController().signal,
    });
    const second = calls.filter((c) => c.role === 'member').slice(3);
    expect(second.find((c) => c.id === 'x')?.prompt).not.toContain('前周の発言');
    expect(second.find((c) => c.id === 'c')?.prompt).toContain('前周の発言');
  });
});

describe('StatementLedger', () => {
  it('同じ周・同じ参加者の2回目の応答を捨てる', () => {
    const ledger = new StatementLedger('d1');
    expect(ledger.accept(1, 'c', '立場: 賛成\nはい')).toMatchObject({ seq: 1, stance: 'agree' });
    expect(ledger.accept(1, 'c', '立場: 反論\nやはり')).toBeUndefined();
    expect(ledger.accept(2, 'c', '立場: 反論\n次の周')).toMatchObject({ seq: 2 });
    expect(ledger.statements).toHaveLength(2);
  });
});

describe('parseStatement', () => {
  it('最初の立場の行だけを採り、後の行で立場を変えない', () => {
    expect(parseStatement('立場: 反論\n理由\n立場: 賛成')).toMatchObject({ stance: 'object' });
    expect(parseStatement('理由だけ')).toEqual({ stance: 'hold', text: '理由だけ' });
  });
});

describe('parseSummary', () => {
  it('全角のコロンと「なし」を扱う', () => {
    const s = parseSummary('論点：A\n合意：なし\n終了：はい', 1, 'c');
    expect(s).toMatchObject({ readable: true, done: true, issues: ['A'], agreements: [] });
  });
});

describe('parseRoundtableRequest', () => {
  const raw = {
    discussionId: 'd1',
    topic: '議題',
    participants,
    chair: 'rotate',
    roundLimit: 2,
    sendLimit: 8,
  };
  it('正しい設定を受け付ける', () => {
    expect(parseRoundtableRequest(raw)).toMatchObject({ chair: 'rotate', roundLimit: 2 });
  });
  it.each([
    [{ participants: participants.slice(0, 1) }],
    [{ chair: 'z' }],
    [{ roundLimit: 6 }],
    [{ sendLimit: 0 }],
    [{ topic: ' ' }],
    [{ participants: [participants[0], participants[0]] }],
    [{ participants: [{ ...participants[0], provider: 'gpt' }, participants[1]] }],
  ])('不正な設定を拒む %#', (patch) => {
    expect(typeof parseRoundtableRequest({ ...raw, ...patch })).toBe('string');
  });
  it('送信回数の上限を設定値で絞る', () => {
    expect(parseRoundtableRequest({ ...raw, sendLimit: 8 }, 6)).toMatchObject({ sendLimit: 6 });
    expect(typeof parseRoundtableRequest({ ...raw, sendLimit: 61 }, 6)).toBe('string');
  });
  it('オプションのように読めるモデル名を拒む', () => {
    const p0 = { ...participants[0], model: '--model' };
    expect(typeof parseRoundtableRequest({ ...raw, participants: [p0, participants[1]] })).toBe(
      'string',
    );
    const p1 = { ...participants[0], model: 'gpt-5.1' };
    expect(parseRoundtableRequest({ ...raw, participants: [p1, participants[1]] })).toMatchObject({
      participants: [{ model: 'gpt-5.1' }, {}],
    });
  });
});
