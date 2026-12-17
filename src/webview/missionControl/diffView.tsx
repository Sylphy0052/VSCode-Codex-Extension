import type { JSX } from 'preact';

/** 差分の1行の種類（Issue #2519）。 */
export type DiffLineKind = 'add' | 'del' | 'hunk' | 'meta' | 'context';

/**
 * `git diff`の各行を種類に分ける。`@@`より前（`diff --git`・`index`・`---`・`+++`など）は見出しとし、
 * `@@`の後だけ行頭の`+`・`-`で追加と削除に分ける。本文が`-- `で始まる削除行を見出しと取り違えないため。
 */
export function classifyDiff(lines: readonly string[]): DiffLineKind[] {
  let inHunk = false;
  return lines.map((line) => {
    if (line.startsWith('diff ')) {
      inHunk = false;
      return 'meta';
    }
    if (line.startsWith('@@')) {
      inHunk = true;
      return 'hunk';
    }
    if (!inHunk) return 'meta';
    if (line.startsWith('+')) return 'add';
    if (line.startsWith('-')) return 'del';
    // `\ No newline at end of file`
    if (line.startsWith('\\')) return 'meta';
    return 'context';
  });
}

/** `git diff`の文字を、追加行と削除行を色分けして出す。空なら`empty`を出す。 */
export function DiffView({ diff, empty }: { diff: string; empty: string }): JSX.Element {
  if (diff === '') return <pre class="diff-view">{empty}</pre>;
  const lines = diff.replace(/\n$/u, '').split('\n');
  const kinds = classifyDiff(lines);
  return (
    <pre class="diff-view">
      {lines.map((line, index) => (
        // 行ごとにブロックで並べる（背景を行の幅いっぱいに塗る）。空の行も高さを持たせる
        <span key={index} class={`diff-line diff-${kinds[index] ?? 'context'}`}>
          {line === '' ? ' ' : line}
        </span>
      ))}
    </pre>
  );
}
