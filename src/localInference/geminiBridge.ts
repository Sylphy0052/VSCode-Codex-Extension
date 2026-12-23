import { randomUUID, timingSafeEqual } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { reasonOf } from './errorText';
import { geminiToOllama, ollamaLineToGemini, type OllamaTarget } from './geminiConvert';
import { readLines, type FetchLike } from './ollama';

/**
 * agyとOllamaの間に立つ、ループバックだけで待ち受けるGemini形式の接続先（Issue #2671）。
 *
 * agyは推論先が失敗すると約2分半つなぎ直し続け、応答の途中の失敗は同じ文を繰り返して
 * 表示する（判断の記録 F18・F25）。agyへエラーを返すだけでは利用者に届かないため、
 * 失敗はすべて`onFailure`で会話の側へ知らせ、会話の側で止める。
 */

/** agyが使う唯一の入口（判断の記録 F5）。モデル名はagyが決めるため、どれでも受ける。 */
const STREAM_PATH = /^\/v1beta\/models\/[^/:]+:streamGenerateContent$/;
/** 画像を含む要求を受けるための上限。agyの本体の要求は約50KB。 */
const MAX_BODY_BYTES = 64 * 1024 * 1024;
/** モデルの読み込みに36秒かかった例がある。待ち行列の分も見込む。 */
export const FIRST_RESPONSE_TIMEOUT_MS = 120_000;
/** 応答の途中で何も来ない時間の上限。 */
export const IDLE_TIMEOUT_MS = 45_000;

export interface GeminiBridgeOptions {
  /** Ollamaの`http://host:port`。 */
  baseUrl: string;
  target: OllamaTarget;
  /** agyへ渡す使い捨ての鍵。一致しない要求は403で断る。 */
  apiKey: string;
  /**
   * 会話を止めるべき失敗。同じ要求につき1回だけ呼ぶ。
   * `canResume`は、推論先の不調が原因で、直せば同じ会話を開き直して続けられる失敗。
   */
  onFailure: (message: string, canResume: boolean) => void;
  fetchImpl?: FetchLike;
  firstResponseTimeoutMs?: number;
  idleTimeoutMs?: number;
  newId?: () => string;
}

export interface GeminiBridge {
  /** `GOOGLE_GEMINI_BASE_URL`へ渡す値。 */
  readonly url: string;
  close(): Promise<void>;
}

