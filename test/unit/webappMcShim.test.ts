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
  const context = {
    document: doc,
    window: { dispatchEvent: vi.fn() },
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
      randomUUID: () => '00000000-0000-0000-0000-000000000000',
    },
    fetch: async (url: string) => {
      calls.push(url);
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
    setTimeout,
    clearTimeout,
  };
  vm.createContext(context);
  vm.runInContext(connectSource, context);
  vm.runInContext(source, context);
  return { doc, reload, storage, calls };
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
