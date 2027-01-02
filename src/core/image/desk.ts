/** Claude Codeの会話のために、画像を作る受付。頼みを確かめ、会話ごとに1件ずつ、Codexに作らせる。 */
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Raw } from '../adapters/raw';
import { Refusal } from '../peers/mcp';
import { toPast } from '../peers/words';
import { hasSecret } from '../redact';
import type { Picture, PictureBox } from './box';
import { drawCodex, type DrawOptions } from './draw';

export const MAX_PROMPT = 4_000;
export const MAX_INPUTS = 3;
const STOPPED = '中断されたので、画像を作るのをやめた';

export interface Made {
  /** 会話の保存領域へ写した画像。 */
  path: string;
  /** Codexが実際に使った、画像の説明。認証情報と紛らわしい印は除いてある。 */
  said: string;
}
interface Place {
  signal: AbortSignal;
  box: PictureBox;
  /** Codexを使えない理由。 */
  blocked(): string | undefined;
  /** この会話から外へ送ってよいかを確かめ、引き継いだ前の会話の番号を返す。だめなら、理由を投げる。 */
  check(): Promise<readonly string[]>;
}
interface Order {
  prompt: string;
  /** 直すか手本にする画像の場所。 */
  paths: readonly string[];
}
const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class ImageDesk {
  /** 会話ごとの、最後に受けた頼みの終わり。 */
  private readonly last = new Map<string, Promise<unknown>>();

  constructor(private readonly options: DrawOptions) {}

  /** 作って写し終わるまで待つ。作れなければ、理由をRefusalで投げる。 */
  async make(
    { id, cwd }: { id: string; cwd: string },
    args: Raw,
    { signal, box, blocked, check }: Place,
  ): Promise<Made> {
    const { prompt, paths } = readOrder(args);
    const reason = blocked();
    if (reason !== undefined) throw new Refusal(`Codexを使えないので、画像を作れない: ${reason}`);
    const before = this.last.get(id) ?? Promise.resolve();
    // 頼まれた順に並べるため、確かめるのを待つ前に列に入る
    const ready = check().then((ancestors) =>
      readImages(paths, (path) => box.pick(id, cwd, path, ancestors)),
    );
    const making = Promise.all([ready, before]).then(([images]) =>
      this.draw(id, prompt, images, box, signal),
    );
    const ended = Promise.allSettled([before, making]);
    this.last.set(id, ended);
    void ended.then(() => {
      if (this.last.get(id) === ended) this.last.delete(id);
    });
    // 前の頼みを待つ間に中断されたら、すぐ返す
    return Promise.race([making, whenStopped(signal)]);
  }

  private async draw(
    id: string,
    prompt: string,
    pictures: readonly Picture[],
    box: PictureBox,
    signal: AbortSignal,
  ): Promise<Made> {
    const cwd = box.workFolder(id);
    try {
      const images = pictures.map(({ data, extension }, at) => {
        const path = join(cwd, `${at + 1}.${extension}`);
        writeFileSync(path, data, { mode: 0o600, flag: 'wx' });
        return path;
      });
      const drawn = await drawCodex(this.options, {
        ...{ cwd, images, signal, prompt },
      });
      if (signal.aborted) throw new Error(STOPPED);
      return { path: box.add(id, drawn.source), said: toPast(drawn.said) };
    } catch (error) {
      if (signal.aborted) throw new Refusal(STOPPED);
      throw new Refusal(
        `画像を作れなかった: ${toPast(reasonOf(error))}。頼み直さずに、理由を利用者へ伝える`,
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

function whenStopped(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const stop = (): void => reject(new Refusal(STOPPED));
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

/** 頼みを、外へ送る前に確かめる。 */
function readOrder(args: Raw): Order {
  const { images = [] } = args;
  const prompt = typeof args['prompt'] === 'string' ? args['prompt'].trim() : '';
  if (prompt === '') throw new Refusal('promptに、作る画像の説明を書く');
  if (hasSecret(prompt)) {
    throw new Refusal('promptに認証情報らしい物があるので、送らない。除いて書き直す');
  }
  if (prompt.length > MAX_PROMPT) {
    throw new Refusal(`promptが長すぎる。${MAX_PROMPT}字までで、今は${prompt.length}字ある`);
  }
  if (!Array.isArray(images) || images.length > MAX_INPUTS) {
    throw new Refusal(`imagesは、${MAX_INPUTS}枚までの配列で渡す`);
  }
  const paths = images.map((path: unknown) => {
    if (typeof path === 'string' && path !== '') return path;
    throw new Refusal('imagesには、画像のファイルの場所を文で渡す');
  });
  return { prompt, paths };
}

/** 順番を待つ前に全部を読み、待つ間に差し替えられた物を送らない。 */
function readImages(paths: readonly string[], pick: (path: string) => Picture): Picture[] {
  return paths.map((path, at) => {
    try {
      return pick(path);
    } catch (error) {
      throw new Refusal(
        `imagesの${at + 1}枚目を使えないので、何も送っていない: ${reasonOf(error)}`,
      );
    }
  });
}
