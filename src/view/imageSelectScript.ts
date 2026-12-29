/**
 * 添付画像の、送る範囲と大きさを選ぶ画面（Issue #2341）。`chatScript.ts`へ差し込む。
 *
 * 画像の加工は画面のcanvasで行い、拡張機能側には画像処理の依存を足さない。開く関数は
 * `openImageSelector(item, post, onUnreadable)`の1つだけで、決めた結果を`selectAttachment`として返す。
 * 画像を読み込めないときは画面を開かず、`onUnreadable`を呼ぶ。
 * バッククォートと逆斜線は書かない（差し込み先がテンプレートリテラルのため）。
 */
export const IMAGE_SELECT_SOURCE = `
  /** 範囲の変更として扱うドラッグの、画面上の長さの下限（CSSピクセル）。縦と横のそれぞれに当てる。 */
  const MIN_DRAG_PX = 4;
  /** jpegとwebpで書き出すときの品質（0〜1）。canvasがjpegに使う既定値と同じ。pngには効かない。 */
  const EXPORT_QUALITY = 0.92;

  /** 選んだ矩形を画像の画素の整数へ直し、画像の内側へ収める。 */
  function clampCrop(rect, width, height) {
    const whole = (value, fallback, min, max) =>
      Math.min(Math.max(min, Math.round(Number.isFinite(value) ? value : fallback)), max);
    const x = whole(rect.x, 0, 0, width - 1);
    const y = whole(rect.y, 0, 0, height - 1);
    return {
      x: x,
      y: y,
      width: whole(rect.width, width, 1, width - x),
      height: whole(rect.height, height, 1, height - y),
    };
  }

  function openImageSelector(item, post, onUnreadable) {
    const source = new Image();
    source.onload = () => showImageSelector(source, item, post);
    source.onerror = () => onUnreadable();
    source.src = item.dataUrl;
  }

  function showImageSelector(source, item, post) {
    if (document.getElementById('imageSelect')) return;
    const width = source.naturalWidth;
    const height = source.naturalHeight;
    const opener = document.activeElement;
    let crop = { x: 0, y: 0, width: width, height: height };
    let dragStart;

    const make = (tag, text) => {
      const node = document.createElement(tag);
      if (text) node.textContent = text;
      return node;
    };
    const overlay = make('div');
    overlay.id = 'imageSelect';
    overlay.tabIndex = -1;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', item.name + 'の送る範囲を選ぶ');

    const view = make('canvas');
    view.width = width;
    view.height = height;
    view.setAttribute('aria-hidden', 'true');
    const context = view.getContext('2d');

    const fields = make('div');
    fields.className = 'image-select-fields';
    const inputs = {};
    for (const entry of [['x', '左'], ['y', '上'], ['width', '幅'], ['height', '高さ']]) {
      const label = make('label', entry[1]);
      const input = make('input');
      input.type = 'number';
      input.name = entry[0];
      label.appendChild(input);
      fields.appendChild(label);
      inputs[entry[0]] = input;
      input.addEventListener('change', () => {
        const next = Object.assign({}, crop);
        next[entry[0]] = input.valueAsNumber;
        crop = clampCrop(next, width, height);
        render();
      });
    }
    const scaleLabel = make('label', '大きさ');
    const scale = make('select');
    scale.name = 'scale';
    for (const entry of [['1', '原寸'], ['0.5', '半分に縮小（小さい文字は読み違えることがあります）']]) {
      const option = make('option', entry[1]);
      option.value = entry[0];
      scale.appendChild(option);
    }
    scale.addEventListener('change', () => render());
    scaleLabel.appendChild(scale);
    fields.appendChild(scaleLabel);

    const info = make('p');
    info.setAttribute('role', 'status');

    const scaled = (side) => Math.max(1, Math.round(side * Number(scale.value)));
    const isWhole = () => crop.width === width && crop.height === height;

    function render() {
      context.clearRect(0, 0, width, height);
      context.drawImage(source, 0, 0);
      // 送らない部分を暗くする
      context.fillStyle = 'rgba(0, 0, 0, 0.65)';
      context.fillRect(0, 0, width, crop.y);
      context.fillRect(0, crop.y + crop.height, width, height - crop.y - crop.height);
      context.fillRect(0, crop.y, crop.x, crop.height);
      context.fillRect(crop.x + crop.width, crop.y, width - crop.x - crop.width, crop.height);
      context.strokeStyle = '#f5a623';
      context.lineWidth = Math.max(2, width / 400);
      context.strokeRect(crop.x, crop.y, crop.width, crop.height);
      for (const key of Object.keys(inputs)) inputs[key].value = String(crop[key]);
      info.textContent =
        '送る大きさは' + scaled(crop.width) + '×' + scaled(crop.height) +
        '（元は' + width + '×' + height + '）' + (isWhole() ? '' : '。暗い部分は送りません');
    }

    const point = (event) => {
      const box = view.getBoundingClientRect();
      return {
        x: Math.min(Math.max(0, ((event.clientX - box.left) * width) / box.width), width),
        y: Math.min(Math.max(0, ((event.clientY - box.top) * height) / box.height), height),
      };
    };
    view.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      overlay.focus();
      dragStart = point(event);
      view.setPointerCapture(event.pointerId);
    });
    view.addEventListener('pointermove', (event) => {
      if (!dragStart) return;
      const to = point(event);
      const box = view.getBoundingClientRect();
      // ただのクリックや、ほぼ水平・垂直のドラッグで細い範囲にしない。画面上の長さで数える
      // （画像の画素で数えると、縮めて表示した大きい画像では、手のぶれでも下限を超える）
      const isSmall = (moved, shown, actual) => (moved * shown) / actual < MIN_DRAG_PX;
      if (
        isSmall(Math.abs(to.x - dragStart.x), box.width, width) ||
        isSmall(Math.abs(to.y - dragStart.y), box.height, height)
      ) {
        return;
      }
      crop = clampCrop(
        {
          x: Math.min(dragStart.x, to.x),
          y: Math.min(dragStart.y, to.y),
          width: Math.abs(to.x - dragStart.x),
          height: Math.abs(to.y - dragStart.y),
        },
        width,
        height,
      );
      render();
    });
    const endDrag = () => {
      dragStart = undefined;
    };
    view.addEventListener('pointerup', endDrag);
    view.addEventListener('pointercancel', endDrag);

    const close = () => {
      overlay.remove();
      if (opener && opener.isConnected) opener.focus();
    };
    const apply = () => {
      const factor = Number(scale.value);
      if (isWhole() && factor === 1) {
        close();
        return;
      }
      const out = make('canvas');
      out.width = scaled(crop.width);
      out.height = scaled(crop.height);
      out
        .getContext('2d')
        .drawImage(source, crop.x, crop.y, crop.width, crop.height, 0, 0, out.width, out.height);
      // jpegとwebpは形式を保つ。gifはcanvasで書き出せないのでpngにする
      const head = item.dataUrl.slice(0, 16);
      const type = head.indexOf('data:image/jpeg') === 0 ? 'image/jpeg'
        : head.indexOf('data:image/webp') === 0 ? 'image/webp' : 'image/png';
      post({
        type: 'selectAttachment',
        id: item.id,
        dataUrl: out.toDataURL(type, EXPORT_QUALITY),
        region: {
          sourceWidth: width,
          sourceHeight: height,
          cropWidth: crop.width,
          cropHeight: crop.height,
          scale: factor,
        },
      });
      close();
    };

    const actions = make('div');
    actions.className = 'image-select-actions';
    const button = (text, className, run) => {
      const node = make('button', text);
      node.type = 'button';
      if (className) node.className = className;
      node.addEventListener('click', run);
      actions.appendChild(node);
    };
    button('この範囲を添付する', '', apply);
    button('全体を選び直す', 'secondary', () => {
      crop = { x: 0, y: 0, width: width, height: height };
      scale.value = '1';
      render();
    });
    button('やめる', 'secondary', close);

    overlay.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      // 応答の中断（document側のEscape）へ伝えない
      event.preventDefault();
      event.stopPropagation();
      close();
    });

    overlay.append(view, fields, info, actions);
    document.body.appendChild(overlay);
    render();
    inputs.x.focus();
  }
`;
