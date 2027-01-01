import { numberImages } from '../../shared/images';
import {
  CLI_NAMES,
  MODE_NAMES,
  type FromChat,
  type HoldReason,
  type QueueEntry,
  type QueueView,
} from '../../shared/model';

/** 止めている理由と、このまま待っても送らないこと。後から入れた指示も一緒に止まる。 */
const HELD: Record<HoldReason, string> = {
  interrupted: '中断したので、後から入れた分も含めて止めている',
  failed: '作業が失敗したので、後から入れた分も含めて止めている',
  reopened: '会話を開き直したので、後から入れた分も含めて止めている',
  editing: '直している間は、全部止めている',
  left: '直し終えていない指示があるので、後から入れた分も含めて止めている',
  carried: '引き継ぐ前の会話で止めていたので、後から入れた分も含めて止めている',
};
/** ほかの画面で直しているか、直している途中で、そのウィンドウが落ちた。 */
const EDITED_ELSEWHERE = 'ほかの画面で直しているか、直す途中で画面が落ちたので、全部止めている';
/** 前の会話から引き継いだ内容を、まだ送っていない。落ちたか止めたので、始めるかを利用者が決める。 */
const NOT_BEGUN = '前の会話の続きをまだ始めていないので、後から入れた分も含めて止めている';

/** 直している途中の指示。 */
export interface Editing {
  id: string;
  text: string;
  /** 直す前の文。 */
  from: string;
}

export interface QueueProps {
  queue: QueueView;
  /** 応答の途中へ、今伝えられるか。 */
  canTell: boolean;
  /** 直している途中の物。タブを切り替えても残るよう、呼ぶ側が持つ。 */
  editing: Editing | undefined;
  setEditing(next: Editing | undefined): void;
  post(message: FromChat): void;
}

/** 応答が終わるのを待っている指示。 */
export function Queue({ queue, canTell, editing, setEditing, post }: QueueProps) {
  const { entries, held } = queue;
  const isEditing = entries.some(({ id }) => id === editing?.id);
  const save = (): void => {
    if (editing === undefined || editing.text.trim() === '') return;
    const { id, text } = editing;
    post({ type: 'queue', op: { op: 'save', id, text } });
    setEditing(undefined);
  };
  const cancel = (): void => {
    if (editing === undefined) return;
    post({ type: 'queue', op: { op: 'cancel', id: editing.id } });
    setEditing(undefined);
  };
  const edit = ({ id, text }: QueueEntry): void => {
    post({ type: 'queue', op: { op: 'edit', id } });
    setEditing({ id, text, from: text });
  };
  const isElsewhere = held === 'editing' && !isEditing;
  const isNotBegun = held === 'reopened' && entries.some(({ isOpening }) => isOpening === true);
  return (
    <section class="queue" aria-label="待ち行列">
      <p class="row small">
        <b>待ち行列 {entries.length}件</b>
        <span class="muted" role="status">
          {held === undefined
            ? '応答が終わると、上から順に送る'
            : isElsewhere
              ? EDITED_ELSEWHERE
              : isNotBegun
                ? NOT_BEGUN
                : HELD[held]}
        </span>
        {held !== undefined && !isEditing && (
          <button class="push" onClick={() => post({ type: 'queue', op: { op: 'resume' } })}>
            続けて送る
          </button>
        )}
      </p>
      <ol>
        {entries.map((entry, at) => (
          <li key={entry.id}>
            {editing?.id === entry.id ? (
              <Edit
                text={editing.text}
                onText={(text) => setEditing({ ...editing, text })}
                onSave={save}
                onCancel={cancel}
              />
            ) : (
              <Waiting
                {...{ entry, canTell, post }}
                isFirst={at === 0}
                isLast={at === entries.length - 1}
                // 1件ずつ直す。書きかけを消さない
                canEdit={!isEditing}
                onEdit={() => edit(entry)}
              />
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

interface WaitingProps {
  entry: QueueEntry;
  canTell: boolean;
  isFirst: boolean;
  isLast: boolean;
  canEdit: boolean;
  onEdit(): void;
  post(message: FromChat): void;
}

function Waiting({ entry, canTell, isFirst, isLast, canEdit, onEdit, post }: WaitingProps) {
  const { id, text, mode, isMasked, from, isOpening } = entry;
  const ask = (op: 'remove' | 'up' | 'down' | 'tell'): void =>
    post({ type: 'queue', op: { op, id } });
  if (isOpening === true) {
    return (
      <details>
        <summary>前の会話から引き継いだ内容</summary>
        <p class="said">{text}</p>
      </details>
    );
  }
  return (
    <>
      <p class="queued" title={text}>
        {from !== undefined && (
          <span class="tag">
            別の会話「{from.title}」（{CLI_NAMES[from.cli]}）から
          </span>
        )}
        {from === undefined && mode !== 'default' && <span class="tag">{MODE_NAMES[mode]}</span>}
        {numberImages(text)}
      </p>
      {isMasked === true && (
        <p class="small muted">認証情報に見える部分は残していない。伏せた文のまま送る</p>
      )}
      <div class="row small">
        <button
          disabled={!canTell}
          title="作業を止めずに、応答の途中へ伝える"
          onClick={() => ask('tell')}
        >
          今すぐ伝える
        </button>
        {from === undefined && (
          <button disabled={!canEdit} onClick={onEdit}>
            直す
          </button>
        )}
        <button aria-label="上へ動かす" disabled={isFirst} onClick={() => ask('up')}>
          ↑
        </button>
        <button aria-label="下へ動かす" disabled={isLast} onClick={() => ask('down')}>
          ↓
        </button>
        <button onClick={() => ask('remove')}>消す</button>
      </div>
    </>
  );
}

interface EditProps {
  text: string;
  onText(text: string): void;
  onSave(): void;
  onCancel(): void;
}

function Edit({ text, onText, onSave, onCancel }: EditProps) {
  return (
    <>
      <textarea
        aria-label="待っている指示"
        value={text}
        onInput={(e) => onText(e.currentTarget.value)}
      />
      {text.includes('[伏せた認証情報]') && (
        <p class="small muted">伏せた部分は、保存すると元に戻らない。要るなら書き直す</p>
      )}
      <div class="row small">
        <button class="primary" disabled={text.trim() === ''} onClick={onSave}>
          保存する
        </button>
        <button onClick={onCancel}>やめる</button>
      </div>
    </>
  );
}
