import { join } from 'node:path';
import { ProfileIndex, type ProfileResult } from '../provider/profileIndex';

/**
 * 会話ごとのCodexプロファイル（Issue #2427）。
 *
 * 「ID・CLI・表示名・ホーム」だけを持ち、トークンなどは持たない。資格情報はCLIが`CODEX_HOME`の
 * 中へ自分で書く。ホームは`<既定のcodexHome>/profiles/<id>/`に置く。
 */
export interface CodexProfile {
  /** 不透明なID。ディレクトリ名にも使うため、英数字とハイフンだけ。 */
  id: string;
  cli: 'codex';
  name: string;
  /** `CODEX_HOME`として渡すディレクトリ。 */
  homeDir: string;
}

export class CodexProfileStore {
  /** `<codexHome>/profiles` */
  private readonly root: string;
  private readonly index: ProfileIndex<CodexProfile>;

  constructor(codexHome: string) {
    this.root = join(codexHome, 'profiles');
    // ホームは保存値を信用せず、IDから決め直す（索引の書換えで別の場所を指させない）
    this.index = new ProfileIndex(
      this.root,
      'codex',
      (id, name) => ({ id, cli: 'codex', name, homeDir: this.dirFor(id) }),
      (id) => this.dirFor(id),
    );
  }

  dirFor(id: string): string {
    return join(this.root, id);
  }

  list(): Promise<CodexProfile[]> {
    return this.index.list();
  }

  async get(id: string): Promise<CodexProfile | undefined> {
    return (await this.list()).find((p) => p.id === id);
  }

  /** プロファイルを追加し、ホームを作る。ログインとレイアウトの整備は含まない。 */
  add(name: string, id?: string): Promise<ProfileResult<CodexProfile>> {
    return this.index.add(name, id);
  }

  /** 索引から外し、ホームを消す。資格情報と履歴もそこにあるため、呼び出し側で確認を取る。 */
  remove(id: string): Promise<ProfileResult<null>> {
    return this.index.remove(id);
  }
}
