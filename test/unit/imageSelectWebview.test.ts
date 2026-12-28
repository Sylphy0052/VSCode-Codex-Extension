/**
 * 添付欄の範囲の選択（Issue #2341）。画面へ配るHTMLのスクリプトを、そのままjsdomで動かす。
 */

import { JSDOM } from 'jsdom';
import { beforeEach, describe, expect, it } from 'vitest';
import { APPROVAL_LEVEL_CYCLE } from '../../src/provider/approvalLevel';
import { renderShell } from '../../src/view/chatShared';

interface Item {
  id: string;
  name: string;
  size: string;
  dataUrl: string;
  note?: string;
}

function setup(width = 1920, height = 1080, { isReadable = true } = {}) {
  const html = renderShell(
    { cspSource: 'https://webview.test' } as never,
    {
      agentLabel: 'Codex',
      provider: 'codex',
      approvalModes: ['untrusted', 'on-request', 'never'],
      approvalCycle: APPROVAL_LEVEL_CYCLE,
      sandboxModes: ['read-only', 'workspace-write', 'danger-full-access'],
      showSettings: true,
      review: { mode: 'quickPick' },
    } as never,
  );
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  const posted: unknown[] = [];
  const drawn: unknown[][] = [];
  const encoded: (string | undefined)[] = [];
  window.HTMLCanvasElement.prototype.getContext = (() => ({
    clearRect: () => undefined,
    drawImage: (...args: unknown[]) => {
      drawn.push(args.slice(1));
    },
    fillRect: () => undefined,
    strokeRect: () => undefined,
  })) as never;
  window.HTMLCanvasElement.prototype.toDataURL = function (type?: string) {
    encoded.push(type);
    return `data:${type ?? 'image/png'};base64,${String(this.width)}x${String(this.height)}`;
  };
  // jsdomはポインタの捕捉を持たない
  window.HTMLElement.prototype.setPointerCapture = () => undefined;
  class FakeImage {
    naturalWidth = width;
    naturalHeight = height;
    onload: (() => void) | undefined;
    onerror: (() => void) | undefined;
    set src(_value: string) {
      if (isReadable) this.onload?.();
      else this.onerror?.();
    }
  }
  Object.assign(window, {
    Image: FakeImage,
    acquireVsCodeApi: () => ({
      // 入力欄の焦点の通知など、添付と関係ないメッセージは数えない
      postMessage: (message: { type: string }) => {
        if (message.type.endsWith('Attachment')) posted.push(message);
      },
      getState: () => undefined,
      setState: () => undefined,
    }),
  });
  window.eval(document.querySelector('script')?.textContent ?? '');
  const render = (attachments: Item[]): void => {
    const settings = { models: [], efforts: [], model: '', defaults: {}, profile: '' };
    const state = { items: [], approvals: [], prompts: [], settings, attachments };
    window.dispatchEvent(new window.MessageEvent('message', { data: { type: 'state', state } }));
  };
  const button = (text: string): HTMLButtonElement => {
    const found = [...document.querySelectorAll('button')].find((b) => b.textContent === text);
    if (found === undefined) {
      throw new Error(`ボタンが無い: ${text}`);
    }
    return found;
  };
  const field = (name: string): HTMLInputElement =>
    document.querySelector<HTMLInputElement>(`#imageSelect [name="${name}"]`)!;
  const enter = (name: string, value: string): void => {
    field(name).value = value;
    field(name).dispatchEvent(new window.Event('change'));
  };
  const fields = (): string[] => ['x', 'y', 'width', 'height'].map((name) => field(name).value);
  /** 画面上の表示の位置と大きさを決めて、canvasへポインタの操作を送る。 */
  const display = (left: number, top: number, shownWidth: number, shownHeight: number) => {
    const canvas = document.querySelector<HTMLCanvasElement>('#imageSelect canvas')!;
    canvas.getBoundingClientRect = () =>
      ({ left, top, width: shownWidth, height: shownHeight }) as DOMRect;
    return (type: string, clientX: number, clientY: number): void => {
      canvas.dispatchEvent(new window.MouseEvent(type, { clientX, clientY, bubbles: true }));
    };
  };
  return { dom, document, posted, drawn, encoded, render, button, enter, fields, display };
}

