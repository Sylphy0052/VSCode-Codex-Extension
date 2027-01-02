import { describe, expect, it } from 'vitest';
import { viewerMessage } from '../../src/core/viewer/message';
import { fromWslPath, htmlPaths } from '../../src/shared/htmlPaths';
import { parseFromViewer } from '../../src/shared/parse';
import { frameHtml, neutralize, parseFromFrame } from '../../src/webview/viewer/frame';
import { growth } from './helpers';

describe('応答に出てくる資料の場所', () => {
  it.each([
    ['`docs/a.html` に書いた', ['docs/a.html']],
    ['報告は /work/報告/結果.htmlです。', ['/work/報告/結果.html']],
    ['[報告](out/r.html#risk)を見る', ['out/r.html']],
    ['`my report.html`', ['my report.html']],
    ['a.html と docs/a.html', ['docs/a.html']],
    ['\\\\wsl.localhost\\Ubuntu-22.04\\work\\a.html\n/work/a.html', ['/work/a.html']],
    ['https://example.com/index.html を参照', []],
    ['index.html.erb と a.htmlx と html', []],
    ['詳しくはreport.htmlを見る', ['report.html']],
    ['報告書.html と 設計書v2.html', ['報告書.html', '設計書v2.html']],
    ['[資料](調査.html)', ['調査.html']],
    ['**out/r.html**', ['out/r.html']],
    ['`src/*.html` を全部', []],
    ['`a\rrm -r x.html`', []],
    ['`docs/\u202elmth.a.html`', []],
    ['`\u{1f468}\u200d\u{1f4bb}.html`', ['\u{1f468}\u200d\u{1f4bb}.html']],
    ['`re\u200dport.html`', []],
    ['「a\u2028b.html」と`re\u200bport.html`', []],
  ])('%s', (text, expected) => {
    expect(htmlPaths(text)).toEqual(expected);
  });

  it.each([
    ['](a', (text: string) => htmlPaths(text)],
    ['<link title="', (text: string) => neutralize(text)],
  ])('%sの繰り返しが8倍になっても、時間は長さに比例する程度で済む', (unit, run) => {
    expect(growth(unit, run)).toBeLessThan(24);
  });

  it('WSLの外から見た場所を、中の場所へ直す', () => {
    expect(fromWslPath('\\\\wsl$\\Ubuntu\\home\\me\\a.html')).toBe('/home/me/a.html');
    expect(fromWslPath('C:\\a.html')).toBe('C:\\a.html');
  });
});

describe('資料を入れる枠', () => {
  it('通信の禁止と見張りを、文書のどの指定より先に置く', () => {
    const html = frameHtml(
      '<!doctype html><html><head><script>x()</script></head></html>',
      undefined,
    );
    const order = ['Content-Security-Policy', 'RTCPeerConnection', 'x()'].map((t) =>
      html.indexOf(t),
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
    expect(html).toMatch(/^<!doctype html><meta http-equiv="Content-Security-Policy"/);
    expect(html).not.toMatch(/content="[^"]*https?:/);
  });

  it('前の位置に何が入っていても、見張りのスクリプトを閉じられない', () => {
    const hash = '</script><script>alert(1)</script>';
    const html = frameHtml('', { hash, link: '', y: 0, open: [] });
    expect(html.match(/<\/script>/g)).toHaveLength(1);
  });

  it('子の枠と先読みを外し、ふつうのスタイルと本文は残す', () => {
    const out = neutralize(
      '<link rel="preconnect" href="//x"><LINK href=a rel=dns-prefetch><link rel="stylesheet" href="b"><iframe srcdoc="x"></iframe><p>本文</p>',
    );
    expect(out).toBe(
      '<link rel="stylesheet" href="b"><x-blocked srcdoc="x"></x-blocked><p>本文</p>',
    );
  });

  it('引用符の中の `>` や影の木を使っても、外す物をすり抜けない', () => {
    expect(neutralize('<link title=">" rel=preconnect href="//x">')).toBe('');
    expect(neutralize('<link " rel=preconnect href="//x"><p>"</p>')).toBe('<p>"</p>');
    const shadow = neutralize('<template shadowrootmode="open"><iframe></iframe></template>');
    expect(shadow).not.toMatch(/ shadowrootmode|<iframe/);
    const code = 'for (i=0;i<frame.length;i++) a<object.size;';
    expect(neutralize(code)).toBe(code);
  });

  it('枠から届いた形の違う知らせを捨て、長すぎる文を切る', () => {
    expect(parseFromFrame({ viewer: 'position', position: { hash: 1 } })).toBeUndefined();
    expect(parseFromFrame({ type: 'send', approve: true })).toBeUndefined();
    const long = { viewer: 'select', text: 'x'.repeat(9_000), heading: '' };
    expect(parseFromFrame(long)).toMatchObject({ text: 'x'.repeat(4_000) });
  });
});

describe('会話へ送る文', () => {
  it('指摘と承認を言い分け、書いた文を続ける', () => {
    expect(viewerMessage('a.html', false, ' 短く ')).toMatch(/「a\.html」への指摘。[^]*\n\n短く$/);
    expect(viewerMessage('a.html', true, '')).toMatch(/「a\.html」の内容を承認する/);
  });

  it('形の違う送信を受け付けない', () => {
    expect(parseFromViewer({ type: 'send', conversationId: 'c', approve: 'yes' })).toBeUndefined();
  });
});
