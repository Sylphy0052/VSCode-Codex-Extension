import { describe, expect, it } from 'vitest';
import { REDACTED, redact, redactAndCut } from '../../src/core/redact';
import { FAKE_KEY, growth } from './helpers';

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
    ['空白で区切った引数', `login --password ${DIGITS}`],
    ['前に語が付いた引数', `deploy --access-token '${DIGITS}'`],
    ['curlの利用者', `curl -s -u me:${DIGITS} https://example.com`],
    ['行を継いだcurlの利用者', `curl -s \\\n  -u me:${DIGITS} \\\n  https://example.com`],
    ['curlの利用者（長い名前）', `curl --user "me:${DIGITS}"`],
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
    'run --max-token 200000 --token-limit 200000',
    'login --password-file /etc/app/key1.txt',
    'docker run -u 1000:1000 image',
    'パスワードの長さを12文字以上にする',
    'commit 9bceda1c30cbd13fca389692f47eceb83623ae96',
    'https://example.com/a:b@c',
  ])('ふつうの文は変えない: %s', (text) => {
    expect(redact(text)).toBe(text);
  });

  it('数だけの値は、量の指定より長ければ伏せる', () => {
    expect(redact('login --token 1234567890')).toBe(`login --token ${REDACTED}`);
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

  // 秒数で比べると、遅い機械で落ちる。長さの2乗で延びると64倍になる
  it.each(['a.', 'token=', 'eyJ-', '--token ', 'curl -u ', 'curl \\\n'])(
    '%sの繰り返しが8倍になっても、時間は長さに比例する程度で済む',
    (unit) => {
      expect(growth(unit, redact)).toBeLessThan(24);
    },
  );
});
