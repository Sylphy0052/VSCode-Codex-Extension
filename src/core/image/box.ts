/**
 * AIが作った画像の控えと、直すために渡す画像の読み取り。
 *
 * conversations/<会話>/generated/<中身から決めた名前>.<種類>
 * conversations/<会話>/drawing-…/   作っている間だけの作業場所（desk.ts）
 *
 * 名前を中身から決めるので、同じ画像を何度写しても1つになる。
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fromWslPath } from '../../shared/htmlPaths';
import { IMAGE_TYPES, MAX_PICTURE } from '../../shared/images';
import { isInside, isMissing } from '../files';
import { extensionOf } from '../images';

const TOO_BIG = `画像が大きすぎる。1枚${MAX_PICTURE / (1024 * 1024)}MBまで`;
const NOT_PICTURE = '中身が画像ではない。png・jpeg・webpのどれかにする';
const NAME = /^[0-9a-f]{32}\.(?:png|jpg|webp)$/;

type PictureExtension = 'png' | 'jpg' | 'webp';
export interface Picture {
  data: Uint8Array;
  extension: PictureExtension;
}
/** 画像の元。CLIが渡した中身か、CLIが置いたファイル。 */
export type PictureSource = { data: Uint8Array } | { path: string };

export class PictureBox {
  constructor(private readonly folderOf: (conversationId: string) => string) {}

  /** 確かめてから写し、写した先を返す。使えない画像なら、理由を投げる。 */
  add(conversationId: string, source: PictureSource): string {
    const { data, extension } =
      'path' in source ? readPicture(realpathSync(source.path)) : toPicture(source.data);
    const folder = this.made(conversationId);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const name = `${createHash('sha256').update(data).digest('hex').slice(0, 32)}.${extension}`;
    const path = join(folder, name);
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, data, { mode: 0o600 });
    renameSync(temporary, path);
    return path;
  }

  /**
   * AIが渡した場所の画像。読むのは、会話の作業場所・この会話の保存領域・引き継いだ前の会話（ancestors）の画像の控えだけ。
   * 使えなければ、理由を投げる。
   */
  pick(
    conversationId: string,
    cwd: string,
    path: string,
    ancestors: readonly string[] = [],
  ): Picture {
    const local = fromWslPath(path);
    // Windowsでは、確かめるだけで、その名前のサーバーへ利用者の認証を送る
    if (/^[\\/]{2}/.test(local)) throw new Error('ほかの機械の画像は使えない');
    let real: string;
    try {
      real = realpathSync(resolve(cwd, local));
    } catch (error) {
      throw new Error(
        isMissing(error) ? 'その場所にファイルが無い' : 'その場所のファイルを確かめられない',
      );
    }
    const isOwn = [cwd, this.folderOf(conversationId)].some((folder) => isInside(folder, real));
    if (!isOwn && !ancestors.some((id) => this.isMadeIn(id, real))) {
      throw new Error('会話の作業場所と、この会話と引き継いだ前の会話で作った画像の、外にある');
    }
    return readPicture(real);
  }

  /** 画像を作る間だけ使う、空の作業場所。使った側が消す。 */
  workFolder(conversationId: string): string {
    return mkdtempSync(join(this.folderOf(conversationId), 'drawing-'));
  }

  /** 会話の項目にある画像の、今の場所。この会話の控えでなければ投げる。 */
  locate(conversationId: string, path: string): string {
    const name = basename(path);
    const own = join(this.made(conversationId), name);
    if (!NAME.test(name) || !existsSync(own)) throw new Error('残っていない');
    return own;
  }

  /** 画面に出すための中身。大きいので、待つ間も拡張機能を止めない。 */
  async read(
    conversationId: string,
    path: string,
  ): Promise<{ data: Uint8Array<ArrayBuffer>; mime: string }> {
    const bytes = await readFile(this.locate(conversationId, path));
    const { extension } = toPicture(bytes);
    // VS Codeは、Bufferのままだと1バイトずつのJSONにして渡す
    return { data: new Uint8Array(bytes), mime: IMAGE_TYPES[extension] };
  }

  /** realが、その会話の画像の控えそのものか。控えのフォルダーが、外へのリンクに替わっていたら違う。 */
  private isMadeIn(conversationId: string, real: string): boolean {
    try {
      const folder = join(realpathSync(this.folderOf(conversationId)), 'generated');
      return dirname(real) === folder && NAME.test(basename(real));
    } catch {
      return false; // 会話の記録が無い
    }
  }
  private made(conversationId: string): string {
    return join(this.folderOf(conversationId), 'generated');
  }
}

function toPicture(data: Uint8Array): Picture {
  if (data.length > MAX_PICTURE) throw new Error(TOO_BIG);
  const extension = extensionOf(data);
  if (extension === undefined || extension === 'gif') throw new Error(NOT_PICTURE);
  return { data, extension };
}

/** realは、リンクをたどり終えた場所。確かめた物と違う物を読まないよう、開いた物そのものを確かめる。 */
function readPicture(real: string): Picture {
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants;
  const file = openSync(real, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = fstatSync(file);
    if (!opened.isFile()) throw new Error('ふつうのファイルではない');
    // 確かめてから開くまでに、途中のフォルダーをリンクに替えられていないか
    const now = statSync(real);
    if (realpathSync(real) !== real || now.ino !== opened.ino || now.dev !== opened.dev) {
      throw new Error('確かめている間に、ファイルが替わった');
    }
    if (opened.size > MAX_PICTURE) throw new Error(TOO_BIG);
    return toPicture(readFileSync(file));
  } finally {
    closeSync(file);
  }
}
