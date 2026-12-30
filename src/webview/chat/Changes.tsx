/** 会話の始めからの、全部の変更。 */
import { useEffect, useRef } from 'preact/hooks';
import type { ChangedFile, FromChat } from '../../shared/model';
import type { ChangesState } from './state';

const KINDS: Record<ChangedFile['kind'], string> = {
  added: '新規',
  changed: '変更',
  deleted: '削除',
  moved: '移動',
  unknown: '変更',
};

interface ChangesProps {
  /** まだ頼んでいなければundefined。 */
  state: ChangesState | undefined;
  /** 頼んだ物が、まだ届いていない。 */
  isReading: boolean;
  post(message: FromChat): void;
  onRead(): void;
  onClose(): void;
}

export function Changes({ state, isReading, post, onRead, onClose }: ChangesProps) {
  const { changes, problem } = state ?? {};
  const files = changes?.files ?? [];
  const box = useRef<HTMLElement>(null);
  // 低い枠では、開いた一覧が画面の外に出ることがある
  useEffect(() => box.current?.scrollIntoView({ block: 'nearest' }), [isReading]);
  return (
    <section ref={box} class="changes" aria-label="会話の全変更">
      <div class="row">
        <h2>
          会話の全変更
          {changes === undefined
            ? ''
            : `（${changes.isPartial === true ? '分かる分だけで' : ''}${files.length}件）`}
        </h2>
        <span class="row push">
          {files.filter(({ canDiff }) => canDiff).length > 1 && (
            <button onClick={() => post({ type: 'openChange' })}>全部の差分を並べて見る</button>
          )}
          <button disabled={isReading} onClick={onRead}>
            変更を読み直す
          </button>
          <button onClick={onClose}>変更を閉じる</button>
        </span>
      </div>
      {isReading && (
        <p class="small muted" role="status">
          変更を読んでいる
        </p>
      )}
      {problem !== undefined && (
        <p class="refused" role="alert">
          変更を読めない: {problem}
        </p>
      )}
      {changes !== undefined && files.length === 0 && (
        <p class="muted">
          {changes.isPartial === true
            ? '変わったファイルがあるかは分からない'
            : '変わったファイルは無い'}
        </p>
      )}
      <Files title="道具で変えた物" files={files.filter((f) => f.isByTool)} post={post} />
      <Files title="そのほかの変更" files={files.filter((f) => !f.isByTool)} post={post} />
      {changes?.notes.map((note) => (
        <p key={note} class="small muted">
          {note}
        </p>
      ))}
    </section>
  );
}

function Files(props: { title: string; files: ChangedFile[]; post: ChangesProps['post'] }) {
  const { title, files, post } = props;
  if (files.length === 0) return null;
  return (
    <>
      <h3>
        {title}（{files.length}件）
      </h3>
      <ul>
        {files.map(({ path, name, kind, from, canDiff }) => (
          <li key={path}>
            <span class="small muted">{KINDS[kind]}</span>
            <button
              class="link"
              title={
                canDiff ? '変更前と今の差分を見る' : '変更前が分からないので、今のファイルを開く'
              }
              onClick={() => post({ type: 'openChange', path })}
            >
              {from === undefined ? name : `${from.name} → ${name}`}
            </button>
            {!canDiff && <span class="small muted">変更前は分からない</span>}
          </li>
        ))}
      </ul>
    </>
  );
}
