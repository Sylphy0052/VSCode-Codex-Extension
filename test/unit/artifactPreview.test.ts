import { describe, expect, it } from 'vitest';
import {
  artifactKind,
  decideMode,
  markdownNeedsSandbox,
  sandboxCsp,
  sandboxMarkdownHtml,
  sandboxSvgHtml,
  svgNeedsSandbox,
} from '../../src/view/artifactPreview';

describe('artifactPreview', () => {
  it('形式を拡張子で判定する', () => {
    expect(artifactKind('a/B.MD')).toBe('markdown');
    expect(artifactKind('x.jpeg')).toBe('raster');
    expect(artifactKind('x.svg')).toBe('svg');
    expect(artifactKind('x.txt')).toBeUndefined();
  });

  it('Markdownの外部参照と埋め込みを検出する', () => {
    expect(markdownNeedsSandbox('![a](https://e.com/a.png)')).toBe(true);
    expect(markdownNeedsSandbox('![a](//e.com/a.png)')).toBe(true);
    // URLとして`//`に読み替えられるバックスラッシュ形式。
    expect(markdownNeedsSandbox('![a](\\\\\\\\host\\\\share\\\\a.png)')).toBe(true);
    expect(markdownNeedsSandbox('![a](/\\host/a.png)')).toBe(true);
    expect(markdownNeedsSandbox('![a][x]\n\n[x]: http://e.com/a')).toBe(true);
    expect(markdownNeedsSandbox('<img src=x>')).toBe(true);
    expect(markdownNeedsSandbox('<script>1</script>')).toBe(true);
  });

  it.each([
    ['altに]を含む', '![a [b]](https://x.test/a.png)'],
    ['数値エンティティ', '![a](&#104;ttps://x.test/a.png)'],
    ['16進エンティティ', '![a](&#x68;ttps://x.test/a.png)'],
    ['バックスラッシュ', '![a](http\\://x.test/a.png)'],
    ['引用内の参照定義', '![a][r]\n\n> [r]: https://x.test/a.png'],
    ['リスト内の参照定義', '![a][r]\n\n- [r]: https://x.test/a.png'],
    ['picture', '<picture><source srcset="x"></picture>'],
    ['エンティティで書いたタグ', '&#60;img src=x>'],
    ['自動リンク', '<https://x.test/a>'],
    ['HTMLコメント', '<!-- x -->'],
    ['プロトコル相対', '![a][r]\n\n[r]: //x.test/a.png'],
  ])('Markdownの迂回を検出する（%s）', (_name, text) => {
    expect(markdownNeedsSandbox(text)).toBe(true);
  });

  it.each([
    ['本文リンクだけ', '# 見出し\n[link](https://e.com)\nNote: これは注意です'],
    ['相対パスの画像だけ', '![a](./a.png)\n![b](data:image/png;base64,AAAA)'],
    ['不等号の比較', '1 < 2 と 3 > 2'],
  ])('Markdownは標準のまま（%s）', (_name, text) => {
    expect(markdownNeedsSandbox(text)).toBe(false);
  });

  it.each([
    ['CSSエスケープ', '<rect style="fill:u\\72l(https://x.test/a)"/>'],
    ['区切り無しのイベント属性', '<svg/onload=alert(1)>'],
    ['引用符直後のイベント属性', '<rect id="a"onload="x()"/>'],
  ])('SVGの迂回を検出する（%s）', (_name, text) => {
    expect(svgNeedsSandbox(text)).toBe(true);
  });

  it('SVGの外部参照と埋め込みコードを検出する', () => {
    expect(svgNeedsSandbox('<image href="https://e.com/a.png"/>')).toBe(true);
    expect(svgNeedsSandbox('<rect style="fill:url(https://e.com/x)"/>')).toBe(true);
    expect(svgNeedsSandbox('<style>@import "x.css";</style>')).toBe(true);
    expect(svgNeedsSandbox('<script>1</script>')).toBe(true);
    expect(svgNeedsSandbox('<rect onclick="x()"/>')).toBe(true);
    expect(svgNeedsSandbox('<foreignObject/>')).toBe(true);
    expect(svgNeedsSandbox('<use href="#a"/><rect fill="url(#g)"/>')).toBe(false);
    expect(
      svgNeedsSandbox('<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:red"/></svg>'),
    ).toBe(false);
    expect(svgNeedsSandbox('<svg:script>1</svg:script>')).toBe(true);
    expect(svgNeedsSandbox('<x:foreignObject/>')).toBe(true);
    expect(svgNeedsSandbox('<!DOCTYPE svg [<!ENTITY h "x">]><svg/>')).toBe(true);
    expect(svgNeedsSandbox('<set attributeName="href" to="http://e.com/a"/>')).toBe(true);
    expect(svgNeedsSandbox('<animate attributeName = xlink:HREF values="//e.com/a"/>')).toBe(true);
    expect(svgNeedsSandbox('<animate attributeName="fill" values="red;blue"/>')).toBe(false);
    expect(
      svgNeedsSandbox('<style>rect{background:image-set("http://e.com/a.png" 1x)}</style>'),
    ).toBe(true);
    expect(svgNeedsSandbox('<rect style="background:src(\'//e.com/a\')"/>')).toBe(true);
    expect(svgNeedsSandbox('<style>text{font-family:"Arial"}</style>')).toBe(false);
    expect(
      svgNeedsSandbox('<style>rect{background:image-set(http://e.com/a.png 1x)}</style>'),
    ).toBe(true);
    expect(svgNeedsSandbox('<rect style="background:image-set( //e.com/a 1x)"/>')).toBe(true);
    expect(svgNeedsSandbox('<rect style="fill:rgb(0,0,0);stroke:red"/>')).toBe(false);
    expect(svgNeedsSandbox('<style>@media (min-width:100px){rect{fill:red}}</style><rect/>')).toBe(
      false,
    );
    // 引用符の中の`'`・`)`で照合がずれても、style外の属性のurl()を見逃さない。
    expect(svgNeedsSandbox('<rect fill="url(&quot;http://e/a)b.svg#p&quot;)"/>')).toBe(true);
    expect(svgNeedsSandbox(`<rect mask='url("http://e/a\\'b")'/>`)).toBe(true);
    expect(svgNeedsSandbox('<rect fill="url(#grad)"/>')).toBe(false);
    // SMILの値で外部参照へ書き換える。
    expect(
      svgNeedsSandbox(`<set attributeName="style" to="background:image-set('http://e/x')"/>`),
    ).toBe(true);
    expect(svgNeedsSandbox('<animate attributeName="fill" values="red;blue"/>')).toBe(false);
  });

  it('表示方式を決める', () => {
    expect(decideMode('markdown', '# a')).toBe('standard');
    expect(decideMode('markdown', '<iframe>')).toBe('sandbox');
    expect(decideMode('raster', undefined)).toBe('standard');
  });

  it('CSPは外部を許さずHTMLをエスケープする', () => {
    const csp = sandboxCsp('n');
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toContain('https:');
    const html = sandboxMarkdownHtml('n', 't', '<b>x</b> ![a](https://e.com/a.png)');
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;b&gt;');
    expect(html).toContain('外部参照のため表示しません: https://e.com/a.png');
    expect(sandboxSvgHtml('n', 't', Buffer.from('<svg/>'))).toContain('data:image/svg+xml;base64,');
  });
});
