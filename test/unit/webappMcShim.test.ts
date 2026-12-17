import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// webapp/public/mc-shim.js は即時実行でexportが無いので、偽のブラウザー環境でvmへ読み込む（#2552）
const source = readFileSync(join(__dirname, '../../webapp/public/mc-shim.js'), 'utf8');
const connectSource = readFileSync(join(__dirname, '../../webapp/public/mc-connect.js'), 'utf8');
const hex32 = 'a'.repeat(32);
const hex64 = 'b'.repeat(64);

class FakeElement {
  id = '';
  textContent = '';
  type = '';
  children: FakeElement[] = [];
  listeners: Record<string, (() => void)[]> = {};
  constructor(private readonly doc: FakeDocument) {}
  setAttribute(): void {}
  append(...items: FakeElement[]): void {
    this.children.push(...items);
    for (const item of items) if (item.id) this.doc.byId.set(item.id, item);
  }
  addEventListener(name: string, fn: () => void): void {
    (this.listeners[name] ??= []).push(fn);
  }
  click(): void {
    for (const fn of this.listeners.click ?? []) fn();
  }
  remove(): void {
    if (this.id) this.doc.byId.delete(this.id);
  }
}

class FakeDocument {
  byId = new Map<string, FakeElement>();
  body = new FakeElement(this);
  getElementById(id: string): FakeElement | null {
    return this.byId.get(id) ?? null;
  }
  createElement(): FakeElement {
    return new FakeElement(this);
  }
}

interface Env {
  doc: FakeDocument;
  reload: ReturnType<typeof vi.fn>;
  storage: Map<string, string>;
  calls: string[];
  /** `/api/mc/post` へ送った本文と操作ID（Issue #2565） */
  posts: Array<{ body: unknown; op: string | undefined }>;
  window: {
    acquireVsCodeApi?: () => { postMessage(message: unknown): void };
    /** HTML報告を開くURLの取り寄せ（Issue #2519） */
    __missionControlReportUrl?: (target: unknown) => Promise<unknown>;
    /** NoteDockの取り寄せ（Issue #2519） */
    __missionControlNoteDock?: (request: unknown) => Promise<unknown>;
  };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

function load(
  route: (url: string, calls: string[]) => Response | Promise<Response>,
  storage = new Map<string, string>(),
  hash = '#' + 'c'.repeat(64),
): Env {
  const doc = new FakeDocument();
  const reload = vi.fn();
  const calls: string[] = [];
  const posts: Env['posts'] = [];
  const window: Env['window'] & { dispatchEvent: ReturnType<typeof vi.fn> } = {
    dispatchEvent: vi.fn(),
  };
  let uuid = 0;
  const context = {
    document: doc,
    window,
    location: { href: 'http://mc-x.localhost/mc', pathname: '/mc', search: '', hash, reload },
    history: { replaceState: vi.fn() },
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    },
    crypto: {
      subtle: {
        importKey: async () => ({}),
        sign: async () => new Uint8Array([1, 2, 3]).buffer,
      },
      randomUUID: () => '00000000-0000-0000-0000-' + String(++uuid).padStart(12, '0'),
    },
    fetch: async (url: string, init?: { body?: string; headers?: Record<string, string> }) => {
      calls.push(url);
      if (url === '/api/mc/post') {
        posts.push({ body: JSON.parse(init?.body ?? 'null'), op: init?.headers?.['X-Mission-Op'] });
      }
      return route(url, calls);
    },
    TextEncoder,
    TextDecoderStream,
    MessageEvent,
    AbortSignal,
    Number,
    JSON,
    Date,
    Array,
    Uint8Array,
    Error,
    Promise,
    Map,
    Set,
    Object,
    String,
    setTimeout,
    clearTimeout,
  };
  vm.createContext(context);
  vm.runInContext(connectSource, context);
  vm.runInContext(source, context);
  return { doc, reload, storage, calls, posts, window };
}

// 接続とownerの確認は通し、`stream`の応答だけを差し替える
function healthy(
  stream: () => Response,
  mcPage: () => Response = () => json('', 200),
): (url: string) => Response {
  return (url) => {
    if (url === '/api/connect') return json({ client: hex32, secret: hex64 });
    if (url.startsWith('/health')) return json('010203', 200, { 'X-Mission-Instance': hex32 });
    if (url === '/api/mc/stream') return stream();
    return mcPage();
  };
}

