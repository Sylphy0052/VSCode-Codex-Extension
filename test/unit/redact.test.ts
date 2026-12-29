import { describe, expect, it } from 'vitest';
import { REDACTED, redact, redactAndCut } from '../../src/core/redact';
import { FAKE_KEY } from './helpers';

const DIGITS = '0123456789abcdefABCDEF';
const pem = (head: string): string => `-----${head} ${'PRIVATE'} KEY-----`;

describe('認証情報を伏せる', () => {
  it.each([
    ['APIキー', FAKE_KEY],
    ['GitHub', `ghp_${DIGITS}`],
    ['GitLab', `glpat-${DIGITS}`],
    ['AWS', `AKIA${'ABCDEFGH12345678'}`],
    ['JWT', `eyJ${DIGITS}.${DIGITS}.${DIGITS}`],
    ['秘密鍵', [pem('BEGIN RSA'), DIGITS, pem('END RSA')].join('\n')],
    ['途中で切れた秘密鍵', [pem('BEGIN'), DIGITS].join('\n')],
    ['ヘッダー', `Authorization: Bearer ${DIGITS}`],
    ['URL', `https://me:${DIGITS}@example.com/x`],
    ['設定', `DB_PASSWORD="${DIGITS}"`],
    ['JSON', `{"api_key": "${DIGITS}"}`],
  ])('%s', (_name, text) => {
    const out = redact(`前 ${text} 後`);
    expect(out).not.toContain(DIGITS);
    expect(out).not.toContain('fake0123');
    expect(out).toContain(REDACTED);
    expect(out.startsWith('前 ')).toBe(true);
    expect(redact(out)).toBe(out);
  });

  it.each([
    'const token: string = readToken();',
    'tokenizer = byte_level_v2_large',
    'maxTokens: 4096',
    'パスワードの長さを12文字以上にする',
    'commit 9bceda1c30cbd13fca389692f47eceb83623ae96',
    'https://example.com/a:b@c',
  ])('ふつうの文は変えない: %s', (text) => {
    expect(redact(text)).toBe(text);
  });

  it('切る位置をまたぐ認証情報も、伏せてから切る', () => {
    const out = redactAndCut(`${'あ'.repeat(10)}${FAKE_KEY}${'い'.repeat(100)}`, 16);
    expect(out).not.toContain('sk-');
    expect(out).toMatch(/残り\d+文字を省いた/);
  });

  it.each(['AWS_SECRET_ACCESS_KEY=', 'DB_PASSWORD_PROD=', 'secretAccessKey: '])(
    '名前の途中に語がある物も伏せる: %s',
    (name) => expect(redact(`${name}abcd1234efgh5678`)).not.toContain('1234'),
  );

  it('長い繰り返しでも、すぐ終わる', () => {
    const started = performance.now();
    redact('a.'.repeat(200_000));
    redact('token='.repeat(60_000));
    redact('eyJ-'.repeat(50_000));
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});
