/** 会話間のツールの許可。CLIの許可の要求を使って利用者に聞き、許可した1回だけを通す。 */
import type { AgentEvent, ToolLink } from '../agent';
import type { Raw } from './raw';

/** 送る前に利用者へ聞くツール。ほかのツールは聞かずに通す。 */
export const SEND = 'send_message';
/** ふつうの会話で、計画の承認を利用者に求めるツール。 */
export const APPROVE = 'request_plan_approval';
/** 計画への返事を待つ間に、道具を断る理由。AIが読む。 */
export const FROZEN_REASON =
  '利用者が計画に答えるまで、道具は使えない。再試行や別の方法は試さず、応答を終えて返事を待つ。';
/** 承認のツールの返事がCLIに渡ったと分からないとき、応答を止めるまで待つ長さ。 */
export const REPLY_WAIT_MS = 5_000;
/** 止めた作業が残っていないかを確かめるまでの長さ。 */
export const STOP_WAIT_MS = 5_000;
/** CLIを止めてから、返事を待つ間の印を消すまでの長さ。 */
export const SWEEP_MS = 30_000;
export const UNGUARDED =
  '計画への返事を待つ間、変更を止める見張りが動いたことを確かめられないので、止めた。返事を送ると、続きから始める。';
export const STILL_WORKING =
  '計画への返事を待つ間、止まらない作業があるので、CLIごと止めた。返事を送ると、続きから始める。';

type Permission = Pick<
  Extract<AgentEvent, { type: 'permission' }>,
  'title' | 'detail' | 'isSpeaking'
>;

/** 利用者に聞く内容。聞かずに通す物はundefined。断る理由があるときも通し、ツールが理由を返す。 */
export function toSpeaking(
  tools: ToolLink,
  tool: string,
  args: Raw,
): (Permission & { isSpeaking: true }) | undefined {
  const review = tool === SEND ? tools.review(args) : undefined;
  return review === undefined ? undefined : { ...review, isSpeaking: true };
}
