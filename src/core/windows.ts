/** 開いているウィンドウの一覧。ウィンドウごとに1つのファイルへ、開いているフォルダーだけを書く。 */
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readJson } from './files';
import type { Marks } from './marks';

export interface WindowPlace {
  /** 開いているフォルダーのパス。 */
  folders: string[];
  /** そのウィンドウを前に出すときに開くURI。フォルダーを開いていなければ無い。 */
  target?: string;
  /** 利用者が最後に前へ出した時刻。 */
  focusedAt?: number;
}
export interface WindowInfo extends WindowPlace {
  owner: string;
}

function isPlace(place: WindowPlace | null | undefined): place is WindowPlace {
  return (
    Array.isArray(place?.folders) &&
    place.folders.every((folder) => typeof folder === 'string') &&
    ['string', 'undefined'].includes(typeof place.target) &&
    ['number', 'undefined'].includes(typeof place.focusedAt)
  );
}

export class WindowList {
  constructor(
    private readonly dir: string,
    private readonly marks: Marks,
  ) {}

  announce(owner: string, place: WindowPlace): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.marks.write(this.path(owner), owner, place);
  }

  /** 印が消されていればfalse。スリープの間に、ほかのウィンドウが片付けることがある。 */
  touch(owner: string): boolean {
    return this.marks.touch(this.path(owner), owner);
  }

  remove(owner: string): void {
    this.marks.release(this.path(owner), owner);
  }

  /** 生きているウィンドウ。居なくなったウィンドウの分は片付ける。 */
  list(): WindowInfo[] {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    return readdirSync(this.dir)
      .filter((name) => name.endsWith('.json'))
      .flatMap((name) => {
        const path = join(this.dir, name);
        const owner = this.marks.holder(path);
        if (owner === undefined) {
          rmSync(path, { force: true });
          return [];
        }
        if (owner === '') return []; // 中身が壊れた印
        const place = readJson<WindowPlace | null>(path);
        return isPlace(place) ? [{ ...place, owner }] : [];
      });
  }

  private path(owner: string): string {
    return join(this.dir, `${owner}.json`);
  }
}