const item: Item = { id: 'att-1', name: 'a.png', size: '1KB', dataUrl: 'data:image/png;base64,AA' };

describe('添付欄の範囲の選択（Issue #2341）', () => {
  let ui: ReturnType<typeof setup>;

  beforeEach(() => {
    ui = setup();
  });

  it('選んでいない添付は全体を送ると示し、選ぶ画面を開ける', () => {
    ui.render([item]);

    expect(ui.document.querySelector('.note')?.textContent).toBe('全体を原寸で送る');
    ui.button('範囲を選ぶ').click();
    expect(ui.document.getElementById('imageSelect')?.getAttribute('role')).toBe('dialog');
  });

  it('入れた範囲と倍率で描いた画像と大きさを返す', () => {
    ui.render([item]);
    ui.button('範囲を選ぶ').click();
    ui.enter('x', '1260');
    ui.enter('y', '750');
    ui.enter('width', '640');
    ui.enter('height', '300');
    ui.enter('scale', '0.5');
    ui.button('この範囲を添付する').click();

    expect(ui.drawn.at(-1)).toEqual([1260, 750, 640, 300, 0, 0, 320, 150]);
    expect(ui.posted).toEqual([
      {
        type: 'selectAttachment',
        id: 'att-1',
        dataUrl: 'data:image/png;base64,320x150',
        region: {
          sourceWidth: 1920,
          sourceHeight: 1080,
          cropWidth: 640,
          cropHeight: 300,
          scale: 0.5,
        },
      },
    ]);
    expect(ui.document.getElementById('imageSelect')).toBeNull();
  });

  it('画像の外へはみ出す値と数でない値は、画像の内側へ直す', () => {
    ui.render([item]);
    ui.button('範囲を選ぶ').click();
    ui.enter('x', '1900');
    ui.enter('width', '500');
    ui.enter('height', '');
    ui.button('この範囲を添付する').click();

    expect(ui.posted).toMatchObject([{ region: { cropWidth: 20, cropHeight: 1080 } }]);
  });

  it('全体のまま原寸なら何も送らず閉じる', () => {
    ui.render([item]);
    ui.button('範囲を選ぶ').click();
    ui.button('この範囲を添付する').click();

    expect(ui.posted).toEqual([]);
    expect(ui.document.getElementById('imageSelect')).toBeNull();
  });

  it('Escapeは画面だけを閉じ、応答の中断へ伝えない', () => {
    let reached = 0;
    ui.document.addEventListener('keydown', () => {
      reached += 1;
    });
    ui.render([item]);
    ui.button('範囲を選ぶ').click();
    ui.document
      .getElementById('imageSelect')!
      .dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    expect(ui.document.getElementById('imageSelect')).toBeNull();
    expect(reached).toBe(0);
  });

  it('選んだ添付は送る内容を示し、全体に戻せる', () => {
    ui.render([{ ...item, note: '640×300に切り抜いて送る' }]);

    expect(ui.document.querySelector('.note')?.textContent).toBe('640×300に切り抜いて送る');
    ui.button('全体に戻す').click();
    expect(ui.posted).toEqual([{ type: 'resetAttachment', id: 'att-1' }]);
  });

  it('画面の文言は、漢字カナと英数字の間を空けない', () => {
    ui.render([item]);
    ui.button('範囲を選ぶ').click();

    const overlay = ui.document.getElementById('imageSelect')!;
    expect(overlay.getAttribute('aria-label')).toBe('a.pngの送る範囲を選ぶ');
    expect(overlay.querySelector('[role="status"]')?.textContent).toBe(
      '送る大きさは1920×1080（元は1920×1080）',
    );
  });

  it('画像を読み込めないときは画面を開かず、添付欄に理由を出し続ける', () => {
    ui = setup(1920, 1080, { isReadable: false });
    ui.render([item]);
    ui.button('範囲を選ぶ').click();

    const reason = '読み込めないため範囲を選べません。全体を原寸で送る';
    expect(ui.document.getElementById('imageSelect')).toBeNull();
    expect(ui.document.querySelector('.attachment [role="alert"]')?.textContent).toBe(reason);
    ui.render([item]);
    expect(ui.document.querySelector('.attachment .note')?.textContent).toBe(reason);
  });

  it.each([
    ['image/jpeg', 'image/jpeg'],
    ['image/webp', 'image/webp'],
    ['image/gif', 'image/png'],
    ['image/png', 'image/png'],
  ])('%sの添付は%sで書き出す', (input, output) => {
    ui.render([{ ...item, dataUrl: `data:${input};base64,AA` }]);
    ui.button('範囲を選ぶ').click();
    ui.enter('width', '100');
    ui.button('この範囲を添付する').click();

    expect(ui.encoded).toEqual([output]);
  });
});

