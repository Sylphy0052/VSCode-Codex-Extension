/** 例外から、画面に出す理由を取り出す。 */
export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
