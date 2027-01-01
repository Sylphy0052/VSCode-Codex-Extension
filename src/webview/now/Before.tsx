import { useMemo } from 'preact/hooks';
import { renderWithoutLinks } from '../common/markdown';

/** 質問か許可のすぐ前に、AIが書いた文。 */
export function Before({ text }: { text: string | undefined }) {
  const html = useMemo(() => (text === undefined ? '' : renderWithoutLinks(text)), [text]);
  if (text === undefined) return null;
  return (
    <div class="before">
      <h2 class="small muted">AIが直前に書いた説明</h2>
      <div class="markdown" dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
}