describe('ドラッグでの範囲の指定（Issue #2341）', () => {
  // 1000×500の画像を、左上(10, 20)の位置に500×250で表示する
  function open() {
    const ui = setup(1000, 500);
    ui.render([item]);
    ui.button('範囲を選ぶ').click();
    const show = ui.display(10, 20, 500, 250);
    /** 表示の左上を原点にした座標で送る。 */
    const pointer = (type: string, x: number, y: number): void => show(type, x + 10, y + 20);
    const drag = (from: [number, number], to: [number, number]): void => {
      pointer('pointerdown', ...from);
      pointer('pointermove', ...to);
      pointer('pointerup', ...to);
    };
    const attachedRegion = (): unknown => {
      ui.button('この範囲を添付する').click();
      return (ui.posted[0] as { region: unknown } | undefined)?.region;
    };
    return { ui, pointer, drag, attachedRegion };
  }

  const region = (cropWidth: number, cropHeight: number) => ({
    sourceWidth: 1000,
    sourceHeight: 500,
    cropWidth,
    cropHeight,
    scale: 1,
  });

  it.each<[string, [number, number], [number, number]]>([
    ['左上から右下へ', [100, 50], [300, 150]],
    ['右下から左上へ', [300, 150], [100, 50]],
  ])('%sのドラッグは、画像の画素の矩形になる', (_name, from, to) => {
    const { ui, drag, attachedRegion } = open();
    drag(from, to);

    expect(ui.fields()).toEqual(['200', '100', '400', '200']);
    expect(attachedRegion()).toEqual(region(400, 200));
    expect(ui.drawn.at(-1)).toEqual([200, 100, 400, 200, 0, 0, 400, 200]);
  });

  it.each<[string, [number, number], string[]]>([
    ['右下の外', [900, 900], ['200', '100', '800', '400']],
    ['左上の外', [-900, -900], ['0', '0', '200', '100']],
  ])('画像の%sまでドラッグしても内側に収まる', (_name, to, expected) => {
    const { ui, drag, attachedRegion } = open();
    drag([100, 50], to);

    expect(ui.fields()).toEqual(expected);
    expect(attachedRegion()).toEqual(region(Number(expected[2]), Number(expected[3])));
  });

  it('ボタンを離した後の移動では範囲が変わらない', () => {
    const { ui, pointer, drag, attachedRegion } = open();
    drag([100, 50], [300, 150]);
    pointer('pointermove', 450, 200);

    expect(ui.fields()).toEqual(['200', '100', '400', '200']);
    expect(attachedRegion()).toEqual(region(400, 200));
  });

  it.each<[string, [number, number]]>([
    ['横だけ', [400, 50]],
    ['縦だけ', [100, 200]],
    ['ほぼ横だけ', [400, 51]],
    ['ほぼ縦だけ', [101, 200]],
    // 半分に縮めた表示では、画面の3pxが画像の6画素になる。画像の画素だけで数えると通る
    ['画面で縦に3pxだけずれて横へ', [400, 53]],
    ['画面で横に3pxだけずれて縦へ', [103, 200]],
  ])('%s動かしても範囲は変わらない', (_name, to) => {
    const { ui, drag } = open();
    drag([100, 50], to);

    expect(ui.fields()).toEqual(['0', '0', '1000', '500']);
    ui.button('この範囲を添付する').click();
    expect(ui.posted).toEqual([]);
  });

  it('画面で4px動かせば、細くても範囲になる', () => {
    const { ui, drag } = open();
    drag([100, 50], [400, 54]);

    expect(ui.fields()).toEqual(['200', '100', '600', '8']);
  });
});
