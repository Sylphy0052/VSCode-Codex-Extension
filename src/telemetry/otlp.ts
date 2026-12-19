import { randomBytes } from 'node:crypto';
import type { RunInterval } from './runSpans';

/**
 * 処理の区間をOTLP/HTTPのJSON（`ExportTraceServiceRequest`）へ変える（Issue #2433）。
 * 送る項目はここに書いたものがすべてで、画面の説明（`EXPORTED_ITEMS`）と一致させる。
 */

/** 有効にする前と設定画面で見せる、送る項目の説明。 */
export const EXPORTED_ITEMS: readonly string[] = [
  'CLIの種類（codex・claude・antigravity）',
  '実行（1ターン）・工程（重なって動いた呼び出しのまとまり）・呼び出しの開始と終了の時刻',
  '呼び出しの種別（コマンド・MCP・読み取り・検索・ファイル変更・エージェント・その他）',
  '呼び出しの実行時間と待機時間',
  '実行と呼び出しの結果コード',
  '呼び出しの数と、時間を測れなかった呼び出しの数',
  '毎回作る乱数のID（会話のIDとは結び付かない）と、固定のサービス名',
];

/** 送らない項目の説明。 */
export const EXCLUDED_ITEMS =
  '会話の本文、コマンド、ファイルやフォルダーのパス、ツール名、モデル名、会話のID、環境変数、認証情報は送りません。';

export const SERVICE_NAME = 'vscode-codex-extension';

const SPAN_KIND_INTERNAL = 1;
const STATUS_UNSET = 0;
const STATUS_OK = 1;
const STATUS_ERROR = 2;
const TRACE_ID_BYTES = 16;
const SPAN_ID_BYTES = 8;

type OtlpValue = { readonly stringValue: string } | { readonly intValue: string };

interface OtlpAttribute {
  readonly key: string;
  readonly value: OtlpValue;
}

export interface OtlpSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: number;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: readonly OtlpAttribute[];
  readonly status: { readonly code: number };
}

const text = (key: string, value: string): OtlpAttribute => ({
  key,
  value: { stringValue: value },
});
const int = (key: string, value: number): OtlpAttribute => ({
  key,
  value: { intValue: String(Math.max(0, Math.round(value))) },
});

/** epoch msをナノ秒の10進文字列にする。数値のまま掛けると桁が落ちる。 */
function toNano(ms: number): string {
  return (BigInt(Math.round(ms)) * 1_000_000n).toString();
}

function statusCode(result: string): number {
  if (result === 'ok') return STATUS_OK;
  return result === 'error' ? STATUS_ERROR : STATUS_UNSET;
}

const randomId = (bytes: number): string => randomBytes(bytes).toString('hex');

/** 1ターンを1つのトレースにする。再送で同じIDを使えるよう、送る前に1回だけ呼ぶ。 */
export function toOtlpSpans(
  run: RunInterval,
  newId: (bytes: number) => string = randomId,
): OtlpSpan[] {
  const traceId = newId(TRACE_ID_BYTES);
  const runId = newId(SPAN_ID_BYTES);
  const provider = text('agent.provider', run.provider);
  const base = { traceId, kind: SPAN_KIND_INTERNAL };
  const callCount = run.stages.reduce((sum, stage) => sum + stage.calls.length, 0);
  const spans: OtlpSpan[] = [
    {
      ...base,
      spanId: runId,
      name: 'agent.run',
      startTimeUnixNano: toNano(run.startAt),
      endTimeUnixNano: toNano(run.endAt),
      attributes: [
        provider,
        text('agent.result', run.result),
        int('agent.call_count', callCount),
        int('agent.unmeasured_call_count', run.unmeasuredCalls),
      ],
      status: { code: statusCode(run.result) },
    },
  ];
  for (const stage of run.stages) {
    const stageId = newId(SPAN_ID_BYTES);
    spans.push({
      ...base,
      spanId: stageId,
      parentSpanId: runId,
      name: 'agent.stage',
      startTimeUnixNano: toNano(stage.startAt),
      endTimeUnixNano: toNano(stage.endAt),
      attributes: [provider, int('agent.call_count', stage.calls.length)],
      status: { code: STATUS_UNSET },
    });
    for (const call of stage.calls) {
      spans.push({
        ...base,
        spanId: newId(SPAN_ID_BYTES),
        parentSpanId: stageId,
        name: 'agent.call',
        startTimeUnixNano: toNano(call.startAt),
        endTimeUnixNano: toNano(call.endAt),
        attributes: [
          provider,
          text('agent.call.kind', call.kind),
          text('agent.result', call.result),
          int('agent.active_ms', call.activeMs),
          int('agent.waiting_ms', call.waitingMs),
        ],
        status: { code: statusCode(call.result) },
      });
    }
  }
  return spans;
}

export function toOtlpRequest(spans: readonly OtlpSpan[]): string {
  return JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: [text('service.name', SERVICE_NAME)] },
        scopeSpans: [{ scope: { name: SERVICE_NAME }, spans }],
      },
    ],
  });
}

const MAX_ENDPOINT_LENGTH = 2000;
const TRACES_PATH = '/v1/traces';

/**
 * 設定の送信先を、実際に送るURLへ変える。使えないものは`undefined`。
 * 利用者名・パスワード・クエリーは、認証情報を設定や画面へ残さないよう受け付けない。
 */
export function parseEndpoint(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > MAX_ENDPOINT_LENGTH) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  if (url.username !== '' || url.password !== '' || /[?#]/u.test(trimmed)) return undefined;
  const path = url.pathname.replace(/\/+$/u, '');
  return url.origin + (path.endsWith(TRACES_PATH) ? path : path + TRACES_PATH);
}

/** 暗号化されない経路で、この端末の外へ送る宛先か。 */
export function isPlaintextRemote(url: string): boolean {
  const { protocol, hostname } = new URL(url);
  const isLoopback =
    hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d+){3}$/u.test(hostname);
  return protocol === 'http:' && !isLoopback;
}
