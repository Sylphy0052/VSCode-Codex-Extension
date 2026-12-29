/** 認証情報を伏せる。保存・切り詰め・HTML化の前の、切っていない全文に掛ける。 */
export const REDACTED = '[伏せた認証情報]';

const RULES: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  [
    /\b(?:sk-|gh[opusr]_|github_pat_|glpat-|xox[abeprs]-|npm_|hf_|AIza)[A-Za-z0-9_-]{16,}/g,
    REDACTED,
  ],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, REDACTED],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, REDACTED],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9+/_.=~-]{16,}/gi, `$1 ${REDACTED}`],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, `$1${REDACTED}@`],
  // 名前が認証情報で、値に数字を含む物。`tokenizer = ...` や `token: string` は残す
  [
    /((?:api[_-]?key|secret|token|passw(?:or)?d|credential)["']?\s*[:=]\s*["']?)(?=[^\s"',;]*\d)[^\s"',;]{8,}/gi,
    `$1${REDACTED}`,
  ],
];

export function redact(text: string): string {
  return RULES.reduce((out, [pattern, to]) => out.replace(pattern, to), text);
}

/** 伏せてから、長ければ後ろを切る。順を逆にすると、途中で切れた認証情報が残る。 */
export function redactAndCut(text: string, max: number): string {
  const safe = redact(text);
  return safe.length <= max
    ? safe
    : `${safe.slice(0, max)}\n…（残り${safe.length - max}文字を省いた）`;
}
