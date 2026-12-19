import { createHash } from 'node:crypto';
import { reasonOf } from './errorText';
import type { FetchLike } from './ollama';
import type { RuntimeResult } from './runtime';

/**
 * Ollamaの公式の配布元から、取得の前に版と容量を調べる（Issue #2434）。
 *
 * 送るのはモデルの名前だけ。接続先は固定し、利用者の入力から別のホストへつながない。
 */

const REGISTRY_HOST = 'registry.ollama.ai';
const DEFAULT_NAMESPACE = 'library';
const DEFAULT_TAG = 'latest';
const REQUEST_TIMEOUT_MS = 15_000;
/** 目録は数KB。異常に大きい応答を読み込まない。 */
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

const MANIFEST_TYPE = 'application/vnd.docker.distribution.manifest.v2+json';
const MANIFEST_LIST_TYPE = 'application/vnd.ollama.manifest.list.v2+json';

const NAME_PART = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/u;
const BLOB_DIGEST = /^sha256:[a-f0-9]{64}$/u;

export interface ModelName {
  namespace: string;
  model: string;
  tag: string;
}

export interface ModelBlob {
  digest: string;
  size: number;
}

/** 配布元にある、モデルの1つの版。 */
export interface ModelRelease {
  /** 目録のsha256。`/api/tags`の`digest`と同じ値で、`sha256:`は付けない。 */
  digest: string;
  /** 重複を除いたファイルの一覧。 */
  blobs: ModelBlob[];
  totalBytes: number;
}

/** 名前を読む。`registry.ollama.ai`以外の配布元は、版と容量を調べられないため受け付けない。 */
export function parseModelName(
  input: string,
): { ok: true; name: ModelName } | { ok: false; message: string } {
  const text = input.trim();
  const slash = text.lastIndexOf('/');
  const colon = text.indexOf(':', slash + 1);
  const path = colon === -1 ? text : text.slice(0, colon);
  const tag = colon === -1 ? DEFAULT_TAG : text.slice(colon + 1);
  const parts = path.split('/');
  if (parts.length === 3 && parts[0]?.toLowerCase() !== REGISTRY_HOST) {
    return { ok: false, message: 'Ollamaの公式の配布元にあるモデルだけを取得できます' };
  }
  const model = parts.at(-1) ?? '';
  const namespace = parts.at(-2) ?? DEFAULT_NAMESPACE;
  if (parts.length > 3 || ![namespace, model, tag].every((part) => NAME_PART.test(part))) {
    return {
      ok: false,
      message: 'モデルの名前は「qwen3:0.6b」「利用者名/モデル名:版」の形で指定してください',
    };
  }
  if (/(?:^|-)cloud$/iu.test(tag)) {
    return { ok: false, message: 'クラウドで動くモデルは、ローカルの会話に使えません' };
  }
  return { ok: true, name: { namespace, model, tag } };
}

/** Ollamaが一覧に出すのと同じ、省略した名前。 */
export function displayModelName({ namespace, model, tag }: ModelName): string {
  return `${namespace === DEFAULT_NAMESPACE ? '' : `${namespace}/`}${model}:${tag}`;
}

/** 同じモデルを指す名前で同じ値になる。Ollamaは大文字と小文字を区別しない。 */
export function modelNameKey(name: string): string {
  const lower = name.trim().toLowerCase();
  const hasTag = lower.includes(':', lower.lastIndexOf('/') + 1);
  return (hasTag ? lower : `${lower}:${DEFAULT_TAG}`)
    .replace(/^registry\.ollama\.ai\//u, '')
    .replace(/^library\//u, '');
}

function readBlob(value: unknown): ModelBlob | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { digest, size } = value as Record<string, unknown>;
  return typeof digest === 'string' &&
    BLOB_DIGEST.test(digest) &&
    typeof size === 'number' &&
    Number.isSafeInteger(size) &&
    size >= 0
    ? { digest, size }
    : undefined;
}

/** 応答の本文を読む。上限を超えたら、残りを読まずに`undefined`を返す。 */
async function readBody(response: Response, maxBytes: number): Promise<Buffer | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > maxBytes) {
      return undefined;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function readManifest(body: Buffer): RuntimeResult<ModelRelease> {
  const unreadable: RuntimeResult<ModelRelease> = {
    status: 'failed',
    message: '配布元の目録を読めませんでした',
  };
  let manifest: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(body.toString('utf8'));
    if (typeof value !== 'object' || value === null) {
      return unreadable;
    }
    manifest = value as Record<string, unknown>;
  } catch {
    return unreadable;
  }
  const { mediaType, manifests, layers, config } = manifest;
  if (mediaType === MANIFEST_LIST_TYPE || Array.isArray(manifests)) {
    return {
      status: 'unsupported',
      message:
        '動かす環境によって中身が変わるモデルです。どれが選ばれるか事前に分からず、版と容量を確かめられないため取得できません',
    };
  }
  if (!Array.isArray(layers) || layers.length === 0) {
    return unreadable;
  }
  const blobs = [...(layers as unknown[]), ...(config === undefined ? [] : [config])].map(readBlob);
  if (blobs.some((blob) => blob === undefined)) {
    // 1件でも容量が分からなければ、足りるかどうかを判断できない
    return unreadable;
  }
  const unique = [
    ...new Map(blobs.flatMap((blob) => (blob ? [[blob.digest, blob]] : []))).values(),
  ];
  return {
    status: 'ok',
    data: {
      digest: createHash('sha256').update(body).digest('hex'),
      blobs: unique,
      totalBytes: unique.reduce((sum, blob) => sum + blob.size, 0),
    },
  };
}

/** 配布元にある版を調べる。モデル本体は取得しない。 */
export async function fetchModelRelease(
  { namespace, model, tag }: ModelName,
  fetchImpl: FetchLike = fetch,
): Promise<RuntimeResult<ModelRelease>> {
  try {
    const response = await fetchImpl(
      `https://${REGISTRY_HOST}/v2/${namespace}/${model}/manifests/${tag}`,
      {
        // Ollamaと同じ値を送る。違うと、Ollamaが受け取るものと別の形の目録が返りうる
        headers: { accept: `${MANIFEST_LIST_TYPE}, ${MANIFEST_TYPE}` },
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (response.status === 404) {
      return {
        status: 'failed',
        message: `「${displayModelName({ namespace, model, tag })}」は配布元にありません`,
      };
    }
    if (!response.ok) {
      return { status: 'failed', message: `配布元がHTTP ${response.status}を返しました` };
    }
    const body = await readBody(response, MAX_MANIFEST_BYTES);
    return body === undefined
      ? { status: 'failed', message: '配布元の目録が大きすぎます' }
      : readManifest(body);
  } catch (error) {
    return { status: 'failed', message: `配布元へ接続できませんでした（${reasonOf(error)}）` };
  }
}
