import type { AttentionKind, ReplyStep, ReplyView } from '../../shared/model';

/** 3つの段のうち、どこまで済んだか。 */
const DONE: Record<ReplyStep, number> = {
  sent: 1,
  unknown: 1,
  missed: 1,
  silent: 1,
  delivered: 2,
  stopped: 2,
  resumed: 3,
};

export interface ReplyStepsProps {
  reply: ReplyView;
  kind: AttentionKind;
  onRedeliver(send: boolean): void;
}

/** 送った返事の経過。断った返事では、実行しなかったことを示す。 */
export function ReplySteps({ reply, kind, onRedeliver }: ReplyStepsProps) {
  const { step, isNo, reason, text } = reply;
  const end = !isNo ? '作業が再開した' : kind === 'plan' ? '差し戻した' : '許可しなかった';
  // 断る返事は、届けば終わり
  const done = isNo && step === 'delivered' ? 3 : DONE[step];
  return (
    <section>
      <ol class="steps" aria-live="polite">
        {['送った', '届いた', end].map((name, at) => (
          <li key={name} class={at < done ? 'on' : undefined}>
            {at < done ? '✓ ' : ''}
            {name}
            {at >= done && <span class="small">（まだ）</span>}
          </li>
        ))}
      </ol>
      {isNo && done === 3 && (
        <p>
          {kind === 'plan'
            ? 'この版は実行していない。次の版が届いたら、ここに出る'
            : 'この操作は実行していない'}
        </p>
      )}
      {step === 'stopped' && (
        <p class="refused" role="alert">
          届いた後に、作業が止まった
        </p>
      )}
      {step === 'missed' && (
        <p class="refused" role="alert">
          届かなかった: {reason}
        </p>
      )}
      {step === 'silent' && (
        <p class="refused" role="alert">
          {reason}。会話を開いて確かめるか、もう一度続ける
        </p>
      )}
      {step === 'unknown' && (
        <div role="alert">
          {reason !== undefined && <p class="refused">{reason}</p>}
          <p class="refused">
            届いたか確かめられない。二重に送らないよう、先に会話の状態を確かめる
          </p>
          <div class="row">
            <button class="primary" onClick={() => onRedeliver(true)}>
              確かめて送り直す
            </button>
            <button onClick={() => onRedeliver(false)}>届いたことにする</button>
          </div>
        </div>
      )}
      {text !== '' && (
        <>
          <p class="small muted">送った文</p>
          <p class="said">{text}</p>
        </>
      )}
    </section>
  );
}