class BodyTooLarge extends Error {}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new BodyTooLarge('要求の本文が大きすぎます'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendError(res: http.ServerResponse, code: number, message: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = JSON.stringify({ error: { code, message } });
  res.writeHead(code, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function keyMatches(given: string | string[] | undefined, expected: Buffer): boolean {
  if (typeof given !== 'string') {
    return false;
  }
  const actual = Buffer.from(given);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** 期限を差し替えられる中断。最初の応答と途中の無音で長さを変える。 */
class Deadline {
  readonly controller = new AbortController();
  private timer: NodeJS.Timeout | undefined;

  arm(ms: number, message: string): void {
    this.clear();
    this.timer = setTimeout(() => this.controller.abort(new Error(message)), ms);
  }

  clear(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

/** `waiting`の終わりを待つ。先に中断されたら、その理由で投げる。 */
function untilAborted(waiting: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    void waiting.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

/** 推論先が、文脈の上限超えを400以外の状態やエラーの行で返した場合を見分ける。 */
const CONTEXT_OVERFLOW = /context (size|length|window)/i;

/** `redirect: 'error'`で断った転送か。Node.jsは理由を`cause`に入れる。 */
function isRedirect(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof Error && cause.message.includes('redirect');
}

export async function startGeminiBridge(options: GeminiBridgeOptions): Promise<GeminiBridge> {
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const firstMs = options.firstResponseTimeoutMs ?? FIRST_RESPONSE_TIMEOUT_MS;
  const idleMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const newId = options.newId ?? randomUUID;
  const expectedKey = Buffer.from(options.apiKey);
  const active = new Set<AbortController>();
  let isClosed = false;
  /** 待ち受けを始めた後に決まる、agyが送る`Host`。 */
  let expectedHost = '';
  /**
   * 推論先へ流している要求の終わり。agyは会話名の生成などで要求を同時に送るが、Ollamaは既定で
   * 1つずつ処理する。後の要求が推論先で待たされる間に最初の応答の時間切れになり、会話ごと
   * 止まったため（Issue #2671の実機の確認）、ここで1つずつ流す。
   */
  let turn: Promise<void> = Promise.resolve();

  const relay = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    let hasFailed = false;
    const fail = (message: string, code = 502, canResume = false): void => {
      if (!hasFailed && !isClosed) {
        hasFailed = true;
        options.onFailure(message, canResume);
      }
      sendError(res, code, message);
    };
    // 名前を127.0.0.1へ向けた別のサイトからの要求（DNS rebinding）を断る
    if (req.headers.host !== expectedHost) {
      sendError(res, 403, '接続先の名前が一致しません');
      return;
    }
    // 鍵の照合を入口の判定より先に行う。鍵の無い接続で会話を止めさせないため
    if (!keyMatches(req.headers['x-goog-api-key'], expectedKey)) {
      // 同じ端末の別のプロセスからの接続。会話の失敗ではないため止めない
      sendError(res, 403, '鍵が一致しません');
      return;
    }
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (req.method !== 'POST' || !STREAM_PATH.test(path)) {
      // agyの版が変わって別の入口を使い始めたことを表す。黙って断るとagyが繰り返すだけになる
      fail(`ローカルの変換が知らない要求を受けました（${req.method ?? ''} ${path}）`, 404);
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req)).toString('utf8')) as unknown;
    } catch (error) {
      fail(
        error instanceof BodyTooLarge ? error.message : 'agyの要求を読めませんでした',
        error instanceof BodyTooLarge ? 413 : 400,
      );
      return;
    }
    const converted = geminiToOllama(body, options.target);
    if (!converted.ok) {
      fail(`agyの要求をローカルのモデルへ渡せません。${converted.message}`, 400);
      return;
    }
    const deadline = new Deadline();
    active.add(deadline.controller);
    // agyが中断（`session/cancel`）すると接続を切る。推論先の生成も止める
    res.on('close', () => {
      if (!res.writableFinished) {
        deadline.controller.abort(new Error('agyが接続を切りました'));
      }
    });
    // 前の要求が終わるまで待つ。待つ間は時間切れを数えない。待ちの途中で切られたら待つのをやめるが、
    // 次の要求は前の要求の終わりも待つよう、行列は前の要求につなげる
    const previous = turn;
    let release = (): void => {};
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    turn = previous.then(() => mine);
    let isConnected = false;
    try {
      await untilAborted(previous, deadline.controller.signal);
      deadline.arm(firstMs, `ローカルのモデルが${firstMs / 1000}秒たっても応答しません`);
      const response = await fetchImpl(`${options.baseUrl}/api/chat`, {
        redirect: 'error',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(converted.request),
        signal: deadline.controller.signal,
      });
      isConnected = true;
      if (!response.ok || response.body === null) {
        const text = (await response.text().catch(() => '')).slice(0, 500);
        // 4xx（文脈の上限超えなど）は、開き直して同じ内容を送ると再び失敗する
        const isServerFault = response.status >= 500 && !CONTEXT_OVERFLOW.test(text);
        fail(`ローカルの推論先がHTTP ${response.status}を返しました。${text}`, 502, isServerFault);
        return;
      }
      let isDone = false;
      for await (const line of readLines(response.body)) {
        const result = ollamaLineToGemini(line, options.target.modelId, newId);
        if (result.kind === 'skip') {
          continue;
        }
        if (result.kind === 'error') {
          fail(result.message, 502, !CONTEXT_OVERFLOW.test(result.message));
          return;
        }
        deadline.arm(idleMs, `ローカルのモデルの応答が${idleMs / 1000}秒途絶えました`);
        if (!res.headersSent) {
          res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
        }
        res.write(`data: ${JSON.stringify(result.chunk)}\r\n\r\n`);
        isDone = result.isDone;
        if (isDone) {
          break;
        }
      }
      if (!isDone) {
        fail('ローカルのモデルの応答が途中で切れました', 502, true);
        return;
      }
      res.end();
    } catch (error) {
      if (res.destroyed || isClosed) {
        return;
      }
      const reason = deadline.controller.signal.aborted
        ? reasonOf(deadline.controller.signal.reason)
        : isConnected
          ? `ローカルの推論先の応答が途切れました（${reasonOf(error)}）`
          : `ローカルの推論先に接続できません（${reasonOf(error)}）`;
      // 推論先がほかの場所へ転送する設定は、開き直しても変わらない
      fail(reason, 502, !isRedirect(error));
    } finally {
      deadline.clear();
      active.delete(deadline.controller);
      release();
    }
  };

  const server = http.createServer((req, res) => {
    relay(req, res).catch((error: unknown) => {
      sendError(res, 500, reasonOf(error));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  expectedHost = `127.0.0.1:${port}`;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        isClosed = true;
        for (const controller of active) {
          controller.abort(new Error('変換を閉じました'));
        }
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