const flushAll = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
};

describe('mc-shim 再接続の案内（#2552）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('403と reopen', () => {
    const failConnect = (page: () => Response) => (url: string) => {
      if (url === '/api/connect') throw new Error('down');
      return page();
    };

    it('reopen: true を受けたら、1回で止まって案内を出す', async () => {
      const env = load(failConnect(() => json({ error: 'x', reopen: true }, 403)));
      await flushAll(1000);
      const before = env.calls.filter((u) => u === 'http://mc-x.localhost/mc').length;
      expect(before).toBe(1);
      expect(env.doc.getElementById('mc-guide')?.textContent).toContain('開き直して');
      await flushAll(10000);
      expect(env.calls.filter((u) => u === 'http://mc-x.localhost/mc').length).toBe(1);
      expect(env.reload).not.toHaveBeenCalled();
    });

    it('reopen の無い403は再試行を続ける', async () => {
      const env = load(failConnect(() => json({ error: 'x' }, 403)));
      await flushAll(3500);
      expect(env.calls.filter((u) => u === 'http://mc-x.localhost/mc').length).toBeGreaterThan(2);
      expect(env.doc.getElementById('mc-guide')).toBeNull();
    });
  });

  describe('429', () => {
    it('3回続くと、同じタブIDで止まり、案内と再試行ボタンを出す。読み直さない', async () => {
      const env = load(healthy(() => json({}, 429)));
      await flushAll(10000);
      expect(env.calls.filter((u) => u === '/api/connect').length).toBe(1);
      expect(env.calls.filter((u) => u === '/api/mc/stream').length).toBe(4);
      const guide = env.doc.getElementById('mc-guide');
      expect(guide?.textContent).toContain('上限の8');
      expect(guide?.children.length).toBe(1);
      expect(env.reload).not.toHaveBeenCalled();
    });

    it('再試行ボタンで stream を再び試す', async () => {
      const env = load(healthy(() => json({}, 429)));
      await flushAll(10000);
      env.doc.getElementById('mc-guide')?.children[0]?.click();
      await flushAll(10000);
      expect(env.calls.filter((u) => u === '/api/mc/stream').length).toBe(8);
      expect(env.calls.filter((u) => u === '/api/connect').length).toBe(1);
      expect(env.doc.getElementById('mc-guide')).not.toBeNull();
    });
  });

  describe('404（既存の挙動）', () => {
    it('5回までは読み直す', async () => {
      const env = load(healthy(() => json({}, 404)));
      await flushAll(1000);
      expect(env.storage.get('mission-control-unavailable')).toBe('1');
      expect(env.reload).toHaveBeenCalledTimes(1);
    });

    it('超えたら案内を出して読み直さない', async () => {
      const env = load(
        healthy(() => json({}, 404)),
        new Map([['mission-control-unavailable', '5']]),
      );
      await flushAll(5000);
      expect(env.doc.body.textContent).toContain('使えません');
      expect(env.reload).not.toHaveBeenCalled();
    });
  });

  describe('401（保存済みの鍵・合言葉の拒否）（#2553）', () => {
    it('ストリームが401なら、読み直さず案内を出して保存を消す', async () => {
      const saved = JSON.stringify({ client: hex32, secret: hex64 });
      const env = load(
        healthy(() => json({}, 401)),
        new Map([['mission-control-connection', saved]]),
      );
      await flushAll(5000);
      expect(env.doc.getElementById('mc-guide')?.textContent).toContain('開き直して');
      expect(env.storage.has('mission-control-connection')).toBe(false);
      expect(env.reload).not.toHaveBeenCalled();
    });

    it('合言葉も保存も無ければ、通信せず案内を出す', async () => {
      const env = load(
        healthy(() => json({}, 200)),
        new Map(),
        '',
      );
      await flushAll(5000);
      expect(env.calls).not.toContain('/api/connect');
      expect(env.doc.getElementById('mc-guide')).not.toBeNull();
      expect(env.reload).not.toHaveBeenCalled();
    });
  });
});

