/** 日付ごとのファイル（`YYYY-MM-DD.jsonl`）へ、1つのウィンドウの記録を順に足す。 */
import { mkdir, open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { redact } from './redact';

/** 書けなくても投げず、初めの1回だけ知らせる。 */
export class DayLog {
  private last: Promise<void> = Promise.resolve();
  private hasWarned = false;

  constructor(
    /** 書く場所。書くたびに読む。無ければ書かず、使えなければ投げる。 */
    private readonly folder: () => string | undefined,
    private readonly warn: (reason: string) => void,
  ) {}

  add(day: string, lines: readonly object[]): void {
    this.last = this.last
      .then(() => this.write(day, lines))
      .catch((error: unknown) => {
        if (this.hasWarned) return;
        this.hasWarned = true;
        this.warn(redact(error instanceof Error ? error.message : String(error)));
      });
  }

  /** 今までに足した物を、書き終えるか諦めるまで待つ。 */
  settled(): Promise<void> {
    return this.last;
  }

  private async write(day: string, lines: readonly object[]): Promise<void> {
    const folder = this.folder();
    if (folder === undefined) return;
    await mkdir(folder, { recursive: true });
    // ほかのウィンドウも同じファイルへ足すので、1回で書く
    const text = lines.map((line) => `${JSON.stringify(line)}\n`).join('');
    const file = await open(join(folder, `${day}.jsonl`), 'a+');
    try {
      await file.appendFile(`${(await isCut(file)) ? '\n' : ''}${text}`);
    } finally {
      await file.close();
    }
  }
}

/** 前の行が書きかけで終わっているか。そのまま足すと、次の行までつながって読めなくなる。 */
async function isCut(file: FileHandle): Promise<boolean> {
  const { size } = await file.stat();
  if (size === 0) return false;
  const { buffer } = await file.read(Buffer.alloc(1), 0, 1, size - 1);
  return buffer.toString('latin1') !== '\n';
}
