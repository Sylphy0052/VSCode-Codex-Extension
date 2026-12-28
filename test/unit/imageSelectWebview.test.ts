/**
 * 添付欄の範囲の選択（Issue #2341）。`chatScript`の添付欄と差し込んだ選択画面を、jsdomで動かす。
 */

import { JSDOM } from 'jsdom';
import { beforeEach, describe, expect, it } from 'vitest';
import { chatScript } from '../../src/view/chatScript';
import { IMAGE_SELECT_SOURCE } from '../../src/view/imageSelectScript';

const START = '  function renderAttachments(list) {';
const END = '  /** 画像を読み込んで拡張機能側へ渡す。';

interface Item {
  id: string;
  name: string;
  size: string;
  dataUrl: string;
  note?: string;
}

function setup(width = 1920, height = 1080) {
  const dom = new JSDOM('<div id="attachments" hidden></div>');
  const { document } = dom.window;
  const posted: unknown[] = [];
  const drawn: unknown[][] = [];
  dom.window.HTMLCanvasElement.prototype.getContext = (() => ({
    clearRect: () => undefined,
    drawImage: (...args: unknown[]) => {
      drawn.push(args.slice(1));
    },
    fillRect: () => undefined,
    strokeRect: () => undefined,
  })) as never;
  dom.window.HTMLCanvasElement.prototype.toDataURL = function (type?: string) {
    return `data:${type ?? 'image/png'};base64,${String(this.width)}x${String(this.height)}`;
  };
  class FakeImage {
    naturalWidth = width;
    naturalHeight = height;
    onload: (() => void) | undefined;
    set src(_value: string) {
      this.onload?.();
    }
  }
  const source = chatScript('Codex', { mode: 'quickPick' });
  const block = source.slice(source.indexOf(START), source.indexOf(END));
  const render = new Function(
    'document',
    'vscode',
    'el',
    'Image',
    `let attachmentCount = 0;\n${IMAGE_SELECT_SOURCE}\n${block}\nreturn renderAttachments;`,
  )(
    document,
    { postMessage: (message: unknown) => posted.push(message) },
    (id: string) => document.getElementById(id),
    FakeImage,
  ) as (list: Item[]) => void;
  const button = (text: string): HTMLButtonElement => {
    const found = [...document.querySelectorAll('button')].find((b) => b.textContent === text);
    if (found === undefined) {
      throw new Error(`ボタンが無い: ${text}`);
    }
    return found;
  };
  const enter = (name: string, value: string): void => {
    const input = document.querySelector<HTMLInputElement>(`#imageSelect [name="${name}"]`)!;
    input.value = value;
    input.dispatchEvent(new dom.window.Event('change'));
  };
  return { dom, document, posted, drawn, render, button, enter };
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
    ui.render([{ ...item, note: '切り抜き 640×300を送る' }]);

    expect(ui.document.querySelector('.note')?.textContent).toBe('切り抜き 640×300を送る');
    ui.button('全体に戻す').click();
    expect(ui.posted).toEqual([{ type: 'resetAttachment', id: 'att-1' }]);
  });
});