describe('mc-shim 送り終わらなかった操作の送り直し（Issue #2565）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const PENDING = 'mission-control-pending';
  // 開いたままのストリーム
  const openStream = () => new Response(new ReadableStream({ start: () => undefined }));
  const route =
    (post: () => Response | Promise<Response>) =>
    (url: string): Response | Promise<Response> => {
      if (url === '/api/mc/post') return post();
      return healthy(openStream)(url);
    };
  const saved = new Map([
    ['mission-control-connection', JSON.stringify({ client: hex32, secret: hex64 })],
  ]);
  const api = (env: Env) => env.window.acquireVsCodeApi?.();

  it('通信の例外で読み直すとき、状態を変える操作を控え、読み直した画面がreadyの後に送り直す', async () => {
    const first = load(
      route(() => {
        throw new Error('network');
      }),
      new Map(saved),
    );
    await flushAll(0);
    api(first)?.postMessage({ type: 'control', action: 'send', seq: 5, text: 'やあ' });
    api(first)?.postMessage({ type: 'conversation', action: 'execute', seq: 3 });
    api(first)?.postMessage({ type: 'watch', key: 'k' });
    await flushAll(1500);
    expect(first.reload).toHaveBeenCalled();
    const kept = JSON.parse(first.storage.get(PENDING) ?? '[]') as Array<{
      op: string;
      message?: unknown;
    }>;
    // 読み取り（watch）は控えない。会話の送信は件数だけ控える
    expect(kept).toHaveLength(2);
    expect(kept[0]?.message).toEqual({ type: 'control', action: 'send', seq: 5, text: 'やあ' });
    expect(kept[1]?.message).toBeUndefined();

    const second = load(
      route(() => json({ ok: true })),
      first.storage,
    );
    await flushAll(0);
    api(second)?.postMessage({ type: 'ready' });
    await flushAll(0);
    // readyの後ろに、元の操作IDで、負の番号に付け替えて送り直す
    expect(second.posts.map((p) => p.body)).toEqual([
      { type: 'ready' },
      { type: 'control', action: 'send', seq: -1, text: 'やあ' },
    ]);
    expect(second.posts[1]?.op).toBe(kept[0]?.op);
    expect(second.doc.getElementById('mc-notice')?.textContent).toContain('1件を送り直しました');
    expect(second.doc.getElementById('mc-notice')?.textContent).toContain(
      '1件（会話の送信・古い操作など）',
    );
    expect(second.storage.has(PENDING)).toBe(false);
  });

  it('送れた操作・この1件だけ拒否された操作は控えから外す', async () => {
    let status = 200;
    const env = load(
      route(() => json(status === 200 ? { ok: true } : { error: 'x' }, status)),
      new Map(saved),
    );
    await flushAll(0);
    api(env)?.postMessage({ type: 'setPref', key: 'a', value: 1 });
    await flushAll(0);
    status = 400;
    api(env)?.postMessage({ type: 'todoSave', seq: 2 });
    await flushAll(0);
    expect(env.posts).toHaveLength(2);
    expect(env.storage.has(PENDING)).toBe(false);
    expect(env.reload).not.toHaveBeenCalled();
  });

  const send = { type: 'control', action: 'send', seq: 5, text: 'やあ' };
  const keptEntry = (message: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify([
      { op: '11111111-1111-1111-1111-111111111111', at: Date.now(), message, ...extra },
    ]);

  it('10分より古い控えと、送り直しが続けて失敗した控えは送り直さず、件数を知らせる', async () => {
    const storage = new Map(saved);
    storage.set(
      PENDING,
      JSON.stringify([
        {
          op: '11111111-1111-1111-1111-111111111111',
          at: Date.now() - 11 * 60 * 1000,
          message: send,
        },
        { op: '22222222-2222-2222-2222-222222222222', at: Date.now(), message: send, tries: 2 },
      ]),
    );
    const env = load(
      route(() => json({ ok: true })),
      storage,
    );
    await flushAll(0);
    api(env)?.postMessage({ type: 'ready' });
    await flushAll(0);
    expect(env.posts.map((p) => p.body)).toEqual([{ type: 'ready' }]);
    expect(env.doc.getElementById('mc-notice')?.textContent).toContain('2件');
    expect(env.storage.has(PENDING)).toBe(false);
  });

  it('送り直しが通信の例外で失敗したら、回数を数えて控えに残す。画面の状態を前提にする操作は件数だけ控える', async () => {
    const storage = new Map(saved);
    const op = '33333333-3333-3333-3333-333333333333';
    storage.set(PENDING, JSON.stringify([{ op, at: Date.now(), message: send }]));
    const env = load(
      route(() => {
        throw new Error('network');
      }),
      storage,
    );
    await flushAll(0);
    api(env)?.postMessage({ type: 'ready' });
    api(env)?.postMessage({ type: 'control', action: 'clear', seq: 2 });
    await flushAll(1500);
    expect(env.reload).toHaveBeenCalled();
    const kept = JSON.parse(env.storage.get(PENDING) ?? '[]') as Array<{
      op: string;
      tries?: number;
      message?: unknown;
    }>;
    expect(kept.find((entry) => entry.op === op)?.tries).toBe(1);
    // clearは送り直さないので本文を控えない（件数の通知にだけ使う）
    const clear = kept.filter((entry) => entry.op !== op);
    expect(clear).toHaveLength(1);
    expect(clear[0]?.message).toBeUndefined();
  });

  it('readyの前にまた読み直しても、送り直しは次の画面で1回だけ', async () => {
    const storage = new Map(saved);
    storage.set(PENDING, keptEntry(send));
    // readyを送らずに終わる画面
    load(
      route(() => json({ ok: true })),
      storage,
    );
    await flushAll(0);
    expect(storage.has(PENDING)).toBe(true);
    const env = load(
      route(() => json({ ok: true })),
      storage,
    );
    await flushAll(0);
    api(env)?.postMessage({ type: 'ready' });
    api(env)?.postMessage({ type: 'ready' });
    await flushAll(0);
    expect(env.posts.filter((p) => (p.body as { type?: string }).type === 'control')).toHaveLength(
      1,
    );
  });

  it('大きすぎる操作は本文を控えず、会話の拒否は控えから外す', async () => {
    const env = load(
      route(() => json({ error: 'x' }, 400)),
      new Map(saved),
    );
    // 送信の前に控えを見るため、ストリームを開く前に積む
    api(env)?.postMessage({
      type: 'control',
      action: 'send',
      seq: 1,
      text: 'x'.repeat(300 * 1024),
    });
    const kept = JSON.parse(env.storage.get(PENDING) ?? '[]') as Array<{ message?: unknown }>;
    expect(kept).toHaveLength(1);
    expect(kept[0]?.message).toBeUndefined();
    await flushAll(0);
    api(env)?.postMessage({ type: 'conversation', action: 'execute', seq: 1 });
    await flushAll(0);
    expect(env.storage.has(PENDING)).toBe(false);
  });

  it('sessionStorageに入り切らなければ、新しい控えから本文を捨てる', async () => {
    const storage = new Map(saved);
    const env = load(
      route(() => {
        throw new Error('network');
      }),
      storage,
    );
    const original = storage.set.bind(storage);
    storage.set = (k: string, v: string) => {
      if (k === PENDING && v.length > 200) throw new Error('QuotaExceededError');
      return original(k, v);
    };
    api(env)?.postMessage({ type: 'setPref', key: 'a', value: 1 });
    api(env)?.postMessage({ type: 'setPref', key: 'b', value: 'y'.repeat(100) });
    const kept = JSON.parse(storage.get(PENDING) ?? '[]') as Array<{ message?: unknown }>;
    expect(kept).toHaveLength(2);
    expect(kept[0]?.message).toEqual({ type: 'setPref', key: 'a', value: 1 });
    expect(kept[1]?.message).toBeUndefined();
  });

  it('送り直した操作の応答は画面へ渡さず、失敗だけ知らせる', async () => {
    const storage = new Map(saved);
    storage.set(PENDING, keptEntry(send));
    const line = JSON.stringify({ type: 'controlResult', seq: -1, ok: false, error: '期限切れ' });
    const env = load((url) => {
      if (url === '/api/mc/post') return json({ ok: true });
      return healthy(
        () =>
          new Response(
            new ReadableStream({
              start: (c) => setTimeout(() => c.enqueue(new TextEncoder().encode(line + '\n')), 10),
            }),
          ),
      )(url);
    }, storage);
    await flushAll(0);
    api(env)?.postMessage({ type: 'ready' });
    await flushAll(50);
    expect(env.doc.getElementById('mc-notice')?.textContent).toContain('期限切れ');
    const dispatched = (env.window as { dispatchEvent: ReturnType<typeof vi.fn> }).dispatchEvent;
    expect(dispatched).not.toHaveBeenCalled();
  });
});

