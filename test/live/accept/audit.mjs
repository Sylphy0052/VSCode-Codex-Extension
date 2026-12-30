// 画面の枠の中で、機械で分かる読みにくさを調べる。ページの中で動かすので、ほかの関数を参照しない。
/* global getComputedStyle */

/** 返すのは { 種類: [見えた物] }。何も無い種類は空の配列。 */
export function auditDocument({ minContrast, stateWords }) {
  const doc = document;
  const found = {
    横はみ出し: [],
    重なり: [],
    切れ: [],
    省略で全文が出ない: [],
    省略: [],
    明るさの比: [],
    状態が文字で無い: [],
  };
  const clean = (text) => (text ?? '').replace(/\s+/g, ' ').trim();
  const name = (element) => {
    const text = clean(element.textContent || element.getAttribute('aria-label')).slice(0, 24);
    const kind = element.getAttribute('class')?.split(' ')[0];
    return `${element.tagName.toLowerCase()}${kind ? `.${kind}` : ''}「${text}」`;
  };
  const isShown = (element) => {
    const box = element.getBoundingClientRect();
    return (
      box.width > 1 &&
      box.height > 1 &&
      element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    );
  };
  const all = [...doc.body.querySelectorAll('*')].filter(
    (element) => !element.closest('svg') && isShown(element),
  );
  const width = doc.documentElement.clientWidth;
  if (doc.documentElement.scrollWidth > width + 1) {
    found.横はみ出し.push(`画面が横に${doc.documentElement.scrollWidth - width}px動く`);
  }
  // 横に送れる箱の中と、省略する箱の中は、下の「切れ」で見る
  const isHeld = (element) => {
    for (let up = element.parentElement; up && up !== doc.body; up = up.parentElement) {
      if (getComputedStyle(up).overflowX !== 'visible') return true;
    }
    return false;
  };
  for (const element of all) {
    const right = element.getBoundingClientRect().right;
    if (right > width + 1 && !isHeld(element)) found.横はみ出し.push(name(element));
  }

  const controls = all.filter((element) =>
    element.matches('button, a[href], select, textarea, input, summary'),
  );
  for (let at = 0; at < controls.length; at += 1) {
    for (const other of controls.slice(at + 1)) {
      const one = controls[at];
      if (one.contains(other) || other.contains(one)) continue;
      const a = one.getBoundingClientRect();
      const b = other.getBoundingClientRect();
      const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (x > 2 && y > 2) found.重なり.push(`${name(one)}と${name(other)}`);
    }
  }

  const fullText = (element, text) => {
    for (let up = element; up; up = up.parentElement) {
      const tip = clean(up.getAttribute('title') ?? '');
      if (tip.includes(text)) return true;
    }
    return false;
  };
  for (const element of all) {
    if (element.matches('textarea, select, input') || clean(element.textContent) === '') continue;
    const style = getComputedStyle(element);
    const isWide =
      element.scrollWidth > element.clientWidth + 1 && /hidden|clip/.test(style.overflowX);
    const isTall =
      element.scrollHeight > element.clientHeight + 2 && /hidden|clip/.test(style.overflowY);
    if (isWide && style.textOverflow === 'ellipsis') {
      // 「種類: 中身」の行は、種類が行の頭に見えているので、中身が吹き出しにあれば読める
      const rest = clean(element.textContent).replace(/^[^:]{1,10}: /, '');
      const where = fullText(element, rest) ? '省略' : '省略で全文が出ない';
      found[where].push(name(element));
    } else if (isWide || isTall) {
      found.切れ.push(name(element));
    }
  }

  const canvas = doc.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const paint = canvas.getContext('2d', { willReadFrequently: true });
  const rgba = (color) => {
    paint.clearRect(0, 0, 1, 1);
    paint.fillStyle = color;
    paint.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = paint.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = ([r, g, b, a], under) => [
    ...[r, g, b].map((value, i) => value * a + under[i] * (1 - a)),
    1,
  ];
  const themed = getComputedStyle(doc.documentElement).getPropertyValue(
    '--vscode-editor-background',
  );
  const backgroundOf = (element) => {
    const layers = [];
    for (let up = element; up; up = up.parentElement) {
      const layer = rgba(getComputedStyle(up).backgroundColor);
      if (layer[3] > 0) layers.push(layer);
      if (layer[3] === 1) break;
    }
    const base = rgba(themed.trim() || '#ffffff');
    return layers.reduceRight((under, layer) => over(layer, under), base);
  };
  const light = (color) => {
    const [r, g, b] = color.slice(0, 3).map((value) => {
      const v = value / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (const element of all) {
    const own = [...element.childNodes].some(
      (node) => node.nodeType === 3 && clean(node.textContent) !== '',
    );
    // 押せない部品の文は、比の基準の対象にしない
    if (!own || element.closest(':disabled, option')) continue;
    const background = backgroundOf(element);
    const color = rgba(getComputedStyle(element).color);
    for (let up = element; up; up = up.parentElement) {
      color[3] *= Number(getComputedStyle(up).opacity);
    }
    const a = light(over(color, background));
    const b = light(background);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < minContrast) found.明るさの比.push(`${ratio.toFixed(2)} ${name(element)}`);
  }

  // 状態の線を持つ行は、同じ行に状態の名前も出ているか
  for (const mark of doc.querySelectorAll('svg.thread')) {
    const row = mark.closest('li, button') ?? mark.parentElement;
    if (!stateWords.some((word) => row.textContent.includes(word))) {
      found.状態が文字で無い.push(name(row));
    }
  }
  return found;
}
