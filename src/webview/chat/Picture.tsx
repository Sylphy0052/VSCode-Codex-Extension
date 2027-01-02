import { useEffect, useState } from 'preact/hooks';
import type { FromChat, ItemOf } from '../../shared/model';
import type { PictureState } from './state';

export interface PictureProps {
  item: ItemOf<'image'>;
  state: PictureState | undefined;
  post(message: FromChat): void;
}

/** AIが作った画像。中身は、初めて出すときに本体から受け取る。押すと、ファイルを開く。 */
export function Picture({ item, state, post }: PictureProps) {
  const { id, path, title = 'AIが作った画像' } = item;
  const { data, mime = '', problem } = state ?? {};
  const isMissing = state === undefined;
  const [src, setSrc] = useState<string | undefined>(undefined);
  const [isBroken, setBroken] = useState(false);
  useEffect(() => {
    if (isMissing) post({ type: 'picture', itemId: id });
  }, [isMissing]);
  useEffect(() => {
    if (data === undefined) return;
    const url = URL.createObjectURL(new Blob([data], { type: mime }));
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [data]);
  const reason = problem ?? (isBroken ? '画像として読めない' : undefined);
  return (
    <li class="msg">
      {reason !== undefined ? (
        <p class="refused">
          画像を出せない: {path}（{reason}）
        </p>
      ) : src === undefined ? (
        <p class="small muted">画像を読んでいる</p>
      ) : (
        <button
          class="picture"
          title="画像のファイルを開く"
          onClick={() => post({ type: 'openPicture', itemId: id })}
        >
          <img src={src} alt={title} decoding="async" onError={() => setBroken(true)} />
        </button>
      )}
    </li>
  );
}
