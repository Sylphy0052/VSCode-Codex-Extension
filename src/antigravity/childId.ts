/**
 * Antigravityの子（subagent）の操作を、通知の`toolCallId`から見分ける（Issue #2713）。
 *
 * agyは、承認の要る子の操作だけを、親と同じ会話IDのまま`<子の会話ID>:<操作のID>`の形で知らせる
 * （agy 1.5.32と1.6.2の実測）。承認の要らない子の操作は届かない。
 */

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const CHILD_CALL = new RegExp(`^(${UUID}):.`, 'iu');
const CONVERSATION_ID = new RegExp(`^${UUID}$`, 'iu');

/** agyの会話IDの形か。記録の場所をIDから組み立てる前に確かめる。 */
export function isConversationId(value: string): boolean {
  return CONVERSATION_ID.test(value);
}

/** 子の操作なら子の会話ID。親の操作なら`undefined`。 */
export function childIdOf(toolCallId: string): string | undefined {
  return CHILD_CALL.exec(toolCallId)?.[1];
}
