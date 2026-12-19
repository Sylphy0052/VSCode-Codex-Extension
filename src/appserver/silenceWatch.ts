import { appendNotice, hasReconnectNotice, RECONNECT_NOTICE_ID, type ChatState } from './chatState';

/**
 * ローカルの推論先から何も届かないとき、会話へ知らせるまでの時間（Issue #2630）。
 *
 * Codexは無音のまま300秒たつまで通知を出さない（実測: codex-cli 0.177.3）。Mission Controlの
 * 「停滞」の設定は既定が5分で、使うとCodexの通知と同時になるため、短い値を別に持つ。
 * 知らせるだけで応答は止めないので、モデルの読み込みが長いときに出ても会話は続く。
 */
export const SILENCE_NOTICE_MS = 60_000;

const SILENCE_NOTICE_TEXT =
  `推論先から${String(SILENCE_NOTICE_MS / 1000)}秒以上応答が来ていない。` +
  'モデルの読み込みや長い入力の処理に時間がかかっている場合もある。待てない場合は中断ボタンで止める';

/** 推論先の応答だけを待っているか。承認・質問への回答待ちと、ツールの実行中は含めない。 */
function awaitsInference(state: ChatState): boolean {
  return (
    state.busy &&
    state.approvals.length === 0 &&
    state.prompts.length === 0 &&
    !state.items.some(
      (item) =>
        item.turnId !== undefined && item.turnId === state.turnId && item.status === 'inProgress',
    )
  );
}

/** 推論先の無音を見張り、続いたら会話へ注記を出す。応答が進むと`applyEvent`が注記を消す。 */
export class SilenceWatch {
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly getState: () => ChatState,
    private readonly onSilent: (next: ChatState) => void,
  ) {}

  /** 状態が変わるたびに呼ぶ。見張りの途中なら、経過時間はそのまま数え続ける。 */
  observe(): void {
    const state = this.getState();
    if (!awaitsInference(state) || hasReconnectNotice(state)) {
      this.stop();
      return;
    }
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.onSilent(appendNotice(this.getState(), RECONNECT_NOTICE_ID, SILENCE_NOTICE_TEXT));
    }, SILENCE_NOTICE_MS);
  }

  /** 推論先から何か届いた。経過時間を数え直す。 */
  restart(): void {
    this.stop();
    this.observe();
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
