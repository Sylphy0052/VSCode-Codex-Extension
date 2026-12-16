import { describe, expect, it } from 'vitest';
import { DocumentIndex } from '../../src/view/documentLinks';

describe('DocumentIndex', () => {
  it('参照先の見出しと参照元のリンクの行を区別し、存在しない文書だけを参照切れにする', () => {
    const index = new DocumentIndex('v');
    index.add('A.md', '# A\n[B](B.md#b)\n[C](C.md)');
    index.add('B.md', '\n\n# B\n\n\n\n[A](A.md#a)');
    const graph = index.documentLinks('A.md', 'v', 'both');
    expect(graph.edges).toMatchObject([
      { from: 'A.md', to: 'B.md', sourceLine: 1, targetLine: 2 },
      { from: 'B.md', to: 'A.md', sourceLine: 6, targetLine: 0 },
    ]);
    expect(graph.broken).toEqual([{ destination: 'C.md', sourceLine: 2, reason: 'file' }]);
  });

  it('除外したディレクトリの配下を無視し、名前が似た隣のディレクトリは調べる', () => {
    const index = new DocumentIndex('v');
    expect(index.skipped.hasEntries).toBe(false);
    index.skipped.add('docs/tmp');
    expect(index.skipped.hasEntries).toBe(true);
    index.add('A.md', '[B](docs/tmp/sub/B.md) [C](docs/tmp2/C.md)');
    expect(index.documentLinks('A.md', 'v', 'out').broken).toEqual([
      { destination: 'docs/tmp2/C.md', sourceLine: 0, reason: 'file' },
    ]);
  });

  it.each([
    '説明<code>\n\n[B](B.md)</code>',
    '<code>\n\n[B](B.md)\n\n<span>\n</span></code>',
    '<div>\n<code>\n\n[B](B.md)\n\n</code>\n</div>',
    '<code class="example">\n\n[B](B.md)\n\n</code>',
    '説明<code>\n\n[B](B.md)\n\n</code>',
    '<script>const tag = "<code>";</script>',
    '<!-- <code> -->',
    '`[B](B.md)`',
    '```md\n[B](B.md)\n```',
  ])('コード例の中を除き直後のリンクを拾う（%s）', (example) => {
    const index = new DocumentIndex('v');
    index.add('A.md', example + '\n\n[C](C.md)');
    index.add('B.md', '# B');
    index.add('C.md', '# C');
    expect(index.documentLinks('A.md', 'v', 'out').nodes).toEqual(['A.md', 'C.md']);
    expect(index.documentLinks('B.md', 'v', 'in').edges).toEqual([]);
  });
});
