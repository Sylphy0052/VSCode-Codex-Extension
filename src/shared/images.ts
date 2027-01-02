/**
 * 発言に付けた画像の印。画像は印の形で文に入れる。待ち行列、ほかのウィンドウへの依頼、
 * 書きかけの保存のどれも文だけを運べばよく、印を消せば画像も外れる。
 */
export const IMAGE_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
} as const;
const MB = 1024 * 1024;
export const MAX_IMAGE = 5 * MB;
export const MAX_IMAGES = 5;
export const MAX_IMAGE_TOTAL = 10 * MB;
/** AIが作った画像と、直すために渡す画像の、1枚の上限。 */
export const MAX_PICTURE = 30 * MB;
export const TOO_LARGE = `画像が大きすぎる。1枚${MAX_IMAGE / MB}MBまで`;

export type ImageExtension = keyof typeof IMAGE_TYPES;

const MARK = /［画像 ([0-9a-f]{12}\.(?:png|jpg|gif|webp))］/g;
const ID = /^[0-9a-f]{12}\.(?:png|jpg|gif|webp)$/;

/** ファイルの名前にも使うので、形を必ず確かめる。 */
export function isImageId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value);
}
export function imageMark(id: string): string {
  return `［画像 ${id}］`;
}
/** 文に付いている画像。同じ物は1つに数える。 */
export function imageIds(text: string): string[] {
  return [...new Set([...text.matchAll(MARK)].map(([, id = '']) => id))];
}
/** 印を「［画像 1］」のように、付けた順の番号へ替える。 */
export function numberImages(text: string): string {
  const ids = imageIds(text);
  return text.replace(MARK, (_, id: string) => `［画像 ${ids.indexOf(id) + 1}］`);
}
/** 画像を外した文。 */
export function dropImage(text: string, id: string): string {
  return text.replaceAll(imageMark(id), '');
}
