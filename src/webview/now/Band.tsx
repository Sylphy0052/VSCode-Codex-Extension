import type { ComponentChildren, RefObject } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { CLI_NAMES, type NowCard } from '../../shared/model';

/** 画面へ描く前に1回測り、窓かelementの大きさが変わるたびに測り直す。返すのは、やめる処理。 */
export function watchSize(element: Element, measure: () => void): () => void {
  const observer = new ResizeObserver(measure);
  observer.observe(element);
  window.addEventListener('resize', measure);
  measure();
  return () => {
    observer.disconnect();
    window.removeEventListener('resize', measure);
  };
}

export interface BandProps {
  card: NowCard;
  /** 帯の高さや位置を、外で測るときに渡す。 */
  box?: RefObject<HTMLDivElement | null>;
  children: ComponentChildren;
}

/** 返事のボタンと送り先。画面の下に貼り付き、材料が短ければ材料のすぐ後ろに来る。 */
export function Band({ card, box, children }: BandProps) {
  const own = useRef<HTMLDivElement>(null);
  const ref = box ?? own;
  const [isStuck, setIsStuck] = useState(false);
  useLayoutEffect(() => {
    const band = ref.current;
    const main = band?.parentElement;
    if (band === null || main === null || main === undefined) return undefined;
    const page = document.documentElement;
    // 書く欄では、ブラウザーは字の位置だけを見せるので、欄の全部を見える所へ出す
    const reveal = ({ target }: Event): void => {
      if (target instanceof HTMLTextAreaElement) target.scrollIntoView({ block: 'nearest' });
    };
    main.addEventListener('focusin', reveal);
    main.addEventListener('input', reveal);
    const stop = watchSize(main, () => {
      // キーボードで移った物が、帯の裏に隠れないようにする（style.cssのscroll-margin-bottom）
      main.style.setProperty('--band', `${band.offsetHeight}px`);
      setIsStuck(page.scrollHeight > window.innerHeight + 1);
    });
    return () => {
      stop();
      main.removeEventListener('focusin', reveal);
      main.removeEventListener('input', reveal);
    };
  }, []);
  return (
    <div class={isStuck ? 'band stuck' : 'band'} ref={ref}>
      <div class="row">{children}</div>
      <Place card={card} />
    </div>
  );
}

/** 返事の送り先。 */
export function Place({ card: { row, branch } }: { card: NowCard }) {
  const parts = [row.folder, branch, CLI_NAMES[row.cli], row.title];
  return <p class="small muted dest">送り先: {parts.filter((p) => p !== undefined).join('｜')}</p>;
}
