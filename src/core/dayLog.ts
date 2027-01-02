/** 日付ごとのファイル（`YYYY-MM-DD.jsonl`）へ、1つのウィンドウの記録を順に足す。 */
import { appendFile, mkdir } from 'node:fs/promises';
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
    await appendFile(join(folder, `${day}.jsonl`), text);
  }
}
