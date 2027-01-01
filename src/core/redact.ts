/** 認証情報を伏せる。保存・切り詰め・HTML化の前の、切っていない全文に掛ける。 */
export const REDACTED = '[伏せた認証情報]';
/** 見えない文字と、文の向きを変える文字。前後の文と違う意味に見せられ、挟むと認証情報も見落とす。 */
export const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

// 届くたびに全文へ掛ける。繰り返しに上限を付け、長い文でも時間が文の長さに比例するようにする
const RULES: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  [
    /\b(?:sk-|gh[opusr]_|github_pat_|glpat-|xox[abeprs]-|npm_|hf_|AIza)[A-Za-z0-9_-]{16,}/g,
    REDACTED,
  ],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, REDACTED],
  [/\beyJ[\w-]{8,1000}\.[\w-]{8,8000}\.[\w-]{8,}/g, REDACTED],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9+/_.=~-]{16,}/gi, `$1 ${REDACTED}`],
  [/(\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s:/@]{1,200}:)[^\s@/]{1,500}@/gi, `$1${REDACTED}@`],
  // 名前が認証情報で、値に数字を含む物。`tokenizer = ...` や `token: string` は残す
  [
    /((?:api[_-]?key|secret(?:accesskey)?|token|passw(?:or)?d|credentials?)(?:[_-][\w-]{0,40})?["']?\s{0,20}[:=]\s{0,20}["']?)(?=[^\s"',;]{0,500}\d)[^\s"',;]{8,}/gi,
    `$1${REDACTED}`,
  ],
  // コマンドの引数で渡す物。`--max-token 200000` や `--password-file` は残す
  [
    /((?<![\w-])--?(?:[\w-]{0,40}-)?(?:api-?key|secret|token(?!\s{1,20}\d{1,7}(?:\s|$))|passw(?:or)?d|credentials?)\s{1,20}["']?)(?=[^\s"',;]{0,500}\d)[^\s"',;]{6,}/gi,
    `$1${REDACTED}`,
  ],
  [
    /(\bcurl\s(?:(?:[^\n]|\\\r?\n){0,500}?\s)?(?:-u|--user)[\s=]{0,5}["']?[^\s:"']{1,200}:)(?!\$)[^\s"']{1,500}/gi,
    `$1${REDACTED}`,
  ],
];

export function redact(text: string): string {
  return RULES.reduce((out, [pattern, to]) => out.replace(pattern, to), text);
}

/** 伏せる物があるか。伏せると意味が変わるので、送らずに断る所で使う。 */
export function hasSecret(text: string): boolean {
  return [text, text.replace(INVISIBLE, '')].some((each) => redact(each) !== each);
}

/** 値の中の文を、1つずつ伏せる。JSONの文字列にしてからでは、改行や引用符の形が変わって当たらない。 */
export function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, redactValue(v)]));
}

/** 伏せてから、長ければ後ろを切る。順を逆にすると、途中で切れた認証情報が残る。 */
export function redactAndCut(text: string, max: number): string {
  const safe = redact(text);
  return safe.length <= max
    ? safe
    : `${safe.slice(0, max)}\n…（残り${safe.length - max}文字を省いた）`;
}
