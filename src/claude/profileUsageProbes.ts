import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from '../log';
import {
  isValidProfileId,
  type ClaudeProfile,
  type ProfileBinding,
  type ProfileResult,
} from './profileStore';
import { ClaudeUsageProbe, type ProbedSlots } from './usageProbe';

/**
 * プロファイルごとの`/usage`の計測（Issue #2427）。
 *
 * 全体の使用量バー（`usageBar`）とアカウントの自動切り替えは既定アカウントのものなので、
 * ここでの計測結果はそちらへ流さない。会話の状態欄に「このプロファイルの使用率」を出すためだけに使う。
 * `ClaudeUsageProbe`を流用するため、取得の間隔・失敗時の間引き・ウィンドウ間の共有は同じ仕組みになる。
 * アカウントの記録先（`accounts`）は渡さない。記録も自動切り替えも起きない。
 */

/** 状態欄に出すプロファイルの使用率。 */
export type ProfileUsageView =
  | {
      status: 'ok';
      fiveHourPct: number | undefined;
      weeklyPct: number | undefined;
      /** 5時間枠のリセット時刻（epochミリ秒）。 */
      resetsAt: number | undefined;
      /** 値を読んだ時刻（epochミリ秒）。取り直しに失敗している間は古いまま残る。 */
      readAt: number;
    }
  /** まだ値を読めていない（取得中・失敗・間隔内）。 */
  | { status: 'unavailable' }
  /** 未ログイン。CLIは起動しない。 */
  | { status: 'loginRequired' }
  /** プロファイルが削除済み。 */
  | { status: 'deleted' };

/** プロファイルの登録状況を引く口（`ClaudeProfileStore`のうち使う部分）。 */
export interface ProfileUsageStore {
  bindProfile(profileRef: string): Promise<ProfileResult<ProfileBinding>>;
}

interface Entry {
  probe: ClaudeUsageProbe;
  configDir: string;
  last: ProbedSlots | undefined;
}

export class ProfileUsageProbes {
  private readonly entries = new Map<string, Entry>();
  /** 直近の確認で未ログイン・削除済みと分かったプロファイル。`peek`で状態欄へ出す。 */
  private readonly blocked = new Map<string, 'loginRequired' | 'deleted'>();

  constructor(
    private readonly claudePath: () => string,
    private readonly log: Logger,
    private readonly store: ProfileUsageStore,
    /** 共有先の親。`<sharedRoot>/<id>/`にプロファイルごとの結果とロックを置く。 */
    private readonly sharedRoot: string | undefined,
    /** 設定ディレクトリが実在するか。テストから差し替える。 */
    private readonly dirExists: (dir: string) => Promise<boolean> = defaultDirExists,
  ) {}

  /**
   * そのプロファイルの使用率を返す。測る前に毎回、登録・ディレクトリ・ログイン状態を確かめ、
   * 削除済みや未ログインでは`claude`を起動しない（削除済みの設定ディレクトリでCLIを起動すると、
   * CLIが空の設定ディレクトリを作り直してしまう）。間隔内の呼び出しは前回の値を返す。
   */
  async read(id: string, now: number = Date.now()): Promise<ProfileUsageView> {
    // 共有先は`join(sharedRoot, id)`で組むため、IDの形が不正なら計測しない
    if (!isValidProfileId(id)) return { status: 'deleted' };
    const bound = await this.store.bindProfile(id);
    if (!bound.ok) {
      this.dispose(id);
      this.blocked.set(id, 'deleted');
      return { status: 'deleted' };
    }
    const { profile, reauthRequired } = bound.value;
    if (!(await this.dirExists(profile.configDir))) {
      this.dispose(id);
      this.blocked.set(id, 'deleted');
      return { status: 'deleted' };
    }
    if (reauthRequired) {
      this.blocked.set(id, 'loginRequired');
      return { status: 'loginRequired' };
    }

    this.blocked.delete(id);
    const entry = this.entryFor(id, profile);
    await entry.probe.read(now);
    return viewOf(entry.last);
  }

  /** 計測せずに、持っている値だけを返す。 */
  peek(id: string): ProfileUsageView {
    const blocked = this.blocked.get(id);
    if (blocked !== undefined) return { status: blocked };
    return viewOf(this.entries.get(id)?.last);
  }

  /** そのプロファイルの計測器を捨てる（削除・未登録の確認時）。 */
  dispose(id: string): void {
    this.entries.delete(id);
    this.blocked.delete(id);
  }

  disposeAll(): void {
    this.entries.clear();
    this.blocked.clear();
  }

  private entryFor(id: string, profile: ClaudeProfile): Entry {
    const existing = this.entries.get(id);
    if (existing !== undefined && existing.configDir === profile.configDir) {
      return existing;
    }
    const entry: Entry = {
      configDir: profile.configDir,
      last: undefined,
      // 取得の失敗や間隔内の呼び出しでは値が渡らない。そのときは前回の値を時刻付きで残す
      probe: new ClaudeUsageProbe(
        this.claudePath,
        this.log,
        this.sharedRoot === undefined ? undefined : join(this.sharedRoot, id),
        undefined,
        (probed) => {
          if (probed !== undefined) entry.last = probed;
        },
        // プロファイル名は外部由来なのでラベルへ入れない
        { configDir: profile.configDir, label: 'プロファイルの使用量' },
      ),
    };
    this.entries.set(id, entry);
    return entry;
  }
}

function viewOf(last: ProbedSlots | undefined): ProfileUsageView {
  if (last === undefined) {
    return { status: 'unavailable' };
  }
  return {
    status: 'ok',
    fiveHourPct: last.slots.fiveHour?.pct,
    weeklyPct: last.slots.weekly?.pct,
    resetsAt: last.slots.fiveHour?.resetsAt,
    readAt: last.readAt,
  };
}

async function defaultDirExists(dir: string): Promise<boolean> {
  return stat(dir).then(
    (s) => s.isDirectory(),
    () => false,
  );
}
