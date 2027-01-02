/**
 * 発言に付ける画像。貼り付けた時に預かり、送る時に会話のフォルダーへ移す。
 *
 * images/<番号>.<種類>                          まだ送っていない物。古い物は消す
 * conversations/<会話>/images/<番号>.<種類>     送った物
 */
import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  IMAGE_TYPES,
  imageIds,
  imageMark,
  isImageId,
  MAX_IMAGE,
  MAX_IMAGE_TOTAL,
  MAX_IMAGES,
  numberImages,
  TOO_LARGE,
  type ImageExtension,
} from '../shared/images';
import { isMissing } from './files';

const MB = 1024 * 1024;
/** 送らないまま残った画像を消すまでの時間。 */
const UNSENT_MS = 7 * 24 * 60 * 60_000;

/** CLIへ渡す画像。 */
export interface ImageFile {
  path: string;
  type: string;
}
/** CLIへ渡す発言。 */
export interface Spoken {
  text: string;
  images: ImageFile[];
}

export class ImageBox {
  constructor(
    private readonly unsent: string,
    private readonly folderOf: (conversationId: string) => string,
  ) {}

  /** 預かって、文に入れる印を返す。使えない画像なら、理由を投げる。 */
  add(data: Uint8Array): string {
    if (data.length > MAX_IMAGE) throw new Error(TOO_LARGE);
    const extension = extensionOf(data);
    if (extension === undefined) {
      throw new Error('この形の画像は送れない。png・jpeg・gif・webpのどれかにする');
    }
    const id = `${randomBytes(6).toString('hex')}.${extension}`;
    mkdirSync(this.unsent, { recursive: true, mode: 0o700 });
    writeFileSync(join(this.unsent, id), data, { mode: 0o600, flag: 'wx' });
    return imageMark(id);
  }

  /** 文に付いた画像を送れない理由。会話を始める前なら、conversationIdは無い。 */
  whyNot(conversationId: string | undefined, text: string): string | undefined {
    const ids = imageIds(text);
    if (ids.length > MAX_IMAGES) {
      return `画像は1回に${MAX_IMAGES}枚まで。今は${ids.length}枚付いている`;
    }
    const found = ids.map((id) => this.find(conversationId, id));
    if (found.includes(undefined)) {
      return '付けた画像が残っていない。文の中の「［画像 …］」を消し、付け直す';
    }
    const total = found.reduce((sum, file) => sum + (file?.size ?? 0), 0);
    if (total > MAX_IMAGE_TOTAL) {
      const now = (total / MB).toFixed(1);
      return `画像は合わせて${MAX_IMAGE_TOTAL / MB}MBまで。今は${now}MBある`;
    }
    return undefined;
  }

  /** 文に付いた画像を、この会話の物にする。送れなければ、何も移さずに理由を返す。 */
  claim(conversationId: string, text: string): string | undefined {
    const reason = this.whyNot(conversationId, text);
    const ids = imageIds(text);
    if (reason !== undefined || ids.length === 0) return reason;
    const found = ids.map((id) => this.find(conversationId, id));
    const folder = this.folderOf(conversationId);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (const file of found) {
      if (file?.isUnsent === true) renameSync(file.path, join(folder, file.id));
    }
    return undefined;
  }

  /** 文に付いた画像を、引き継ぎ先の会話でも使えるように写す。残っていない物は、送る時に知らせる。 */
  copy(from: string, to: string, text: string): void {
    const found = imageIds(text).flatMap((id) => this.find(from, id) ?? []);
    if (found.length === 0) return;
    const folder = this.folderOf(to);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (const { id, path } of found) copyFileSync(path, join(folder, id));
  }

  /** CLIへ渡す形にする。画像が残っていなければ投げる。 */
  spoken(conversationId: string, text: string): Spoken {
    const images = imageIds(text).map((id) => {
      const file = this.find(conversationId, id);
      if (file === undefined) throw new Error('付けた画像が残っていないので、送るのをやめた');
      return { path: file.path, type: typeOf(id) };
    });
    return { text: numberImages(text), images };
  }

  /** 画面に出すための画像。残っていなければundefined。 */
  dataUrl(conversationId: string | undefined, id: string): string | undefined {
    const file = this.find(conversationId, id);
    return file === undefined ? undefined : `data:${typeOf(id)};base64,${base64Of(file.path)}`;
  }

  /** 送らないまま残った、古い画像を消す。 */
  sweep(now = Date.now()): void {
    let names: string[];
    try {
      names = readdirSync(this.unsent);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    for (const name of names.filter(isImageId)) {
      const path = join(this.unsent, name);
      if (now - (statOf(path)?.mtimeMs ?? now) > UNSENT_MS) rmSync(path, { force: true });
    }
  }

  private find(
    conversationId: string | undefined,
    id: string,
  ): { id: string; path: string; size: number; isUnsent: boolean } | undefined {
    if (!isImageId(id)) return undefined;
    const folders = [
      ...(conversationId === undefined ? [] : [this.folderOf(conversationId)]),
      this.unsent,
    ];
    for (const folder of folders) {
      const path = join(folder, id);
      const size = statOf(path)?.size;
      if (size !== undefined) return { id, path, size, isUnsent: folder === this.unsent };
    }
    return undefined;
  }
}

export function base64Of(path: string): string {
  return readFileSync(path).toString('base64');
}

function statOf(path: string): { size: number; mtimeMs: number } | undefined {
  try {
    return statSync(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function typeOf(id: string): string {
  return IMAGE_TYPES[id.slice(id.lastIndexOf('.') + 1) as ImageExtension];
}

/** 中身の始めを見て決める。名前や、画面が言う種類は信じない。 */
export function extensionOf(data: Uint8Array): ImageExtension | undefined {
  const head = Buffer.from(data.subarray(0, 12)).toString('latin1');
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
  if (head.startsWith('\xff\xd8\xff')) return 'jpg';
  if (/^GIF8[79]a/.test(head)) return 'gif';
  return /^RIFF[\s\S]{4}WEBP/.test(head) ? 'webp' : undefined;
}