describe('mc-shim HTML報告のURL（Issue #2519）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const saved = () =>
    new Map([['mission-control-connection', JSON.stringify({ client: hex32, secret: hex64 })]]);
  const openStream = () => new Response(new ReadableStream({ start: () => undefined }));
  const target = { windowId: 'w', provider: 'codex', threadId: 't 1', extra: 'x' };

  it('接続した後は署名した要求でURLを受け取り、報告のURLの形だけを返す', async () => {
    const answers = [
      json({ url: '/mc/report/' + 'a'.repeat(64) }),
      json({ url: 'https://evil.example/' }),
      json({ error: 'この会話のHTML報告はありません' }, 404),
    ];
    const env = load((url) => {
      if (url.startsWith('/api/mc/report?')) return answers.shift() ?? json({}, 500);
      return healthy(openStream)(url);
    }, saved());
    await flushAll(0);
    const ask = () => env.window.__missionControlReportUrl?.(target);
    expect(await ask()).toEqual({ ok: true, url: '/mc/report/' + 'a'.repeat(64) });
    // 宛先の3項目だけを送る
    expect(env.calls).toContain('/api/mc/report?windowId=w&provider=codex&threadId=t%201');
    expect(await ask()).toEqual({ ok: false, error: 'HTML報告を開けませんでした' });
    expect(await ask()).toEqual({ ok: false, error: 'この会話のHTML報告はありません' });
  });

  it('接続が済む前はURLを求めず、接続し直すよう伝える', async () => {
    const env = load(healthy(openStream), saved());
    expect(await env.window.__missionControlReportUrl?.(target)).toEqual({
      ok: false,
      error: '接続し直してから開いてください',
    });
    expect(env.calls.some((url) => url.startsWith('/api/mc/report'))).toBe(false);
  });
});

