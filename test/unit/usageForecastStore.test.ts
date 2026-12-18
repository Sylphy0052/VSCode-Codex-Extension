import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TurnUsageReport } from '../../src/provider/turnUsageReport';
import { TurnUsageStore } from '../../src/view/turnUsageHistory';
import type { UsageForecast } from '../../src/view/usageForecast';
import {
  loadUsageForecasts,
  UsageForecastRunner,
  type UsageForecastSettings,
} from '../../src/view/usageForecastService';
import {
  normalizeUsageForecast,
  readUsageForecasts,
  UsageForecastStore,
  USAGE_FORECAST_DIR_NAME,
} from '../../src/view/usageForecastStore';
import { dayFileName } from '../../src/view/workHistory';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = new Date(2026, 11, 18, 12, 0, 0).getTime();

function forecast(overrides: Partial<UsageForecast> = {}): UsageForecast {
  return {
    cli: 'claude',
    account: 'a1',
    conversation: 'c1',
    k: 2,
    estimatedAt: NOW,
    model: 'm1',
    actualTokens: 200,
    missingTurns: 0,
    provisionalTurns: 0,
    tokens: { kind: 'forecast', range: { q1: 400, median: 500, q3: 600 }, sampleSize: 5 },
    cost: {
      kind: 'forecast',
      currency: 'USD',
      actual: 2,
      range: { q1: 4, median: 5, q3: 6 },
      sampleSize: 5,
    },
    ...overrides,
  };
}

describe('usageForecastStore', () => {
  let dir: string;
  const errors: string[] = [];
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'usage-forecast-test-'));
    errors.length = 0;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('追記した予測を読み戻せる。行に会話の本文・タイトル・アカウント名は残らない', async () => {
    const store = new UsageForecastStore(dir, (m) => errors.push(m));
    await store.append(forecast());
    await store.append(
      forecast({
        k: 3,
        estimatedAt: NOW + MIN,
        tokens: { kind: 'insufficient', sampleSize: 2 },
        cost: { kind: 'noPrice' },
      }),
    );
    const rows = await readUsageForecasts(dir);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ v: 1, ...forecast() });
    expect(rows[1]).toMatchObject({ k: 3, tokens: { kind: 'insufficient', sampleSize: 2 } });
    expect(errors).toEqual([]);
    const text = await readFile(join(dir, USAGE_FORECAST_DIR_NAME, dayFileName(NOW)), 'utf8');
    expect(Object.keys(JSON.parse(text.split('\n').filter(Boolean)[0] ?? '{}')).sort()).toEqual(
      [
        'account',
        'actualTokens',
        'cli',
        'conversation',
        'cost',
        'estimatedAt',
        'k',
        'missingTurns',
        'model',
        'provisionalTurns',
        'tokens',
        'v',
      ].sort(),
    );
  });

  it('余計な項目（タイトルなど）は保存しない', async () => {
    const store = new UsageForecastStore(dir, (m) => errors.push(m));
    await store.append({ ...forecast(), title: '秘密の相談', body: 'x' } as UsageForecast);
    const text = await readFile(join(dir, USAGE_FORECAST_DIR_NAME, dayFileName(NOW)), 'utf8');
    expect(text).not.toContain('秘密の相談');
    expect(text).not.toContain('"body"');
  });

  it('壊れた行・形の合わない行は捨て、残りを読む', async () => {
    const store = new UsageForecastStore(dir, (m) => errors.push(m));
    await store.append(forecast());
    const file = join(dir, USAGE_FORECAST_DIR_NAME, dayFileName(NOW));
    const valid = JSON.stringify({ v: 1, ...forecast({ k: 9 }) });
    await appendFile(
      file,
      [
        '{not json',
        JSON.stringify({ ...forecast(), cli: 'other' }),
        JSON.stringify({ ...forecast(), k: -1 }),
        JSON.stringify({ ...forecast(), k: 1.5 }),
        JSON.stringify({ ...forecast(), estimatedAt: 'x' }),
        JSON.stringify({ ...forecast(), tokens: { kind: 'unknown' } }),
        // 四分位が逆順
        JSON.stringify({
          ...forecast(),
          tokens: { kind: 'forecast', range: { q1: 9, median: 5, q3: 6 }, sampleSize: 5 },
        }),
        // 通貨コードが不正
        JSON.stringify({
          ...forecast(),
          cost: { kind: 'insufficient', currency: 'usd', actual: 1, sampleSize: 1 },
        }),
        JSON.stringify({ ...forecast(), actualTokens: Number.NaN }),
        '"string"',
        'x'.repeat(70 * 1024),
        valid,
      ].join('\n') + '\n',
    );
    const rows = await readUsageForecasts(dir);
    expect(rows.map((r) => r.k)).toEqual([2, 9]);
  });

  it('長すぎるIDとモデル名は切り詰める', () => {
    const row = normalizeUsageForecast({
      ...forecast(),
      conversation: 'c'.repeat(500),
      model: 'm'.repeat(500),
    });
    // 切った印の「…」を1文字足す
    expect(row?.conversation.length).toBeLessThanOrEqual(201);
    expect(row?.model?.length).toBeLessThanOrEqual(81);
  });

  it('保存の失敗はonErrorへ渡し、例外にしない', async () => {
    // 保存先の位置にファイルがあるとmkdirが失敗する
    await writeFile(join(dir, USAGE_FORECAST_DIR_NAME), 'file');
    const store = new UsageForecastStore(dir, (m) => errors.push(m));
    await expect(store.append(forecast())).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
  });

  it('保持日数を過ぎた日のファイルだけを消す', async () => {
    const store = new UsageForecastStore(dir, (m) => errors.push(m));
    await store.append(forecast({ estimatedAt: NOW - 100 * DAY }));
    await store.append(forecast({ estimatedAt: NOW - 10 * DAY }));
    await store.append(forecast({ estimatedAt: NOW }));
    expect(await store.prune(NOW, 90)).toBe(1);
    const names = await readdir(join(dir, USAGE_FORECAST_DIR_NAME));
    expect(names.sort()).toEqual([dayFileName(NOW - 10 * DAY), dayFileName(NOW)].sort());
  });
});

