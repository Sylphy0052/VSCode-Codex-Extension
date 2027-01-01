/** WebGPT（ブラウザーのChatGPT）との議論の、始める前に確かめること。 */
import type { Raw } from '../adapters/raw';
import { Refusal } from '../peers/mcp';
import { hasSecret } from '../redact';

export const CHATGPT = 'https://chatgpt.com';
export const DEFAULT_ENDPOINT = 'http://127.0.0.1:9222';
export const MAX_SENDS = 10;
export const DEFAULT_SENDS = 5;
export const MAX_URLS = 3;
/** 議題と、1回に入力する文の長さの上限。 */
export const MAX_TEXT = 12_000;
const LOOPBACKS = ['127.0.0.1', 'localhost', '[::1]'];
const TALK_URL = /^https:\/\/chatgpt\.com\/c\/[A-Za-z0-9-]{1,128}$/;

export interface DiscussionRequest {
  topic: string;
  /** 続ける会話。空なら、新しい会話を1つ作る。 */
  urls: readonly string[];
  /** 会話ごとの、入力の回数の上限。 */
  maxSends: number;
}

/** ChatGPTへ出す文。伏せると意味が変わるので、認証情報があれば断る。 */
export function readText(value: unknown, name: string): string {
  const words = typeof value === 'string' ? value.trim() : '';
  if (words === '') throw new Refusal(`${name}に、文を渡す`);
  if (hasSecret(words)) {
    throw new Refusal(`${name}に認証情報らしい物があるので、送らない。除いて書き直す`);
  }
  if (words.length > MAX_TEXT) {
    throw new Refusal(`${name}が長すぎる。${MAX_TEXT}字までで、今は${words.length}字ある`);
  }
  return words;
}

export function readRequest(args: Raw): DiscussionRequest {
  const { maxSends = DEFAULT_SENDS, urls = [] } = args;
  const topic = readText(args['topic'], 'topic');
  if (
    typeof maxSends !== 'number' ||
    !Number.isInteger(maxSends) ||
    maxSends < 1 ||
    maxSends > MAX_SENDS
  ) {
    throw new Refusal(`maxSendsは、1から${MAX_SENDS}までの整数で渡す`);
  }
  if (!Array.isArray(urls) || urls.length > MAX_URLS) {
    throw new Refusal(`urlsは、${MAX_URLS}件までの配列で渡す`);
  }
  const talks = urls.map((url: unknown) => {
    if (typeof url === 'string' && TALK_URL.test(url)) return url;
    throw new Refusal(`urlsには、${CHATGPT}/c/<番号> の形の、ChatGPTの会話だけを渡す`);
  });
  if (new Set(talks).size !== talks.length) throw new Refusal('urlsに、同じ会話が重なっている');
  return { topic, urls: talks, maxSends };
}

/** 利用者の設定に書いた、Chromeの接続先。ほかのPCのブラウザーへはつながない。 */
export function readEndpoint(value: string): string {
  const url = URL.canParse(value.trim()) ? new URL(value.trim()) : undefined;
  const isPlain =
    url !== undefined &&
    url.protocol === 'http:' &&
    LOOPBACKS.includes(url.hostname) &&
    Number(url.port) > 0 &&
    url.href === `${url.origin}/`;
  if (!isPlain) {
    throw new Refusal(
      `設定「Agent Sessions: Web Gpt Endpoint」が、このPCの中の接続先（例: ${DEFAULT_ENDPOINT}）になっていない。利用者に伝える`,
    );
  }
  return url.origin;
}
