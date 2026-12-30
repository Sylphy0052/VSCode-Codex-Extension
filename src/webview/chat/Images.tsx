import { useEffect } from 'preact/hooks';
import { imageIds } from '../../shared/images';
import type { FromChat } from '../../shared/model';
import type { ImageState } from './state';

export interface ImagesProps {
  /** 画像の印が入った文。 */
  text: string;
  images: Readonly<Record<string, ImageState>>;
  post(message: FromChat): void;
  /** 文から外す。送った後の物には無い。 */
  onDrop?(id: string): void;
}

/** 文に付いた画像。中身は、初めて出すときに本体から受け取る。 */
export function Images({ text, images, post, onDrop }: ImagesProps) {
  const ids = imageIds(text);
  const missing = ids.filter((id) => images[id] === undefined).join();
  useEffect(() => {
    if (missing === '') return;
    for (const id of missing.split(',')) post({ type: 'image', id });
  }, [missing]);
  if (ids.length === 0) return null;
  return (
    <ul class="images" aria-label="付けた画像">
      {ids.map((id, at) => {
        const name = `画像 ${at + 1}`;
        const { src, problem } = images[id] ?? {};
        return (
          <li key={id}>
            {src !== undefined && <img src={src} alt={name} />}
            <span class="small">
              {name}
              {problem !== undefined && <span class="refused">（出せない: {problem}）</span>}
            </span>
            {onDrop !== undefined && (
              <button aria-label={`${name}を外す`} onClick={() => onDrop(id)}>
                外す
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
