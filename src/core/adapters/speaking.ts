/** 会話間のツールの許可。CLIの許可の要求を使って利用者に聞き、許可した1回だけを通す。 */
import type { AgentEvent, ToolLink } from '../agent';
import type { Raw } from './raw';

/** 送る前に利用者へ聞くツール。ほかのツールは聞かずに通す。 */
export const SEND = 'send_message';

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
