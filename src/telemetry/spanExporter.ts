import { parseEndpoint, toOtlpRequest, toOtlpSpans, type OtlpSpan } from './otlp';
import type { RunInterval } from './runSpans';
import type { ExportErrorCode, SpanExporterStatus } from './spanExportStatus';

/**
 * 処理の区間をOTLP/HTTPで送る（Issue #2433）。会話の処理とは切り離して非同期に送り、待ち行列・
 * 再試行・待ち時間に上限を置く。無効化・送信先の変更では、待っている分と送信中の分を捨てる。
 */

/** 送信待ちに置くターンの上限。超えたら古い方から捨てる。 */
export const MAX_QUEUED_RUNS = 50;
/** 1回の要求にまとめるターンの上限。 */
const MAX_RUNS_PER_REQUEST = 10;
/** まとめて送るための待ち時間。 */
export const FLUSH_DELAY_MS = 2_000;
/** 失敗した要求を送り直すまでの時間。並びの長さが再試行の回数の上限になる。 */
export const RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000];
const REQUEST_TIMEOUT_MS = 10_000;
/** OTLPの仕様が再試行を認める応答。ほかの失敗は送り直さない。 */
const RETRYABLE_STATUS: ReadonlySet<number> = new Set([429, 502, 503, 504]);
/** 一部拒否の件数を読むために、応答の本文を受け取る長さの上限。超えた分は受け取らない。 */
const MAX_RESPONSE_BYTES = 64 * 1024;

export interface SpanExporterConfig {
  readonly enabled: boolean;
  /** 設定の値のまま。使えるかは`parseEndpoint`で確かめる */
  readonly endpoint: string;
}

export interface SpanExporterDeps {
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly now: () => number;
  readonly warn: (message: string) => void;
}

type SendOutcome =
  | { readonly ok: true; readonly rejected: number }
  | { readonly ok: false; readonly error: ExportErrorCode; readonly canRetry: boolean };

const INITIAL_COUNTS = { sent: 0, dropped: 0, lastResult: undefined } as const;

export class SpanExporter {
  private config: SpanExporterConfig = { enabled: false, endpoint: '' };
  private url: string | undefined;
  private queue: (readonly OtlpSpan[])[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** 送信中と再試行待ちの要求を止める。設定が変わるたびに作り直す */
  private abort = new AbortController();
  private isSending = false;
  /** 設定を変えるたびに進む。前の設定の間に始まったターンを見分ける */
  private generation = 0;
  /** 直前に警告した失敗。送信先が止まっている間、同じ警告を重ねない */
  private warnedError: ExportErrorCode | undefined;
  private counts: Pick<SpanExporterStatus, 'sent' | 'dropped' | 'lastResult'> = INITIAL_COUNTS;

  constructor(private readonly deps: SpanExporterDeps) {}

  /** 設定を当てる。前の設定で確かめた送信先のための記録を、別の送信先へ送らない。 */
  configure(next: SpanExporterConfig): void {
    if (next.enabled === this.config.enabled && next.endpoint === this.config.endpoint) return;
    this.stop();
    this.config = next;
    this.url = parseEndpoint(next.endpoint);
    this.counts = INITIAL_COUNTS;
    this.warnedError = undefined;
    this.generation++;
  }

  activeGeneration(): number | undefined {
    return this.config.enabled && this.url !== undefined ? this.generation : undefined;
  }

  status(): SpanExporterStatus {
    return {
      state: !this.config.enabled
        ? 'disabled'
        : this.url === undefined
          ? 'invalidEndpoint'
          : 'enabled',
      ...(this.url !== undefined ? { url: this.url } : {}),
      ...this.counts,
      queuedRuns: this.queue.length,
    };
  }

  /** 会話の処理から呼ばれるので、待たせず、例外も投げない。 */
  accept(run: RunInterval): void {
    if (this.activeGeneration() === undefined) return;
    try {
      this.queue.push(toOtlpSpans(run));
    } catch (error) {
      this.deps.warn(`処理記録を作れませんでした: ${error instanceof Error ? error.name : '不明'}`);
      return;
    }
    while (this.queue.length > MAX_QUEUED_RUNS) {
      this.drop(this.queue.shift()?.length ?? 0, 'queueFull');
    }
    this.schedule();
  }

  dispose(): void {
    this.stop();
    this.config = { enabled: false, endpoint: '' };
    this.url = undefined;
  }

  private stop(): void {
    this.abort.abort();
    this.abort = new AbortController();
    this.queue = [];
    this.isSending = false;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    if (this.timer !== undefined || this.isSending || this.queue.length === 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, FLUSH_DELAY_MS);
  }

  private async flush(): Promise<void> {
    const { url } = this;
    const { signal } = this.abort;
    const spans = this.queue.splice(0, MAX_RUNS_PER_REQUEST).flat();
    if (url === undefined || spans.length === 0) return;
    const body = toOtlpRequest(spans);
    this.isSending = true;
    for (let attempt = 0; ; attempt++) {
      const outcome = await this.send(url, body, signal);
      // 無効化・送信先の変更の後は、数にも次の送信にも触らない
      if (signal.aborted) return;
      if (outcome.ok) {
        const rejected = Math.min(outcome.rejected, spans.length);
        this.counts = {
          sent: this.counts.sent + spans.length - rejected,
          dropped: this.counts.dropped,
          lastResult: { at: this.deps.now(), ok: true },
        };
        this.warnedError = undefined;
        if (rejected > 0) this.drop(rejected, 'rejected');
        break;
      }
      const delay = outcome.canRetry ? RETRY_DELAYS_MS[attempt] : undefined;
      if (delay === undefined) {
        this.drop(spans.length, outcome.error);
        break;
      }
      this.fail(outcome.error);
      await sleep(delay, signal);
      if (signal.aborted) return;
    }
    this.isSending = false;
    this.schedule();
  }

  private async send(url: string, body: string, signal: AbortSignal): Promise<SendOutcome> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    try {
      const response = await this.deps.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        // 確かめた送信先とは別の宛先へ転送させない
        redirect: 'manual',
        signal: AbortSignal.any([signal, timeout]),
      });
      if (response.ok) return { ok: true, rejected: await readRejected(response) };
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        error: `http${response.status}`,
        canRetry: RETRYABLE_STATUS.has(response.status),
      };
    } catch {
      return { ok: false, error: timeout.aborted ? 'timeout' : 'network', canRetry: true };
    }
  }

  private fail(error: ExportErrorCode): void {
    this.counts = { ...this.counts, lastResult: { at: this.deps.now(), ok: false, error } };
  }

  private drop(count: number, error: ExportErrorCode): void {
    this.counts = { ...this.counts, dropped: this.counts.dropped + count };
    this.fail(error);
    if (this.warnedError === error) return;
    this.warnedError = error;
    this.deps.warn(`処理記録を${String(count)}件送れませんでした: ${error}`);
  }
}

/** 受理済みの応答から、拒否された件数を読む。読めないときは、送り直さず0件とみなす。 */
async function readRejected(response: Response): Promise<number> {
  try {
    const body = await readCapped(response);
    if (body === undefined) return 0;
    const parsed = JSON.parse(body) as { partialSuccess?: { rejectedSpans?: unknown } } | null;
    const rejected = Number(parsed?.partialSuccess?.rejectedSpans ?? 0);
    return Number.isSafeInteger(rejected) && rejected > 0 ? rejected : 0;
  } catch {
    return 0;
  }
}

/** 上限までの本文を読む。超えたら残りを受け取らずに`undefined`を返す。 */
async function readCapped(response: Response): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}
