import { useEffect, useMemo, useState } from 'preact/hooks';

function useIsLight(): boolean {
  const read = (): boolean => document.body.matches('.vscode-light, .vscode-high-contrast-light');
  const [isLight, setIsLight] = useState(read);
  useEffect(() => {
    const observer = new MutationObserver(() => setIsLight(read()));
    observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return isLight;
}

/**
 * 計画の本文。枠の中に閉じ込め、スクリプトも移動も許さない。
 * 承認を押せるのは、枠の外のボタンだけになる。
 */
export function PlanFrame({ html }: { html: string }) {
  const isLight = useIsLight();
  const themed = useMemo(
    () => html.replace('data-theme="dark"', `data-theme="${isLight ? 'light' : 'dark'}"`),
    [html, isLight],
  );
  return <iframe title="計画の本文" sandbox="" srcdoc={themed} />;
}
