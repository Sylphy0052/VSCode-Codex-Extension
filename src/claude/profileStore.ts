import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeAccountName } from './accountStore';

/**
 * 会話ごとのClaude Codeプロファイル（Issue #2427）。
 *
 * プロファイルは「ID・CLI・表示名・設定ディレクトリ」だけを持つ。トークンなどの秘密値は
 * 持たず、CLIが設定ディレクトリの中へ自分で書く資格情報に任せる。会話の`accountRef`は
 * プロファイルIDにする。既存の全体切替の退避先（`<claudeHome>/accounts/<id>/`）とは別物で、
 * 設定ディレクトリは`<claudeHome>/profiles/<id>/`に置く。
 */

export interface ClaudeProfile {
  /** 不透明なID。ディレクトリ名にも使うため、英数字とハイフンだけ。 */
  id: string;
  cli: 'claude';
  name: string;
  /** `CLAUDE_CONFIG_DIR`として渡すディレクトリ。 */
  configDir: string;
}

/** `bindProfile`の結果。会話へ結び付けてよいか、どのアカウントか、再ログインが要るか。 */
export interface ProfileBinding {
  profile: ClaudeProfile;
  /** 設定ディレクトリが専用に分かれている（既定の設定ディレクトリと同じではない）。 */
  isolated: boolean;
  /** `oauthAccount`のメールアドレス。ログイン前や読めないときは`undefined`。 */
  identity: string | undefined;
  /** 資格情報が無い（未ログイン）。会話の起動前に再ログインを案内する。 */
  reauthRequired: boolean;
}

export type ProfileResult<T> = { ok: true; value: T } | { ok: false; reason: string };

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const INDEX_FILE = 'index.json';

export function isValidProfileId(id: string): boolean {
  return ID_PATTERN.test(id);
}

interface OauthIdentity {
  email: string | undefined;
  uuid: string | undefined;
}

/** `.claude.json`の`oauthAccount`からアカウントの識別子を読む。読めなければ`undefined`。 */
async function readOauthAccount(path: string): Promise<OauthIdentity | undefined> {
  try {
    const config: unknown = JSON.parse(await readFile(path, 'utf8'));
    const account = (
      config as { oauthAccount?: { emailAddress?: unknown; accountUuid?: unknown } } | null
    )?.oauthAccount;
    if (account === undefined || account === null) {
      return undefined;
    }
    return {
      email: typeof account.emailAddress === 'string' ? account.emailAddress : undefined,
      uuid: typeof account.accountUuid === 'string' ? account.accountUuid : undefined,
    };
  } catch {
    return undefined;
  }
}

export class ClaudeProfileStore {
  /** `<claudeHome>/profiles` */
  private readonly root: string;

  /**
   * 索引の読み→書きを直列にする（同じウィンドウの中で続けて追加・削除しても片方を失わない）。
   * ウィンドウをまたぐ排他はしない。別々のウィンドウで同時に追加・削除すると片方の変更が
   * 索引から落ちうるが、書き込みは一時ファイルからのrenameなので索引が壊れることはない。
   */
  private queue: Promise<unknown> = Promise.resolve();

