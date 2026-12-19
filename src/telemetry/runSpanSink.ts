import type { RunInterval } from './runSpans';

/**
 * 処理の区間の受け取り先（Issue #2433）。会話の側は送信先も設定も知らず、`extension.ts`が
 * 差し込んだ受け取り先へ渡すだけにする。差し込む前と無効の間は、区間を作らない。
 */
export interface RunSpanSink {
  /** 有効な設定の世代。無効なら`undefined`。設定が変わると値が変わる */
  activeGeneration(): number | undefined;
  accept(run: RunInterval): void;
}

let sink: RunSpanSink | undefined;

export function setRunSpanSink(next: RunSpanSink | undefined): void {
  sink = next;
}

export function runSpanGeneration(): number | undefined {
  return sink?.activeGeneration();
}

export function emitRunSpan(run: RunInterval): void {
  sink?.accept(run);
}
