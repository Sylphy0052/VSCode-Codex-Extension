// 試験で付ける画像を作る。どれも1色で塗り、読めたかを色で確かめる。
import { randomFillSync } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

const MB = 1024 * 1024;
export const COLORS = {
  赤: [220, 30, 30],
  青: [30, 30, 220],
  緑: [20, 160, 40],
  黄: [250, 220, 0],
  黒: [0, 0, 0],
};

function chunk(name, data) {
  const body = Buffer.concat([Buffer.from(name), data]);
  const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
  length.writeUInt32BE(data.length);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, sum]);
}
function encodePng(size, rows, extra = []) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2], 8);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    ...extra,
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
export function png(color, size = 96) {
  const row = Buffer.from([0, ...Array.from({ length: size }, () => COLORS[color]).flat()]);
  return encodePng(size, Buffer.concat(Array.from({ length: size }, () => row)));
}

/** ちょうど `bytes` の大きさの、青いざらざらのpng。圧縮が効かないので、中身も大きい。 */
export function bigPng(bytes) {
  const size = Math.floor(Math.sqrt((bytes * 0.97) / 3));
  const line = 1 + size * 3;
  const rows = randomFillSync(Buffer.alloc(line * size));
  for (let y = 0; y < size; y += 1) {
    rows[y * line] = 0;
    for (let x = 0; x < size; x += 1) {
      const at = y * line + 1 + x * 3;
      rows[at] >>= 2;
      rows[at + 1] >>= 2;
      rows[at + 2] |= 192;
    }
  }
  const image = encodePng(size, rows);
  // 足りない分は、読み飛ばされる注記で埋める
  const rest = bytes - image.length - 12;
  if (rest < 0) throw new Error(`大きすぎる: ${image.length}`);
  return encodePng(size, rows, [chunk('teXt', Buffer.alloc(rest, 'a'))]);
}
export const LIMITS = { one: 5 * MB, total: 10 * MB };

/** 圧縮しない形のgif。1画素を1バイトの符号で書き、辞書が育つ前に毎回消す。 */
export function gif(color, size = 96) {
  const table = Buffer.alloc(128 * 3);
  table.set(COLORS[color]);
  const codes = [];
  for (let at = 0; at < size * size; at += 1) {
    if (at % 100 === 0) codes.push(128);
    codes.push(0);
  }
  codes.push(129);
  const blocks = [];
  for (let at = 0; at < codes.length; at += 255) {
    const part = codes.slice(at, at + 255);
    blocks.push(Buffer.from([part.length, ...part]));
  }
  const [low, high] = [size & 255, size >> 8];
  return Buffer.concat([
    Buffer.from('GIF89a'),
    Buffer.from([low, high, low, high, 0xf6, 0, 0]),
    table,
    Buffer.from([0x2c, 0, 0, 0, 0, low, high, low, high, 0, 7]),
    ...blocks,
    Buffer.from([0, 0x3b]),
  ]);
}

/** jpegとwebpは、VS Codeの画面に描かせて作る。 */
export async function drawn(page, type, color, size = 96) {
  const url = await page.evaluate(
    ([kind, [r, g, b], side]) => {
      const canvas = document.createElement('canvas');
      canvas.width = side;
      canvas.height = side;
      const pen = canvas.getContext('2d');
      pen.fillStyle = `rgb(${r}, ${g}, ${b})`;
      pen.fillRect(0, 0, side, side);
      return canvas.toDataURL(kind, 0.95);
    },
    [type, COLORS[color], size],
  );
  if (!url.startsWith(`data:${type};`)) throw new Error(`${type}を作れない`);
  return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
}