describe('UsageForecastRunner と loadUsageForecasts', () => {
  let dir: string;
  const errors: string[] = [];
  const settings: UsageForecastSettings = { prices: [], retentionDays: 90 };
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'usage-forecast-run-'));
    errors.length = 0;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const report = (
    conversation: string,
    turnId: string,
    at: number,
    tokens: number,
  ): TurnUsageReport => ({
    cli: 'claude',
    account: 'a1',
    conversation,
    turnId,
    at,
    status: 'final',
    models: [{ model: 'm1', inputTokens: tokens, outputTokens: 0, totalTokens: tokens }],
  });

  /** 古い会話5件（残り100〜500）と、記録の始まりを作るための最初の会話。 */
  function seedPast(usage: TurnUsageStore): void {
    usage.appendSync(report('anchor', 'a', NOW - 20 * DAY, 1));
    [100, 200, 300, 400, 500].forEach((remaining, i) => {
      const end = NOW - 5 * DAY;
      [100, 100, remaining / 2, remaining / 2].forEach((tokens, j) => {
        usage.appendSync(report(`p${String(i)}`, `t${String(j)}`, end - (3 - j) * MIN, tokens));
      });
    });
  }

  function makeRunner(store: UsageForecastStore): UsageForecastRunner {
    return new UsageForecastRunner({
      globalStorageDir: dir,
      store,
      settings: () => settings,
      onError: (m) => errors.push(m),
      timeZone: 'UTC',
    });
  }

  it('ターンごとにその時点の予測を保存し、終わった会話は後で再計算しても保存した予測を返す', async () => {
    const usage = new TurnUsageStore(dir, (m) => errors.push(m));
    const store = new UsageForecastStore(dir, (m) => errors.push(m));
    const runner = makeRunner(store);
    seedPast(usage);
    // 1ターン目の時点で、過去の5会話の「2ターン目以降」の残りが事例になる
    for (const [i, at] of [NOW - 3 * HOUR, NOW - 2 * HOUR].entries()) {
      const r = report('target', `t${String(i)}`, at, 100);
      usage.appendSync(r);
      runner.enqueue(r);
      await runner.idle();
    }
    const stored = await readUsageForecasts(dir);
    expect(stored.map((s) => [s.conversation, s.k, s.estimatedAt])).toEqual([
      ['target', 1, NOW - 3 * HOUR],
      ['target', 2, NOW - 2 * HOUR],
    ]);
    // k=1: 残りは (100+r) の合計 = 200+r。r=100..500 → 中央値400。実績100を足して500
    expect(stored[0]?.tokens).toMatchObject({
      kind: 'forecast',
      range: { q1: 400, median: 500, q3: 600 },
      sampleSize: 5,
    });

    // 進行中: 現在時刻で計算し直す
    const active = await loadUsageForecasts(dir, settings, NOW, { timeZone: 'UTC' });
    expect(active.items).toHaveLength(1);
    expect(active.items[0]).toMatchObject({ state: 'active', forecast: { k: 2 } });

    // 2日後には終わった会話になる。最初に出せた保存行と最終の実績を返す
    const later = NOW + 2 * DAY;
    const ended = await loadUsageForecasts(dir, settings, later, { timeZone: 'UTC' });
    const item = ended.items.find((i) => i.state === 'ended');
    expect(item).toMatchObject({
      state: 'ended',
      first: { k: 1, estimatedAt: NOW - 3 * HOUR },
      last: { k: 2, actualTokens: 200 },
      final: { k: 2, actualTokens: 200 },
    });

    // 後から他の会話に大きな消費が増えて、再計算で値が変わっても、保存した行は変わらない
    for (let i = 0; i < 3; i++) {
      usage.appendSync(report(`big${String(i)}`, 't0', later - HOUR, 1e9));
    }
    const again = await loadUsageForecasts(dir, settings, later + HOUR, { timeZone: 'UTC' });
    const item2 = again.items.find((i) => i.state === 'ended' && i.last.conversation === 'target');
    expect(item2).toMatchObject({
      first: item?.state === 'ended' ? item.first : undefined,
      last: item?.state === 'ended' ? item.last : undefined,
      final: { k: 2, actualTokens: 200 },
    });
    expect(errors).toEqual([]);
  });

  it('最後のターンの予測を保存できていなくても、終わった会話の実績は利用量の記録から数える', async () => {
    const usage = new TurnUsageStore(dir, (m) => errors.push(m));
    const store = new UsageForecastStore(dir, (m) => errors.push(m));
    const runner = makeRunner(store);
    seedPast(usage);
    const first = report('target', 't0', NOW - 3 * HOUR, 100);
    usage.appendSync(first);
    runner.enqueue(first);
    await runner.idle();
    // 2ターン目は利用量だけが残り、予測の保存の前にウィンドウが閉じた
    usage.appendSync(report('target', 't1', NOW - 2 * HOUR, 700));
    const ended = await loadUsageForecasts(dir, settings, NOW + 2 * DAY, { timeZone: 'UTC' });
    const item = ended.items.find((i) => i.state === 'ended');
    expect(item).toMatchObject({
      first: { k: 1 },
      last: { k: 1, actualTokens: 100 },
      final: { k: 2, actualTokens: 800 },
    });
  });

  it('終わるまで事例不足だった会話には、後から事例が増えても見込みを付けない', async () => {
    const usage = new TurnUsageStore(dir, (m) => errors.push(m));
    const store = new UsageForecastStore(dir, (m) => errors.push(m));
    const runner = makeRunner(store);
    usage.appendSync(report('anchor', 'a', NOW - 20 * DAY, 1));
    const only = report('target', 't0', NOW - 3 * HOUR, 100);
    usage.appendSync(only);
    runner.enqueue(only);
    await runner.idle();
    for (let i = 0; i < 6; i++) {
      usage.appendSync(report(`later${String(i)}`, 't0', NOW - HOUR, 100));
    }
    const ended = await loadUsageForecasts(dir, settings, NOW + 2 * DAY, { timeZone: 'UTC' });
    const item = ended.items.find((i) => i.state === 'ended');
    expect(item).toMatchObject({
      first: undefined,
      last: { tokens: { kind: 'insufficient' } },
      final: { actualTokens: 100 },
    });
  });

  it('保存行が無い終わった会話は出さず、省いた件数を返す', async () => {
    const usage = new TurnUsageStore(dir, (m) => errors.push(m));
    seedPast(usage);
    const result = await loadUsageForecasts(dir, settings, NOW, { timeZone: 'UTC' });
    // p0〜p4は5日前に終わっていて保存行も無い。anchorも同じ
    expect(result.items).toEqual([]);
    // 進行中の上限
    usage.appendSync(report('live1', 't0', NOW - 2 * HOUR, 5));
    usage.appendSync(report('live2', 't0', NOW - HOUR, 5));
    usage.appendSync(report('live3', 't0', NOW - 30 * MIN, 5));
    const limited = await loadUsageForecasts(dir, settings, NOW, {
      timeZone: 'UTC',
      limits: { active: 2, ended: 20 },
    });
    expect(limited.items.map((i) => (i.state === 'active' ? i.forecast.conversation : ''))).toEqual(
      ['live3', 'live2'],
    );
    expect(limited.omitted).toEqual({ active: 1, ended: 0 });
  });

  it('同じ会話の待ちが重なったら最新だけ計算する', async () => {
    const usage = new TurnUsageStore(dir, (m) => errors.push(m));
    const store = new UsageForecastStore(dir, (m) => errors.push(m));
    const runner = makeRunner(store);
    const reports = [0, 1, 2].map((i) => report('burst', `t${String(i)}`, NOW - (3 - i) * MIN, 10));
    for (const r of reports) {
      usage.appendSync(r);
      runner.enqueue(r);
    }
    await runner.idle();
    const rows = await readUsageForecasts(dir);
    // 先頭の1件は走り出す前に最新へ置き換わる
    expect(rows.map((r) => [r.k, r.estimatedAt])).toEqual([[3, NOW - MIN]]);
  });

  it('計算の失敗はonErrorに渡すだけで、次の会話の計算を止めない', async () => {
    const usage = new TurnUsageStore(dir, (m) => errors.push(m));
    const store = new UsageForecastStore(dir, (m) => errors.push(m));
    let fail = true;
    const runner = new UsageForecastRunner({
      globalStorageDir: dir,
      store,
      settings: () => {
        if (fail) {
          fail = false;
          throw new Error('boom');
        }
        return settings;
      },
      onError: (m) => errors.push(m),
      timeZone: 'UTC',
    });
    const a = report('a', 't0', NOW - 2 * MIN, 10);
    const b = report('b', 't0', NOW - MIN, 10);
    usage.appendSync(a);
    usage.appendSync(b);
    expect(() => {
      runner.enqueue(a);
      runner.enqueue(b);
    }).not.toThrow();
    await runner.idle();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('boom');
    expect((await readUsageForecasts(dir)).map((r) => r.conversation)).toEqual(['b']);
  });

  it('止めた後は計算も保存もしない。会話IDがunknownのターンは対象にしない', async () => {
    const usage = new TurnUsageStore(dir, (m) => errors.push(m));
    const store = new UsageForecastStore(dir, (m) => errors.push(m));
    const runner = makeRunner(store);
    const unknown = report('unknown', 't0', NOW - 2 * MIN, 10);
    usage.appendSync(unknown);
    runner.enqueue(unknown);
    const queued = report('c', 't0', NOW - MIN, 10);
    usage.appendSync(queued);
    runner.enqueue(queued);
    runner.stop();
    runner.enqueue(report('d', 't0', NOW, 10));
    await runner.idle();
    await mkdir(dir, { recursive: true });
    expect(await readUsageForecasts(dir)).toEqual([]);
    expect(errors).toEqual([]);
  });
});
