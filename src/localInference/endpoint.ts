/**
 * ローカル推論の接続先の登録（Issue #2422）。
 *
 * 受けるのはループバックのhttpだけ。ループバックでもSSHトンネルなどで別のホストへ転送できるため、
 * 推論が実際に動く場所はURLから判断できない。`runsOn`は利用者の申告として扱い、画面で
 * 「端末内」と断定する根拠に使わない。
 */
export interface LocalInferenceEndpoint {
  id: string;
  label: string;
  /** 末尾の`/`とパスを除いた`http://host:port`。 */
  baseUrl: string;
  /** 推論が動く場所の、利用者による申告。未記入なら`undefined`。 */
  runsOn?: string;
}

export interface ParsedLocalInferenceEndpoints {
  endpoints: LocalInferenceEndpoint[];
  /** 捨てた要素の説明。利用者へそのまま見せる。 */
  warnings: string[];
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);
/** Codexの`model_providers`のキーと保存値に使うため、記号を絞る。 */
const ENDPOINT_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MAX_TEXT_LENGTH = 100;

/** 使える接続先なら`http://host:port`を返す。認証情報・パス・クエリを含むURLは受けない。 */
export function normalizeLoopbackUrl(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const isPlain =
    url.username === '' && url.password === '' && url.search === '' && url.hash === '';
  if (url.protocol !== 'http:' || !isPlain || url.pathname !== '/') {
    return undefined;
  }
  return LOOPBACK_HOSTS.has(url.hostname) ? url.origin : undefined;
}

function readText(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const text = value.trim();
  return text === '' || text.length > MAX_TEXT_LENGTH ? undefined : text;
}

function readEndpoint(value: unknown): LocalInferenceEndpoint | string {
  if (typeof value !== 'object' || value === null) {
    return 'オブジェクトではありません';
  }
  const record = value as Record<string, unknown>;
  const id = record['id'];
  if (typeof id !== 'string' || !ENDPOINT_ID.test(id)) {
    return 'idは英小文字・数字・ハイフン・下線の40文字以内で指定してください';
  }
  const baseUrl =
    typeof record['baseUrl'] === 'string' ? normalizeLoopbackUrl(record['baseUrl']) : undefined;
  if (baseUrl === undefined) {
    return 'baseUrlは http://127.0.0.1:11434 のような、この端末のhttpのURLで指定してください';
  }
  const runsOn = readText(record['runsOn']);
  return {
    id,
    label: readText(record['label']) ?? id,
    baseUrl,
    ...(runsOn === undefined ? {} : { runsOn }),
  };
}

/** 設定値を読む。不正な要素と、idが重複した2つ目以降は捨てて警告にする。 */
export function parseLocalInferenceEndpoints(value: unknown): ParsedLocalInferenceEndpoints {
  if (value === undefined) {
    return { endpoints: [], warnings: [] };
  }
  if (!Array.isArray(value)) {
    return { endpoints: [], warnings: ['ローカル推論の接続先が配列ではありません'] };
  }
  const endpoints: LocalInferenceEndpoint[] = [];
  const warnings: string[] = [];
  for (const [index, item] of value.entries()) {
    const parsed = readEndpoint(item);
    if (typeof parsed === 'string') {
      warnings.push(`ローカル推論の接続先${index + 1}件目: ${parsed}`);
    } else if (endpoints.some((endpoint) => endpoint.id === parsed.id)) {
      warnings.push(`ローカル推論の接続先${index + 1}件目: id「${parsed.id}」が重複しています`);
    } else {
      endpoints.push(parsed);
    }
  }
  return { endpoints, warnings };
}
