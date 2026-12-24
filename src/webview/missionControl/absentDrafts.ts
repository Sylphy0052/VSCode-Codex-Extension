/** 一覧から消えた会話の下書きを残す件数。会話は一時的に消えて戻ることがあるので、すぐには捨てない。 */
export const MAX_ABSENT_DRAFTS = 20;

/** 一覧に無い会話の下書きが増え続けないよう、上限を超えた分を、最後に書いたのが古い順に捨てる。 */
export function pruneAbsentDrafts(
  byKey: Map<string, { isSending: boolean }>,
  listedKeys: ReadonlySet<string>,
): void {
  const absent = [...byKey]
    .filter(([key, draft]) => !listedKeys.has(key) && !draft.isSending)
    .map(([key]) => key);
  for (const key of absent.slice(0, -MAX_ABSENT_DRAFTS)) byKey.delete(key);
}
