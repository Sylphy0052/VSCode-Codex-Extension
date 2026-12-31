/** 会話が、頼まれたことをできない理由と、次にすることの案内。 */
export const NEWER_PLAN = '新しい版が届いている。最新の版に答える';
export const NEWER_REQUEST = '計画が届いている。読んでから、計画への指摘として送る';
export const NO_PLAN_IMAGES = '計画への指摘に画像は付けられない。画像を外して送る';
export const NO_PLAN_COMMAND =
  '計画への返事を待っている間は、`/`コマンドを動かせない。先に計画へ答える';
export const CUT_OFF = '前回は作業の途中で閉じた。続けるときは「続けて」と送る';
export const NO_SESSION =
  'CLIの側に会話が残っていないので、届いたことにできない。「確かめて送り直す」を押す';
export const ALREADY_STOPPING =
  '計画への返事を待つため、もう止めている途中。返事の後に始まる作業は、始まってから中断する';

/** できなかった理由。できたときはundefinedを返す。 */
export type Refusal = string | undefined;
