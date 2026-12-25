import * as fs from 'node:fs/promises';

/**
 * 「この変更を戻す」（issue #291）の書き込み口（Issue #1170）。
 *
 * 確認モーダルの応答待ちは不定長で、その間に対象の親ディレクトリがワークスペース外への
 * symlinkへ差し替わると、同じ絶対パス文字列が別の実体を指す。パスで検査してパスで開き直す
 * 形では、検査した対象と書く対象が別物になりうる（`secondOpinion/untracked.ts` の読み取り側と
 * 同じ穴）。ここでは、検査した時点の実体の識別子（`dev`/`ino`）を控え、開いたfdの `fstat` と
 * 一致したときだけ、**そのfdから読み、そのfdへ書く**。
 *
 * `vscode` には依存しない。テストではフェイクを差し替える。
 */

/** 実体の識別子。同じデバイス上で同じinodeなら同じ実体。 */
export interface FileIdentity {
  dev: number;
  ino: number;
}

export function sameFileIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** `rewrite` に渡す判断。現在の内容を見て、書く内容を返すか理由付きで断る。 */
export type RewriteDecision = { ok: true; content: string } | { ok: false; reason: string };

export type RewriteOutcome =
  /** 同じ実体だったので、`next` が返した内容を書いた。 */
  | { kind: 'written' }
  /** 開いた実体が検査時と違う（差し替え）。何も書いていない。 */
  | { kind: 'changed' }
  /** 開いた実体が通常ファイルではない。何も書いていない。 */
  | { kind: 'not-a-file' }
  /** `next` が断った（内容が想定と違う等）。何も書いていない。 */
  | { kind: 'aborted'; reason: string };

export interface RevertFilePort {
  /** 実体の識別子。存在しなければ `undefined`。 */
  identify(absolutePath: string): Promise<FileIdentity | undefined>;
  /**
   * 開いた実体が `expected` と同じときだけ、現在の内容を `next` に渡し、返った内容で
   * 同じfdの中身を置き換える。`next` が断れば何も書かない。開けなければ投げる。
   * 書けなければ元の内容へ返してから投げる（Issue #2847）。
   */
  rewrite(
    absolutePath: string,
    expected: FileIdentity,
    next: (current: string) => RewriteDecision,
  ): Promise<RewriteOutcome>;
  /** 無いときだけ作る（`wx`）。既にあれば投げる。書けなければ、作ったファイルを消して投げる。 */
  createNew(absolutePath: string, content: string): Promise<void>;
}

/** `replaceContent` が使う、開いたファイルの操作。 */
export interface RewritableHandle {
  write(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesWritten: number }>;
  truncate(length: number): Promise<void>;
  sync(): Promise<void>;
}

async function writeAll(handle: RewritableHandle, buffer: Buffer, position: number): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(
      buffer,
      offset,
      buffer.length - offset,
      position + offset,
    );
    offset += bytesWritten;
  }
}

/**
 * 書いた分を確定させ、遅れて返る容量不足（NFSやquota）をここで受け取る。
 * 同期に対応しないファイルシステムでは、確定を待たずに進む。
 */
async function settle(handle: RewritableHandle): Promise<void> {
  try {
    await handle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EINVAL' && code !== 'ENOSYS' && code !== 'ENOTSUP') {
      throw error;
    }
  }
}

/**
 * 開いたファイルの中身を `original` から `content` へ置き換える。書けなければ `original` へ返して投げる。
 *
 * 先に空にすると、容量不足で書けなかったときに内容を失う（Issue #2847）。そこで、増える分を末尾へ
 * 書いて容量を確保してから、元の範囲を上書きする。確保の間は元の範囲に触れないので、容量が
 * 足りなければ長さを戻すだけで済む。縮めるのは、上書きが確定した後の最後にする。
 */
