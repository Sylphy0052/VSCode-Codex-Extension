/**
 * 枠の中で、文書より先に動くスクリプト。文字列にして埋め込むので、この関数の外にある物は使わない。
 * 枠は外と通信できず、親の画面にも触れない。やり取りはpostMessageだけで行う。
 */

export interface Position {
  /** 文書のスクリプトが決めた`#`の後ろ。選んでいるタブなど。 */
  hash: string;
  /** その後にページ内リンクで移った先。 */
  link: string;
  y: number;
  /** 開いている折りたたみの、文書の中での順番。 */
  open: number[];
}

export type FromFrame =
  | { viewer: 'position'; position: Position }
  | { viewer: 'select'; text: string; heading: string }
  | { viewer: 'link'; href: string }
  | { viewer: 'blocked'; what: string };

export function guard(saved: Position | null): void {
  const outer = window.parent;
  const tell = (message: FromFrame): void => outer.postMessage(message, '*');

  // CSPでは止まらない通信の口を閉じる
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel']) {
    try {
      Object.defineProperty(window, name, { value: undefined });
    } catch {
      // 無い環境では、閉じる物も無い
    }
  }
  // 子の枠は、上で閉じた口をもう一度開けてしまう。先読みはCSPで止まらない
  const removable =
    'iframe,frame,object,embed,link[rel*=pre i],link[rel*=dns i],script[type=speculationrules i]';
  new MutationObserver((records) => {
    for (const node of records.flatMap((r) => [...r.addedNodes])) {
      if (!(node instanceof Element)) continue;
      if (node.matches(removable)) node.remove();
      else node.querySelectorAll(removable).forEach((e) => e.remove());
    }
  }).observe(document, { childList: true, subtree: true });

  document.addEventListener('securitypolicyviolation', (event) => {
    tell({ viewer: 'blocked', what: event.blockedURI });
  });

  const here = (): string => decodeURIComponent(location.hash.slice(1));
  let hash = saved?.hash ?? '';
  let link = saved?.link ?? '';

  // この枠の中では、履歴の書き換えが例外になる。`#` だけの書き換えは、移動に置き換える
  for (const name of ['replaceState', 'pushState'] as const) {
    history[name] = (_state: unknown, _title: string, url?: string | URL | null): void => {
      const at = String(url ?? '').indexOf('#');
      if (at < 0) return;
      location.hash = String(url).slice(at);
      [hash, link] = [here(), ''];
    };
  }

  const position = (): Position => {
    const details = [...document.querySelectorAll('details')];
    return {
      hash,
      link,
      y: Math.round(window.scrollY),
      open: details.flatMap((d, i) => (d.open ? [i] : [])),
    };
  };
  let isRestored = saved === null;
  let timer = 0;
  const report = (): void => {
    if (!isRestored) return;
    clearTimeout(timer);
    timer = window.setTimeout(() => tell({ viewer: 'position', position: position() }), 150);
  };
  window.addEventListener('scroll', report, { passive: true });
  window.addEventListener('hashchange', () => {
    if (here() !== link) [hash, link] = [here(), ''];
    report();
  });
  document.addEventListener('toggle', report, true);
  if (saved !== null) {
    // 文書のスクリプトが、初めに開くタブを決めるときに読む
    if (saved.hash !== '') location.hash = saved.hash;
    window.addEventListener('load', () => {
      document.querySelectorAll('details').forEach((d, i) => (d.open = saved.open.includes(i)));
      if (saved.link !== '') location.hash = saved.link;
      // タブの切り替えが済んで、文書の高さが戻ってから動かす
      setTimeout(() => {
        window.scrollTo({ top: saved.y, behavior: 'instant' });
        isRestored = true;
      }, 50);
    });
  }

  // 枠の中で移動すると、文書が消える。`#` は自分で動かし、ほかは親に開かせる
  const onClick = (event: MouseEvent): void => {
    const anchor = event
      .composedPath()
      .find((e) => e instanceof Element && e.matches('a[href],area'));
    if (!(anchor instanceof Element)) return;
    event.preventDefault();
    const href = anchor.getAttribute('href') ?? '';
    if (!href.startsWith('#')) {
      if (href !== '') tell({ viewer: 'link', href });
      return;
    }
    const id = decodeURIComponent(href.slice(1));
    // 文書の側の処理が済んでから動かす。隠れたタブの中の物は、開いた後でないと動かせない
    setTimeout(() => {
      if (id === '' || id === 'top') window.scrollTo({ top: 0 });
      else {
        link = id;
        location.hash = id;
        document.getElementById(id)?.scrollIntoView();
      }
    });
  };
  window.addEventListener('click', onClick, true);
  window.addEventListener('auxclick', onClick, true);
  window.addEventListener('submit', (event) => event.preventDefault(), true);

  let selecting = 0;
  document.addEventListener('selectionchange', () => {
    clearTimeout(selecting);
    selecting = window.setTimeout(() => {
      const selection = document.getSelection();
      const text = selection?.toString().trim() ?? '';
      const from = selection?.anchorNode ?? null;
      const before = [...document.querySelectorAll('h1,h2,h3,h4')].filter(
        (h) =>
          from !== null &&
          (h.contains(from) ||
            (h.compareDocumentPosition(from) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0),
      );
      const heading = text === '' ? '' : (before.at(-1)?.textContent?.trim() ?? '');
      tell({ viewer: 'select', text: text.slice(0, 4_000), heading: heading.slice(0, 200) });
    }, 200);
  });
}