  /**
   * @param defaultGlobalConfig 既定のアカウントの`.claude.json`。渡すと、プロファイルに既定と同じ
   *   アカウントを登録していないかも確かめる。
   * @param platform 資格情報の置き場所の判定に使う（macOSのCLIはKeychainへ置く）。
   */
  constructor(
    private readonly claudeHome: string,
    private readonly defaultGlobalConfig?: string,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {
    this.root = join(claudeHome, 'profiles');
  }

  private serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  dirFor(id: string): string {
    return join(this.root, id);
  }

  async list(): Promise<ClaudeProfile[]> {
    let raw: string;
    try {
      raw = await readFile(join(this.root, INDEX_FILE), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw e;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // 空として扱うと、次の追加で残りのプロファイルを索引から消してしまう。壊れたことを伝えて止める
      throw new Error(
        `プロファイルの索引（${join(this.root, INDEX_FILE)}）が壊れています。直すか消してから使ってください`,
      );
    }
    if (!Array.isArray(parsed)) {
      return [];
    }
    const profiles: ClaudeProfile[] = [];
    for (const item of parsed) {
      const p = item as Partial<ClaudeProfile> | null;
      // 表示名は画面と会話の記録に出るので、追加時と同じ検査を読むときにもかける
      const name = typeof p?.name === 'string' ? normalizeAccountName(p.name) : undefined;
      if (
        p !== null &&
        typeof p === 'object' &&
        typeof p.id === 'string' &&
        isValidProfileId(p.id) &&
        name !== undefined
      ) {
        // 設定ディレクトリは保存値を信用せず、IDから決め直す（索引の書換えで別の場所を指させない）
        profiles.push({ id: p.id, cli: 'claude', name, configDir: this.dirFor(p.id) });
      }
    }
    return profiles;
  }

  async get(id: string): Promise<ClaudeProfile | undefined> {
    return (await this.list()).find((p) => p.id === id);
  }

  /** プロファイルを追加し、設定ディレクトリを作る。資格情報の作成（ログイン）は含まない。 */
  add(name: string, id: string = randomUUID()): Promise<ProfileResult<ClaudeProfile>> {
    return this.serialized(() => this.addNow(name, id));
  }

  private async addNow(name: string, id: string): Promise<ProfileResult<ClaudeProfile>> {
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
    const profile: ClaudeProfile = {
      id,
      cli: 'claude',
      name: displayName,
      configDir: this.dirFor(id),
    };
    await mkdir(profile.configDir, { recursive: true, mode: 0o700 });
    await this.write([...existing, profile]);
    return { ok: true, value: profile };
  }

  /** 索引から外し、設定ディレクトリを消す。資格情報と履歴もそこにあるため、呼び出し側で確認を取る。 */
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

  /**
   * 会話をプロファイルへ結び付けてよいかを調べる。Issueの成果物にある`environmentId`・
   * `sessionRef`は、Claudeでは結果を変えないため受け取らない（実行環境の取り違えは接続側で弾く）。
   */
  async bindProfile(profileRef: string): Promise<ProfileResult<ProfileBinding>> {
    const profile = await this.get(profileRef);
    if (profile === undefined) {
      return { ok: false, reason: `プロファイル${profileRef}は登録されていません` };
    }
    const isolated = profile.configDir !== this.claudeHome;
    const hasCredentialFile = await readFile(join(profile.configDir, '.credentials.json')).then(
      () => true,
      () => false,
    );
    const identity = await this.readIdentity(profile.configDir);
    // macOSのCLIは資格情報をKeychainへ置き、ファイルを作らない。そこでは`.claude.json`の
    // アカウント情報の有無で見る（期限切れは起動後の認証切れの案内に任せる）。`.claude.json`が
    // 読めない・壊れているときもアカウント情報なしとして扱う。ログインし直せばCLIが書き直すため、
    // 案内はログインで足りる。重複の確認も、読めたアカウント同士だけで行う
    const loggedIn = hasCredentialFile || (this.platform === 'darwin' && identity !== undefined);
    return {
      ok: true,
      value: {
        profile,
        isolated,
        identity,
        reauthRequired: !loggedIn,
      },
    };
  }

  private async readIdentity(configDir: string): Promise<string | undefined> {
    return (await readOauthAccount(join(configDir, '.claude.json')))?.email;
  }

  /**
   * ログイン後に呼ぶ。同じアカウントが既定または別のプロファイルに既にあれば、その名前を返す
   * （同じアカウントを2つに入れると、片方の再認証でもう片方が巻き込まれうる）。
   */
  async findDuplicateAccount(id: string): Promise<string | undefined> {
    const profile = await this.get(id);
    const mine =
      profile === undefined
        ? undefined
        : await readOauthAccount(join(profile.configDir, '.claude.json'));
    if (mine === undefined) {
      return undefined;
    }
    const same = (other: OauthIdentity | undefined): boolean =>
      other !== undefined &&
      (mine.uuid !== undefined && other.uuid !== undefined
        ? mine.uuid === other.uuid
        : mine.email !== undefined && mine.email === other.email);
    if (
      this.defaultGlobalConfig !== undefined &&
      same(await readOauthAccount(this.defaultGlobalConfig))
    ) {
      return '既定のアカウント';
    }
    for (const other of await this.list()) {
      if (other.id !== id && same(await readOauthAccount(join(other.configDir, '.claude.json')))) {
        return other.name;
      }
    }
    return undefined;
  }

  private async write(profiles: readonly ClaudeProfile[]): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const body = profiles.map(({ id, cli, name }) => ({ id, cli, name }));
    const tmp = join(this.root, `${INDEX_FILE}.${randomUUID()}.tmp`);
    await writeFile(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, join(this.root, INDEX_FILE));
  }
}
