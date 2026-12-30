/**
 * 会話の記録が変わったことを、全部のウィンドウへ知らせる。
 * 会話ごとに見張るとOSの監視の数を使い切るので、1つのフォルダーだけを見張る。
 * 知らせは早く気づくための物で、届かないことがある。受け取る側は、定期の照合もする。
 */
import { mkdirSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { join } from 'node:path';

/** 続けて届いた知らせを1回にまとめる時間。 */
export const GATHER_MS = 100;

export class ChangeSignal {
  constructor(private readonly dir: string) {}

  send(): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(this.dir, 'changed'), String(Date.now()), { mode: 0o600 });
    } catch {
      // 知らせられなくても記録は書けている。ほかのウィンドウは、定期の照合で気づく
    }
  }

  watch(onChange: () => void): SignalWatch {
    return new SignalWatch(this.dir, onChange);
  }
}

export class SignalWatch {
  private watcher: FSWatcher | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly dir: string,
    private readonly onChange: () => void,
  ) {
    this.ensure();
  }

  /** 見張りを始められなかったか、途中で止まっていれば、もう一度始める。定期的に呼ぶ。 */
  ensure(): void {
    if (this.watcher !== undefined) return;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const watcher = watch(this.dir, () => {
        this.timer ??= setTimeout(() => {
          this.timer = undefined;
          this.onChange();
        }, GATHER_MS);
      });
      watcher.on('error', () => this.stop());
      this.watcher = watcher;
    } catch {
      // OSの監視の数が上限に達しているときなど。定期の照合は続くので、次に呼ばれたときに試す
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.stop();
  }

  private stop(): void {
    this.watcher?.close();
    this.watcher = undefined;
  }
}
