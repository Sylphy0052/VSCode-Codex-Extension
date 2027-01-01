import type { ChatMeta, FromChat, HandoffStep } from '../../shared/model';

const NEXT: Record<HandoffStep, string> = {
  reserved: '作業が一区切りついたら、新しい会話へ引き継ぐ。待ち行列の指示も移す。',
  stopping: '新しい会話へ引き継ぐため、前の作業を止めている。',
  moved: 'この会話は、新しい会話へ引き継いだ。',
};

/** 引き継いでいる途中か、引き継いだ会話の案内。 */
export function Handoff({ meta, post }: { meta: ChatMeta; post(message: FromChat): void }) {
  const { handoff, isInherited } = meta;
  return (
    <>
      {isInherited === true && (
        <p class="row small muted">
          <span>前の会話から引き継いだ。</span>
          <button onClick={() => post({ type: 'handoff', op: 'openPrevious' })}>
            前の会話を開く
          </button>
        </p>
      )}
      {handoff !== undefined && (
        <p class="row small muted" role="status">
          <span>{NEXT[handoff]}</span>
          {handoff === 'reserved' && (
            <button onClick={() => post({ type: 'handoff', op: 'cancel' })}>
              引き継ぎをやめる
            </button>
          )}
          {handoff === 'moved' && (
            <button onClick={() => post({ type: 'handoff', op: 'openNext' })}>続きを開く</button>
          )}
        </p>
      )}
    </>
  );
}