export async function replaceContent(
  handle: RewritableHandle,
  original: Buffer,
  content: Buffer,
): Promise<void> {
  let overwriting = false;
  try {
    if (content.length > original.length) {
      await writeAll(handle, content.subarray(original.length), original.length);
      await settle(handle);
    }
    overwriting = true;
    await writeAll(handle, content.subarray(0, original.length), 0);
    await settle(handle);
    if (content.length < original.length) {
      await handle.truncate(content.length);
    }
  } catch (error) {
    const failures = await restoreOriginal(handle, original, overwriting);
    if (failures.length > 0) {
      throw new Error(
        `${messageOf(error)}。元の内容へ返せませんでした。ファイルの内容を確かめてください（${failures.map(messageOf).join('、')}）`,
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * 元の長さと内容へ返し、返せなかった理由を並べて返す（空なら返せた）。
 * 長さを戻せなくても、上書きを始めていたら元の範囲の書き戻しは試す。
 */
async function restoreOriginal(
  handle: RewritableHandle,
  original: Buffer,
  overwritten: boolean,
): Promise<unknown[]> {
  const failures: unknown[] = [];
  try {
    await handle.truncate(original.length);
  } catch (error) {
    failures.push(error);
  }
  if (overwritten) {
    try {
      await writeAll(handle, original, 0);
      await settle(handle);
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

/** `run` の後に必ず閉じる。`run` が失敗していれば、閉じる失敗より `run` の理由を優先して伝える。 */
async function closeAfter<T>(handle: fs.FileHandle, run: () => Promise<T>): Promise<T> {
  let result: T;
  try {
    result = await run();
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
  await handle.close();
  return result;
}

/**
 * `handle` で作ったファイルを消す。同じパスが別の実体に替わっていれば触らない。
 * 閉じた後ではinodeが使い回されて別のファイルと取り違えうるため、閉じる前に呼ぶ。
 */
async function removeCreated(handle: fs.FileHandle, absolutePath: string): Promise<void> {
  const created = await handle.stat();
  let now: FileIdentity;
  try {
    now = await fs.lstat(absolutePath);
  } catch (error) {
    // 無いと確かめられたときだけ済んだことにする。ほかの失敗は、残ったかもしれないと知らせる
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw error;
  }
  if (sameFileIdentity(created, now)) {
    await fs.rm(absolutePath, { force: true });
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 実ファイルシステム向けの実装。
 *
 * `open` は最後の要素がsymlinkならたどるが、その場合 `fstat` の `dev`/`ino` は控えた実体と
 * 一致しないため `changed` になる。親ディレクトリの差し替えも同じ理由で捕まえられる。
 * `open` と `fstat` の間には差し替えの余地が無い（fdは開いた実体に固定される）。
 */
export const nodeRevertFilePort: RevertFilePort = {
  async identify(absolutePath) {
    try {
      const stat = await fs.lstat(absolutePath);
      return { dev: stat.dev, ino: stat.ino };
    } catch {
      return undefined;
    }
  },

  async rewrite(absolutePath, expected, next) {
    const handle = await fs.open(absolutePath, 'r+');
    return closeAfter<RewriteOutcome>(handle, async () => {
      const stat = await handle.stat();
      if (!sameFileIdentity({ dev: stat.dev, ino: stat.ino }, expected)) {
        return { kind: 'changed' };
      }
      if (!stat.isFile()) {
        return { kind: 'not-a-file' };
      }
      const original = await handle.readFile();
      const decided = next(original.toString('utf8'));
      if (!decided.ok) {
        return { kind: 'aborted', reason: decided.reason };
      }
      await replaceContent(handle, original, Buffer.from(decided.content, 'utf8'));
      return { kind: 'written' };
    });
  },

  async createNew(absolutePath, content) {
    const handle = await fs.open(absolutePath, 'wx');
    await closeAfter(handle, async () => {
      try {
        await writeAll(handle, Buffer.from(content, 'utf8'), 0);
        await settle(handle);
      } catch (error) {
        // 書きかけを残すと、空きができた後にやり直しても「既にある」で失敗する（Issue #2847）
        try {
          await removeCreated(handle, absolutePath);
        } catch (removeError) {
          throw new Error(
            `${messageOf(error)}。書きかけのファイルを消せませんでした（${messageOf(removeError)}）`,
            { cause: error },
          );
        }
        throw error;
      }
    });
  },
};
