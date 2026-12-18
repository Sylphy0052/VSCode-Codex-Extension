import type { TurnUsageReport } from './turnUsageReport';

/**
 * ターンごとの利用量の受け取り先（Issue #2432）。各CLIのセッションはvscodeに依らないので、
 * 保存先（拡張機能の保存領域）への書き込みは`extension.ts`が差し込む。差し込む前は捨てる。
 */
let sink: ((report: TurnUsageReport) => void) | undefined;

export function setTurnUsageSink(next: ((report: TurnUsageReport) => void) | undefined): void {
  sink = next;
}

/** 受け取り先が失敗しても、呼び出し側（ターンの終了処理）へ例外を投げない。 */
export function emitTurnUsage(report: TurnUsageReport): void {
  try {
    sink?.(report);
  } catch {
    // 集計の失敗で会話の処理を止めない。書き込みの失敗は受け取り先が記録する
  }
}
