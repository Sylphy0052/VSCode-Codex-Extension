import { rm, rmdir } from 'node:fs/promises';
import { dirname } from 'node:path';

/** 削除の試行回数と間隔。閉じた直後はCLIがまだ記録を書いていることがある。 */
const ATTEMPTS = 3;
const RETRY_DELAY_MS = 500;

/**
 * 要約セッションの会話記録を消す（Issue #2923）。
 *
 * 要約は親の会話の写しを含むため、残すと会話の複製がディスクに残り続ける。消すのは
 * 指定したセッションIDの記録だけ。一時ディレクトリをcwdにして開くので、空になった
 * プロジェクトのフォルダーも片付ける。
 *
 * @returns 記録が残っていなければ`true`。
 */
export async function removeClaudeTranscript(
  resolve: (sessionId: string) => Promise<string | undefined>,
  sessionId: string,
  delayMs: number = RETRY_DELAY_MS,
): Promise<boolean> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await new Promise((done) => setTimeout(done, delayMs));
    }
    const filePath = await resolve(sessionId);
    if (filePath !== undefined) {
      // 消せなくても次の回で試し直し、残ったかは最後に確かめる
      await rm(filePath, { force: true }).catch(() => undefined);
      // 他の記録があるフォルダーは空でないので残る
      await rmdir(dirname(filePath)).catch(() => undefined);
    }
  }
  return (await resolve(sessionId)) === undefined;
}
