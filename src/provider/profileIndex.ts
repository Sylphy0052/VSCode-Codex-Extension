import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeAccountName } from '../claude/accountStore';

/**
 * 会話ごとのアカウントプロファイルの索引の読み書き（Issue #2427）。ClaudeとCodexで共通。
 * 索引へ置くのは「ID・CLI・表示名」だけで、ディレクトリはIDから決め直す。
 */

export type ProfileResult<T> = { ok: true; value: T } | { ok: false; reason: string };

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const INDEX_FILE = 'index.json';

/** ディレクトリ名にも使うため、英数字とハイフンだけ。`..`や区切り文字は通さない。 */
export function isValidProfileId(id: string): boolean {
  return ID_PATTERN.test(id);
}

export class ProfileIndex<T extends { id: string; name: string }> {
  /**
   * 索引の読み→書きを直列にする（同じウィンドウの中で続けて追加・削除しても片方を失わない）。
   * ウィンドウをまたぐ排他はしない。別々のウィンドウで同時に追加・削除すると片方の変更が
   * 索引から落ちうるが、書き込みは一時ファイルからのrenameなので索引が壊れることはない。
   */
  private queue: Promise<unknown> = Promise.resolve();

  /**
   * @param root 索引とプロファイルのディレクトリを置く場所（`<home>/profiles`）。
   * @param cli 索引へ書くCLIの種別。
   * @param build 検証済みのIDと表示名から、プロファイルを組み立てる。
   * @param dirFor IDから決まる実体のディレクトリ。
   */
  constructor(
    private readonly root: string,
    private readonly cli: string,
    private readonly build: (id: string, name: string) => T,
    private readonly dirFor: (id: string) => string,
  ) {}

  private serialized<R>(task: () => Promise<R>): Promise<R> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  async list(): Promise<T[]> {
    let raw: string;
    try {
      raw = await readFile(join(this.root, INDEX_FILE), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw e;
    }
    const broken = (): Error =>
      new Error(
        `プロファイルの索引（${join(this.root, INDEX_FILE)}）が壊れています。直すか消してから使ってください`,
      );
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // 空として扱うと、次の追加で残りのプロファイルを索引から消してしまう。壊れたことを伝えて止める
      throw broken();
    }
    if (!Array.isArray(parsed)) {
      throw broken();
    }
    const profiles: T[] = [];
    for (const item of parsed) {
      const p = item as { id?: unknown; name?: unknown } | null;
      // 表示名は画面と会話の記録に出るので、追加時と同じ検査を読むときにもかける
      const name = typeof p?.name === 'string' ? normalizeAccountName(p.name) : undefined;
      if (
        p !== null &&
        typeof p === 'object' &&
        typeof p.id === 'string' &&
        isValidProfileId(p.id) &&
        name !== undefined
      ) {
        profiles.push(this.build(p.id, name));
      }
    }
    return profiles;
  }

  /** プロファイルを追加し、実体のディレクトリを作る。 */
  add(name: string, id: string = randomUUID()): Promise<ProfileResult<T>> {
    return this.serialized(() => this.addNow(name, id));
  }

  private async addNow(name: string, id: string): Promise<ProfileResult<T>> {
    const displayName = normalizeAccountName(name);
    if (displayName === undefined) {
      return { ok: false, reason: '表示名は1〜40文字で、改行を含めないでください' };
    }
    if (!isValidProfileId(id)) {
      return { ok: false, reason: 'プロファイルIDは英数字とハイフンの64文字以内にしてください' };
    }
    const existing = await this.list();
    if (existing.some((p) => p.id === id)) {
      return { ok: false, reason: `プロファイル${id}は登録済みです` };
    }
    const profile = this.build(id, displayName);
    await mkdir(this.dirFor(id), { recursive: true, mode: 0o700 });
    await this.write([...existing, profile]);
    return { ok: true, value: profile };
  }

  /** 索引から外し、実体のディレクトリを消す。 */
  remove(id: string): Promise<ProfileResult<null>> {
    return this.serialized(() => this.removeNow(id));
  }

  private async removeNow(id: string): Promise<ProfileResult<null>> {
    const existing = await this.list();
    if (!existing.some((p) => p.id === id)) {
      return { ok: false, reason: `プロファイル${id}は登録されていません` };
    }
    // 先に実体を消す。消せなければ索引に残し、やり直せるようにする（索引に無い実体を残さない）
    try {
      await rm(this.dirFor(id), { recursive: true, force: true });
    } catch (e) {
      return {
        ok: false,
        reason: `設定ディレクトリを消せませんでした: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    await this.write(existing.filter((p) => p.id !== id));
    return { ok: true, value: null };
  }

  private async write(profiles: readonly T[]): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const body = profiles.map(({ id, name }) => ({ id, cli: this.cli, name }));
    const tmp = join(this.root, `${INDEX_FILE}.${randomUUID()}.tmp`);
    await writeFile(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, join(this.root, INDEX_FILE));
  }
}
