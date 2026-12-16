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
    expect(markdownNeedsSandbox('[x]: http://e.com/a')).toBe(true);
    expect(markdownNeedsSandbox('<img src=x>')).toBe(true);
    expect(markdownNeedsSandbox('<script>1</script>')).toBe(true);
    expect(markdownNeedsSandbox('# 見出し\n![a](./a.png)\n[link](https://e.com)')).toBe(false);
  });

  it('SVGの外部参照と埋め込みコードを検出する', () => {
    expect(svgNeedsSandbox('<image href="https://e.com/a.png"/>')).toBe(true);
    expect(svgNeedsSandbox('<rect style="fill:url(https://e.com/x)"/>')).toBe(true);
    expect(svgNeedsSandbox('<style>@import "x.css";</style>')).toBe(true);
    expect(svgNeedsSandbox('<script>1</script>')).toBe(true);
    expect(svgNeedsSandbox('<rect onclick="x()"/>')).toBe(true);
    expect(svgNeedsSandbox('<foreignObject/>')).toBe(true);
    expect(svgNeedsSandbox('<use href="#a"/><rect fill="url(#g)"/>')).toBe(false);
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
