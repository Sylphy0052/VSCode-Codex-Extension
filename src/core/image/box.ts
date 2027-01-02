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
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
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
const GONE = '残っていない';
/** 作っている間の作業場所の名前の始まりと、使っている物が無いとみなすまでの時間。 */
const WORK = 'drawing-';
const WORK_MS = 60 * 60_000;
const NAME = /^[0-9a-f]{32}\.(?:png|jpg|webp)$/;

type PictureExtension = 'png' | 'jpg' | 'webp';
export interface Picture {
  data: Uint8Array;
  extension: PictureExtension;
}
/** 画像の元。CLIが渡した中身か、CLIが置いたファイル。 */
export type PictureSource = { data: Uint8Array } | { path: string };

export class PictureBox {
  /** root: 全部の会話の記録がある場所。 */
  constructor(
    private readonly root: string,
    private readonly folderOf: (conversationId: string) => string,
  ) {}

  /** 確かめてから写し、写した先を返す。使えない画像なら、理由を投げる。 */
  add(conversationId: string, source: PictureSource): string {
    const { data, extension } =
      'path' in source ? readPicture(realpathSync.native(source.path)) : toPicture(source.data);
    const folder = this.made(conversationId);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const name = `${createHash('sha256').update(data).digest('hex').slice(0, 32)}.${extension}`;
    const path = join(folder, name);
    const temporary = `${path}.tmp`;
    try {
      writeFileSync(temporary, data, { mode: 0o600 });
      renameSync(temporary, path);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    return path;
  }

  /**
   * AIが渡した場所の画像。読むのは、会話の作業場所と、この会話と引き継いだ前の会話（ancestors）の画像の控えだけ。
   * 作業場所が記録の場所を含んでいても、記録の中は控えだけを読む。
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
      real = realpathSync.native(resolve(cwd, local));
    } catch (error) {
      throw new Error(
        isMissing(error) ? 'その場所にファイルが無い' : 'その場所のファイルを確かめられない',
      );
    }
    const isOpen = isInside(cwd, real) && !isInside(this.root, real);
    if (!isOpen && ![conversationId, ...ancestors].some((id) => this.isMadeIn(id, real))) {
      throw new Error('会話の作業場所と、この会話と引き継いだ前の会話で作った画像の、外にある');
    }
    return readPicture(real);
  }

  /** 画像を作る間だけ使う、空の作業場所。使った側が消す。 */
  workFolder(conversationId: string): string {
    return mkdtempSync(join(this.folderOf(conversationId), WORK));
  }
  /**
   * 作っている途中でウィンドウが落ち、残った作業場所を消す。始めに呼ぶ。
   * 1枚は5分で打ち切るので、それよりずっと古い物は、どのウィンドウも使っていない。
   */
  sweep(conversationIds: readonly string[], now = Date.now()): void {
    for (const id of conversationIds) {
      const folder = this.folderOf(id);
      const names = attempt(() => readdirSync(folder)) ?? [];
      for (const path of names
        .filter((each) => each.startsWith(WORK))
        .map((n) => join(folder, n))) {
        attempt(() => {
          if (now - lstatSync(path).mtimeMs <= WORK_MS) return;
          rmSync(path, { recursive: true, force: true });
        });
      }
    }
  }

  /** 会話の項目にある画像の、今の場所。この会話の控えでなければ投げる。 */
  locate(conversationId: string, path: string): string {
    const name = basename(path);
    const own = join(this.made(conversationId), name);
    if (!NAME.test(name)) throw new Error(GONE);
    try {
      statSync(own);
    } catch (error) {
      // 読めないだけの物を、無いことにしない
      throw isMissing(error) ? new Error(GONE) : error;
    }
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
      const folder = join(realpathSync.native(this.folderOf(conversationId)), 'generated');
      return dirname(real) === folder && NAME.test(basename(real));
    } catch {
      return false; // 会話の記録が無い
    }
  }
  private made(conversationId: string): string {
    return join(this.folderOf(conversationId), 'generated');
  }
}

/** 1件を片付けられなくても、残りを続ける。次に開いたときにやり直す。 */
function attempt<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch {
    return undefined;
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
    if (realpathSync.native(real) !== real || now.ino !== opened.ino || now.dev !== opened.dev) {
      throw new Error('確かめている間に、ファイルが替わった');
    }
    if (opened.size > MAX_PICTURE) throw new Error(TOO_BIG);
    return toPicture(readFileSync(file));
  } finally {
    closeSync(file);
  }
}