describe('mc-shim NoteDockの取り寄せ（Issue #2519）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const saved = () =>
    new Map([['mission-control-connection', JSON.stringify({ client: hex32, secret: hex64 })]]);
  const openStream = () => new Response(new ReadableStream({ start: () => undefined }));

  it('種類ごとに経路を組み、サーバーの応答をそのまま返す。失敗は文言だけ返す', async () => {
    const env = load((url) => {
      if (url === '/api/notes/config') return json({ enabled: true, projects: { A: 7 } });
      if (url.startsWith('/api/notes/item?')) return json({ error: '未登録のプロジェクト' });
      if (url.startsWith('/api/notes'))
        return json({ items: [] }, url.includes('fail') ? 500 : 200);
      return healthy(openStream)(url);
    }, saved());
    await flushAll(0);
    const ask = (request: unknown) => env.window.__missionControlNoteDock?.(request);
    expect(await ask({ kind: 'config' })).toEqual({
      ok: true,
      data: { enabled: true, projects: { A: 7 } },
    });
    expect(await ask({ kind: 'list', project: 7, query: 'a b&c=d' })).toEqual({
      ok: true,
      data: { items: [] },
    });
    expect(env.calls).toContain('/api/notes?project=7&q=a%20b%26c%3Dd');
    await ask({ kind: 'list', project: null, query: '' });
    expect(env.calls).toContain('/api/notes');
    // 200で返る`{ error }`は画面の側で文言として出す
    expect(await ask({ kind: 'item', id: 12 })).toEqual({
      ok: true,
      data: { error: '未登録のプロジェクト' },
    });
    expect(env.calls).toContain('/api/notes/item?id=12');
    expect(await ask({ kind: 'list', project: null, query: 'fail' })).toEqual({
      ok: false,
      error: 'NoteDockを読み込めませんでした',
    });
    const before = env.calls.length;
    for (const request of [{ kind: 'other' }, { kind: 'item', id: '12' }, { kind: 'item', id: 0 }])
      expect(await ask(request)).toEqual({
        ok: false,
        error: 'NoteDockの要求を確認してください',
      });
    expect(env.calls.length).toBe(before);
  });

  it('接続が済む前は取り寄せず、接続し直すよう伝える', async () => {
    const env = load(healthy(openStream), saved());
    expect(await env.window.__missionControlNoteDock?.({ kind: 'config' })).toEqual({
      ok: false,
      error: '接続し直してから開いてください',
    });
    expect(env.calls.some((url) => url.startsWith('/api/notes'))).toBe(false);
  });
});
