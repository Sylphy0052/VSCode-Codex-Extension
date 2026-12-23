import { codexPaths, type CodexPaths } from '../codex/cliLocator';
import { summarize } from '../codex/conversation';
import { parseSessionIndex } from '../codex/sessionIndex';
import {
  firstUserMessage,
  isUserThread,
  parseSessionMeta,
  sessionIdFromRolloutName,
} from '../codex/sessionMeta';
import type { SessionMeta, SessionSummary } from '../codex/types';
import { isValidProfileId } from '../provider/profileIndex';
import { mapWithLimit } from '../util/concurrency';
import { basenameOf, isWithinAnyRoot } from '../util/paths';
import type {
  FileSystemPort,
  MetaCachePort,
  PersistedThreadLookupPort,
  ProfileHomesPort,
  ThreadListPort,
  ThreadNameSetterPort,
} from './ports';

export type HistoryScope = 'workspace' | 'all';

/**
 * `orderByRecency`で`fs.mtimeMs`を並列発火する上限。逐次との比較で十分な短縮効果が
 * ある一方、件数分を無制限に同時発火しないための頭打ち値。
 *
 * Codex側・Claude側（`src/claude/sessionStore.ts`）・`src/session/usageReader.ts`の
 * 3箇所でこの上限を使う（issue #436）。
 * 値の重複による乖離を防ぐため、変更する場合はここだけを直せばよい。
 */
export const MTIME_CONCURRENCY_LIMIT = 32;

const FILE_FALLBACK_CACHE_MS = 30_000;

const THREAD_LIST_BATCH_SIZE = 100;

/**
 * 表示名を作るために読む先頭行数。
 * developerロールの前置きが数行入るため1行では足りない。
 */
const HEAD_LINES = 40;
const FALLBACK_THREAD_NAME_LENGTH = 48;

export interface ListOptions {
  scope: HistoryScope;
  /** ワークスペースフォルダの絶対パス。scope が 'workspace' のときのフィルタに使う。 */
  workspaceFolders: string[];
  /** 一覧構築の上限。updated_at 降順で上位N件だけ session_meta を解決する。 */
  maxEntries: number;
}

export interface ListResult {
  sessions: SessionSummary[];
  /** パースできず捨てたindex行数。 */
  skippedIndexLines: number;
  /** ロールアウトが見つからず cwd を解決できなかった件数。 */
  unresolved: number;
  /**
   * 派生スレッド（`thread_source` が `'user'` 以外）として一覧から除いた件数。
   * 除外だけで0件になったときに原因が分かるようにするためのもの（issue #943）。
   */
  filteredOut?: number;
  /**
   * `thread/list` を使わずファイル読みへ退避した理由。`thread/list` で組み立てられた場合は
   * undefined（黙って切り替わったことが分からなくなるのを防ぐため、退避時は必ず設定する。
   * issue #45）。
   */
  threadListFallbackReason?: string;
}

interface RolloutLocation {
  filePath: string;
  archived: boolean;
}

/** rolloutを探すホーム。既定のホームは`profileId`を持たない（Issue #2427）。 */
interface RolloutSource {
  paths: CodexPaths;
  profileId: string | undefined;
}

/** 1つのホームから読んだロールアウトの所在と索引。 */
interface LoadedSource {
  source: RolloutSource;
  locations: Map<string, RolloutLocation>;
  indexed: Map<string, { updatedAt: string; threadName?: string | undefined }>;
}

/** 警告の重複を抑えるキーのうち、索引の読み込み失敗を表すもの。プロファイルIDには使えない文字を含む。 */
const PROFILE_INDEX_FAILURE = ':index';

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 件数の上限。安全な整数でないときは既存の挙動（無制限扱い）に合わせる。 */
function limitOf(maxEntries: number): number {
  return Number.isSafeInteger(maxEntries) ? Math.max(0, maxEntries) : Number.POSITIVE_INFINITY;
}

function byUpdatedDesc(a: SessionSummary, b: SessionSummary): number {
  return a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0;
}

/**
 * 与えられたパスがいずれかのワークスペースフォルダの配下か。
 * `/a/b` が `/a/bc` を誤って含まないよう境界を厳密に見る。
 *
 * 判定の中身は`util/paths.ts`へ移した（Issue #1019）。`..`を解決せず、区切りの向きも
 * 揃えていなかったため、ワークスペース外の会話を取り込んだり、Windowsで取りこぼしたり
 * していた。同じ判定が`sessionKanbanModel.ts`にも別実装であり、直せる範囲が食い違って
 * いたので1つに寄せた。呼び出し側の書き方は変えない。
 */
export function isWithinAny(target: string, folders: string[]): boolean {
  return isWithinAnyRoot(target, folders);
}

export class SessionStore {
  /**
   * `thread/list` の口。activate時の配線順序の都合で、コンストラクタではなく
   * `attachThreadList` で事後に渡す（extension.tsのコメント参照）。未接続の間は
   * 常にファイル読みだけを使う。
   */
  private threadList: ThreadListPort | undefined;
  private persistedThreadLookup: PersistedThreadLookupPort | undefined;
  private threadNameSetter: ThreadNameSetterPort | undefined;
  /** app-serverの反映待ちに同じスレッドへ更新要求を重ねない。 */
  private readonly requestedThreadNameUpdates = new Set<string>();
  private fileFallback: { key: string; expiresAt: number; result: ListResult } | undefined;
  /** プロファイルのホームの一覧（Issue #2427）。無ければ既定のホームだけを読む。 */
  private profileHomes: ProfileHomesPort | undefined;
  /** プロファイル分のファイル読みの結果。`invalidateFileFallback`で捨てる。 */
  private profileList: { key: string; expiresAt: number; result: ListResult } | undefined;
  /**
   * 会話ID→持ち主（プロファイルID。既定は`null`）。rolloutは置き場所が変わらないため、
   * 一覧で分かった結果を覚えて、持ち主の探索を省く（Issue #2427）。
   */
  private readonly ownerCache = new Map<string, string | null>();
  /** `getSessions`で読んだプロファイルのホームの中身。`profileList`と同じ期間だけ使い回す。 */
  private profileLoads: { expiresAt: number; loaded: LoadedSource[] } | undefined;
  private warnProfileFailure: (message: string) => void = () => undefined;
  /** 一覧の更新のたびに同じ警告を重ねない。読めるようになったら消す。 */
  private readonly warnedProfileFailures = new Map<string, string>();

  /**
   * 1行目を読めなかった会話のidと、その時の更新時刻。更新されるまで、一覧のたびに読み直さない
   * （Issue #2686）。
   */
  private readonly unreadableMetas = new Map<string, string>();

  private readonly defaultSource: RolloutSource;

  constructor(
    private readonly fs: FileSystemPort,
    private readonly paths: CodexPaths,
    private readonly cache: MetaCachePort,
  ) {
    this.defaultSource = { paths, profileId: undefined };
  }

  /**
   * プロファイルのホームを一覧へ合流させる。呼ばなければ既定のホームだけを読む。
   * `warn`には、読めずに履歴から抜けたプロファイルを伝える。
   */
  attachProfileHomes(port: ProfileHomesPort, warn?: (message: string) => void): void {
    this.profileHomes = port;
    if (warn !== undefined) {
      this.warnProfileFailure = warn;
    }
  }

  /** `thread/list` を使えるようにする。呼ばなければ従来どおりファイル読みのみで動く。 */
  attachThreadList(port: ThreadListPort): void {
    this.threadList = port;
  }

  attachPersistedThreadLookup(port: PersistedThreadLookupPort): void {
    this.persistedThreadLookup = port;
  }

  attachThreadNameSetter(port: ThreadNameSetterPort): void {
    this.threadNameSetter = port;
  }

  /**
   * 一覧を構築する。
   *
   * まず `thread/list`（issue #45）を試す。空でない結果は一覧の骨格に使い、rolloutの
   * 実在確認と名称補完に限ってファイルを読む。空か失敗のときはファイル読みへ退避し、
   * その理由を `threadListFallbackReason` に残す（黙って表示が変わらないようにするため）。
   */
  async list(options: ListOptions): Promise<ListResult> {
    const base = await this.listDefault(options);
    const { sources: profiles } = await this.profileSources();
    if (profiles.length === 0) {
      return base;
    }
    const extra = await this.listProfiles(options, profiles);
    return this.mergeResults(base, [extra], options.maxEntries);
  }

  private async listDefault(options: ListOptions): Promise<ListResult> {
    const fallbackKey = JSON.stringify(options);
    if (
      this.fileFallback !== undefined &&
      this.fileFallback.key === fallbackKey &&
      this.fileFallback.expiresAt > Date.now()
    ) {
      return this.fileFallback.result;
    }
    if (this.threadList !== undefined) {
      const useFileFallback = async (reason: string): Promise<ListResult> => {
        const fallback = await this.listFromFiles(options);
        const result = { ...fallback, threadListFallbackReason: reason };
        this.fileFallback = {
          key: fallbackKey,
          expiresAt: Date.now() + FILE_FALLBACK_CACHE_MS,
          result,
        };
        return result;
      };
      if (!Number.isSafeInteger(options.maxEntries)) {
        return useFileFallback('履歴の最大件数が安全な整数ではありません');
      }
      const maxEntries = Math.max(0, options.maxEntries);
      const availableCandidates: SessionSummary[] = [];
      let unresolved = 0;
      let sawCandidates = false;
      let scannedResult: ListResult | undefined;
      let scanFallbackReason: string | undefined;
      const outcome = await this.threadList(
        THREAD_LIST_BATCH_SIZE,
        this.paths.archivedSessions,
        async (page) => {
          if (page.rawCount === 0 && page.nextCursor !== undefined) {
            scanFallbackReason = 'thread/listの空ページが続きました';
            return false;
          }

          sawCandidates ||= page.sessions.length > 0;
          const checked = await this.availableThreadListSessions(page.sessions, options);
          availableCandidates.push(...checked.sessions);
          unresolved += checked.unresolved;
          if (availableCandidates.length >= maxEntries || page.nextCursor === undefined) {
            if (sawCandidates) {
              scannedResult = await this.finalizeThreadList(
                availableCandidates,
                maxEntries,
                unresolved,
              );
            } else {
              scanFallbackReason = 'thread/listの応答が空でした';
            }
            return false;
          }
          return true;
        },
      );

      if (!outcome.ok) {
        return useFileFallback(outcome.error);
      }
      if (scannedResult !== undefined) {
        return scannedResult;
      }
      if (scanFallbackReason !== undefined) {
        return useFileFallback(scanFallbackReason);
      }
      // テスト用・旧実装のPortがconsumePageを処理しない場合は、従来の集約結果を使う。
      if (outcome.sessions.length > 0) {
        return this.buildFromThreadList(outcome.sessions, options);
      }
      return useFileFallback('thread/listの応答が空でした');
    }

    return this.listFromFiles(options);
  }

  /** ロールアウトまたは索引が変化したため、退避時キャッシュを捨てる。 */
  invalidateFileFallback(): void {
    this.fileFallback = undefined;
    this.profileList = undefined;
    this.profileLoads = undefined;
  }

  /**
   * 登録されたプロファイルのホーム。取れなければ空と`failed`を返す。一覧は既定だけで続けて
   * よいが、持ち主を決める側は`failed`を見て、既定の会話と取り違えないようにする。
   */
  private async profileSources(): Promise<{ sources: RolloutSource[]; failed: boolean }> {
    if (this.profileHomes === undefined) {
      return { sources: [], failed: false };
    }
    try {
      const sources = (await this.profileHomes()).map((p) => ({
        paths: codexPaths(p.homeDir),
        profileId: p.id,
      }));
      this.warnedProfileFailures.delete(PROFILE_INDEX_FAILURE);
      return { sources, failed: false };
    } catch (e) {
      this.warnOnce(PROFILE_INDEX_FAILURE, `プロファイルの一覧を読めません: ${errorMessage(e)}`);
      return { sources: [], failed: true };
    }
  }

  /** プロファイル（既定のホームは渡さない）を順に読む。1つの失敗で他を止めず、失敗の有無を添えて返す。 */
  private async readEachProfile<T>(
    sources: readonly RolloutSource[],
    read: (source: RolloutSource) => Promise<T>,
  ): Promise<{ results: T[]; failed: boolean }> {
    const results: T[] = [];
    let failed = false;
    for (const source of sources) {
      const key = source.profileId ?? '';
      try {
        results.push(await read(source));
        this.warnedProfileFailures.delete(key);
      } catch (e) {
        failed = true;
        this.warnOnce(key, `プロファイル${key}の履歴を読めません: ${errorMessage(e)}`);
      }
    }
    return { results, failed };
  }

  private warnOnce(key: string, message: string): void {
    if (this.warnedProfileFailures.get(key) !== message) {
      this.warnedProfileFailures.set(key, message);
      this.warnProfileFailure(message);
    }
  }

  /**
   * プロファイル分をファイル読みで一覧にする。1つの読み込みに失敗しても、他のプロファイルと
   * 既定の一覧は出す。
   */
  private async listProfiles(
    options: ListOptions,
    sources: RolloutSource[],
    archivedOnly = false,
  ): Promise<ListResult> {
    const key = JSON.stringify([options, archivedOnly, sources.map((s) => s.profileId)]);
    if (
      this.profileList !== undefined &&
      this.profileList.key === key &&
      this.profileList.expiresAt > Date.now()
    ) {
      return this.profileList.result;
    }
    const { results: parts, failed } = await this.readEachProfile(sources, (source) =>
      this.listFromFiles(options, archivedOnly, source),
    );
    const result = this.mergeResults(
      { sessions: [], skippedIndexLines: 0, unresolved: 0 },
      parts,
      options.maxEntries,
    );
    // 読めなかった結果は使い回さず、次の更新で読み直す
    this.profileList = failed
      ? undefined
      : { key, expiresAt: Date.now() + FILE_FALLBACK_CACHE_MS, result };
    return result;
  }

  /** 並べ替えと最大件数は合流後に適用する。同じIDは先に出た方（既定）を残す。 */
  private mergeResults(base: ListResult, parts: ListResult[], maxEntries: number): ListResult {
    const seen = new Set<string>();
    const merged: SessionSummary[] = [];
    for (const session of [...base.sessions, ...parts.flatMap((p) => p.sessions)]) {
      if (!seen.has(session.id)) {
        seen.add(session.id);
        merged.push(session);
      }
    }
    const sessions = merged.sort(byUpdatedDesc).slice(0, limitOf(maxEntries));
    for (const session of sessions) {
      this.ownerCache.set(session.id, session.profileId ?? null);
    }
    const sum = (pick: (r: ListResult) => number | undefined): number =>
      [base, ...parts].reduce((n, r) => n + (pick(r) ?? 0), 0);
    return {
      ...base,
      sessions,
      skippedIndexLines: sum((r) => r.skippedIndexLines),
      unresolved: sum((r) => r.unresolved),
      ...(base.filteredOut === undefined && parts.every((p) => p.filteredOut === undefined)
        ? {}
        : { filteredOut: sum((r) => r.filteredOut) }),
    };
  }

  /** `thread/list`の1ページにスコープ絞り込みとrolloutの実在確認を適用する。 */
  private async availableThreadListSessions(
    sessions: SessionSummary[],
    options: ListOptions,
  ): Promise<{ sessions: SessionSummary[]; unresolved: number }> {
    const scoped = sessions.filter(
      (session) =>
        options.scope !== 'workspace' ||
        (session.cwd !== undefined && isWithinAny(session.cwd, options.workspaceFolders)),
    );
    const checked = await mapWithLimit(scoped, MTIME_CONCURRENCY_LIMIT, async (session) => {
      if (session.rolloutPath === undefined) {
        return session;
      }
      return (await this.fs.mtimeMs(session.rolloutPath)) === undefined ? undefined : session;
    });
    const available = checked.filter((session): session is SessionSummary => session !== undefined);
    return { sessions: available, unresolved: scoped.length - available.length };
  }

  /** 利用可能な`thread/list`候補を並べ、件数制限と名称補完を適用する。 */
  private async finalizeThreadList(
    sessions: SessionSummary[],
    maxEntries: number,
    unresolved: number,
  ): Promise<ListResult> {
    const sorted = [...sessions].sort((a, b) =>
      a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0,
    );
    const limited = sorted.slice(0, maxEntries);
    const named = await mapWithLimit(limited, MTIME_CONCURRENCY_LIMIT, async (listed) => {
      const session = await this.withForkOrigin(listed);
      if (session.threadName !== undefined || session.rolloutPath === undefined) {
        return session;
      }
      const threadName = await this.firstInstruction(session.rolloutPath);
      if (threadName === undefined) {
        return session;
      }
      this.requestThreadNameUpdate(session.id, threadName);
      return { ...session, threadName };
    });
    return { sessions: named, skippedIndexLines: 0, unresolved };
  }

  /**
   * `thread/list`が分岐元を返さないとき、ロールアウトの1行目から補う（Issue #2686）。
   * 実測（codex-cli 0.177.3）では、分岐したスレッドでも`forkedFromId`が`null`で返る。
   */
  private async withForkOrigin(session: SessionSummary): Promise<SessionSummary> {
    if (
      session.forkedFromId !== undefined ||
      session.rolloutPath === undefined ||
      this.unreadableMetas.get(session.id) === session.updatedAt
    ) {
      return session;
    }
    const meta = await this.resolveMeta(session.id, session.rolloutPath);
    // 読めずに古いキャッシュが返ったとき（分岐元の有無が不明）も、次から読み直さない
    if (meta?.forkedFromId === undefined) {
      this.unreadableMetas.set(session.id, session.updatedAt);
      return session;
    }
    this.unreadableMetas.delete(session.id);
    return typeof meta.forkedFromId === 'string'
      ? { ...session, forkedFromId: meta.forkedFromId }
      : session;
  }

  /** `thread/list`の集約結果へスコープ絞り込み、実在確認、名称補完を適用する。 */
  private async buildFromThreadList(
    sessions: SessionSummary[],
    options: ListOptions,
  ): Promise<ListResult> {
    const checked = await this.availableThreadListSessions(sessions, options);
    return this.finalizeThreadList(
      checked.sessions,
      Math.max(0, options.maxEntries),
      checked.unresolved,
    );
  }

  /**
   * archive済みのセッションだけを並べる（Mission Controlの履歴。Issue #2149の3）。
   *
   * `thread/list`は`archived`を指定しないとarchive済みを返さない（app-serverのスキーマ
   * `ThreadListParams.archived`）。`list`は指定しないため、archive済みはここでファイルから拾う。
   */
  async listArchived(options: ListOptions): Promise<SessionSummary[]> {
    const base = await this.listFromFiles(options, true);
    const { sources: profiles } = await this.profileSources();
    if (profiles.length === 0) {
      return base.sessions;
    }
    const extra = await this.listProfiles(options, profiles, true);
    return this.mergeResults(base, [extra], options.maxEntries).sessions;
  }

  /**
   * ファイルから一覧を組み立てる（`thread/list` が使えないとき、または未接続のとき）。
   *
   * ロールアウトの実在を骨格にする。`session_index.jsonl` はCodexが要約名を確定させて
   * から書かれるため、それだけを見ると始めたばかりのセッションが一覧に出てこない。
   * indexは要約名と更新時刻の供給元として重ねる（Claude Code側と同じ組み立て方）。
   *
   * `archivedOnly`ならarchive済みのロールアウトだけを並べる（`listArchived`）。
   */
  private async listFromFiles(
    options: ListOptions,
    archivedOnly = false,
    source: RolloutSource = this.defaultSource,
  ): Promise<ListResult> {
    const content = await this.fs.readTextFile(source.paths.sessionIndex);
    const { entries, skipped } =
      content === undefined ? { entries: [], skipped: 0 } : parseSessionIndex(content);
    const indexed = new Map(entries.map((e) => [e.id, e]));

    const locations = await this.locateRollouts(source);
    const located = [...locations.entries()].filter(
      ([, location]) => !archivedOnly || location.archived,
    );
    const ordered = await this.orderByRecency(located, indexed);

    const sessions: SessionSummary[] = [];
    let unresolved = 0;
    let filteredOut = 0;

    for (const { id, location, updatedAt } of ordered) {
      if (sessions.length >= Math.max(0, options.maxEntries)) {
        break;
      }

      const meta = await this.resolveMeta(id, location.filePath);
      if (meta === undefined) {
        unresolved++;
        continue;
      }
      // サブエージェントなどの派生スレッドは一覧に出さない（設計書 §4.1）
      if (!isUserThread(meta)) {
        filteredOut++;
        continue;
      }
      if (options.scope === 'workspace' && !isWithinAny(meta.cwd, options.workspaceFolders)) {
        continue;
      }

      sessions.push({
        id,
        provider: 'codex',
        threadName: indexed.get(id)?.threadName ?? (await this.firstInstruction(location.filePath)),
        updatedAt,
        cwd: meta.cwd,
        archived: location.archived,
        ...(typeof meta.forkedFromId === 'string' ? { forkedFromId: meta.forkedFromId } : {}),
        ...(source.profileId === undefined ? {} : { profileId: source.profileId }),
      });
    }

    // indexにあるのにロールアウトが消えているものは、cwdが判らないので出せない
    for (const entry of entries) {
      if (!locations.has(entry.id)) {
        unresolved++;
        this.cache.delete(entry.id);
      }
    }

    return { sessions, skippedIndexLines: skipped, unresolved, filteredOut };
  }

  /**
   * 新しい順に並べる。
   *
   * indexに更新時刻があればそれを使い、無ければファイルの更新時刻で代用する。
   */
  private async orderByRecency(
    located: Array<[string, RolloutLocation]>,
    indexed: Map<string, { updatedAt: string }>,
  ): Promise<Array<{ id: string; location: RolloutLocation; updatedAt: string }>> {
    // indexに無いものだけmtimeが要る。件数分逐次待つと台数に比例して遅くなるため
    // 並列化する（issue #382）。最終的に全件ソートするため呼び出し順は問わない。
    // ただし件数分を無制限に同時発火しないよう上限を設ける（レビュー指摘）。
    const rows = await mapWithLimit(located, MTIME_CONCURRENCY_LIMIT, async ([id, location]) => {
      const fromIndex = indexed.get(id)?.updatedAt;
      if (fromIndex !== undefined) {
        return { id, location, updatedAt: fromIndex };
      }
      const mtimeMs = await this.fs.mtimeMs(location.filePath);
      return { id, location, updatedAt: new Date(mtimeMs ?? 0).toISOString() };
    });

    return rows.sort((a, b) =>
      a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0,
    );
  }

  /**
   * 要約名が無いセッションの表示名。最初の指示を先頭数十行から拾い、一覧向けの短い見出しへ
   * 整形する。
   */
  private async firstInstruction(filePath: string): Promise<string | undefined> {
    const first = firstUserMessage(await this.fs.readHead(filePath, HEAD_LINES));
    return first === undefined ? undefined : summarize(first, FALLBACK_THREAD_NAME_LENGTH);
  }

  /**
   * 表示中に得た導出名を非同期で保存する。名前が存在するスレッドはこの経路に入らないため、
   * 手動名やCodexが既に付けた名前を上書きしない。
   */
  private requestThreadNameUpdate(threadId: string, name: string): void {
    if (this.threadNameSetter === undefined || this.requestedThreadNameUpdates.has(threadId)) {
      return;
    }
    this.requestedThreadNameUpdates.add(threadId);
    void this.threadNameSetter(threadId, name).then(
      (updated) => {
        if (!updated) {
          this.requestedThreadNameUpdates.delete(threadId);
        }
      },
      () => this.requestedThreadNameUpdates.delete(threadId),
    );
  }

  /**
   * idを指定してセッションを引く（Issue #1389、お気に入りビュー用）。
   *
   * `list`と違って`thread/list`は使わず、ロールアウトの所在と`session_index.jsonl`から
   * 指定idの分だけを組み立てる。1件ずつ引くために`thread/list`を全ページ辿るのは割に合わない。
   * 項目の組み立て方は`listFromFiles`と同じにする（派生スレッドの除外とスコープの絞り込みは
   * しない。お気に入りは人が選んだものを全ワークスペースから出すため）。
   */
  async getSessions(ids: readonly string[]): Promise<SessionSummary[]> {
    if (ids.length === 0) {
      return [];
    }
    const loaded = [await this.loadSource(this.defaultSource)];
    // プロファイルは、既定に無いIDがあるときだけ読む
    if (ids.some((id) => !loaded[0]?.locations.has(id))) {
      loaded.push(...(await this.loadProfiles()));
    }

    const resolved = await mapWithLimit(ids, MTIME_CONCURRENCY_LIMIT, async (id) => {
      const hit = loaded.find((l) => l.locations.has(id));
      const location = hit?.locations.get(id);
      if (hit === undefined || location === undefined) {
        return undefined;
      }
      const meta = await this.resolveMeta(id, location.filePath);
      if (meta === undefined) {
        return undefined;
      }
      const entry = hit.indexed.get(id);
      const updatedAt =
        entry?.updatedAt ?? new Date((await this.fs.mtimeMs(location.filePath)) ?? 0).toISOString();
      const session: SessionSummary = {
        id,
        provider: 'codex',
        threadName: entry?.threadName ?? (await this.firstInstruction(location.filePath)),
        updatedAt,
        cwd: meta.cwd,
        archived: location.archived,
        ...(typeof meta.forkedFromId === 'string' ? { forkedFromId: meta.forkedFromId } : {}),
        ...(hit.source.profileId === undefined ? {} : { profileId: hit.source.profileId }),
      };
      return session;
    });
    return resolved.filter((s): s is SessionSummary => s !== undefined);
  }

  /** 見つからないIDがお気に入りに残っていても、更新のたびに全プロファイルを読み直さない。 */
  private async loadProfiles(): Promise<LoadedSource[]> {
    if (this.profileLoads !== undefined && this.profileLoads.expiresAt > Date.now()) {
      return this.profileLoads.loaded;
    }
    const { sources, failed: listFailed } = await this.profileSources();
    const { results: loaded, failed } = await this.readEachProfile(sources, (source) =>
      this.loadSource(source),
    );
    this.profileLoads =
      listFailed || failed ? undefined : { expiresAt: Date.now() + FILE_FALLBACK_CACHE_MS, loaded };
    return loaded;
  }

  private async loadSource(source: RolloutSource): Promise<LoadedSource> {
    const content = await this.fs.readTextFile(source.paths.sessionIndex);
    const entries = content === undefined ? [] : parseSessionIndex(content).entries;
    return {
      source,
      locations: await this.locateRollouts(source),
      indexed: new Map(entries.map((e) => [e.id, e])),
    };
  }

  /** 会話ビューアなど、全文を読む用途のためにロールアウトの場所を解決する。 */
  async resolveRolloutPath(sessionId: string): Promise<string | undefined> {
    return (await this.locateOne(sessionId)).found?.location.filePath;
  }

  /**
   * `resolveRolloutPath`と同じ場所を返す。読めないプロファイルかフォルダーがあって見つからない
   * ときは、「無い」と言い切れないので例外にする（系列の年表、Issue #2742）。
   */
  async resolveRolloutPathOrThrow(sessionId: string): Promise<string | undefined> {
    const { found, failed } = await this.locateOne(sessionId);
    if (found !== undefined) return found.location.filePath;
    if (failed) throw new Error('会話記録を探せません。読めないプロファイルがあります');
    const { sources } = await this.profileSources();
    for (const { paths } of [this.defaultSource, ...sources]) {
      for (const dir of [paths.sessions, paths.archivedSessions]) {
        if ((await this.fs.unreadableDirectory?.(dir)) !== undefined) {
          throw new Error('会話記録を探せません。読めないフォルダーがあります');
        }
      }
    }
    return undefined;
  }

  /**
   * 会話の持ち主のプロファイルID（Issue #2427）。既定のホームにあれば、またはどこにも無ければ
   * `undefined`。登録が消えたプロファイルのディレクトリにあるときも、そのIDを返す（呼び出し側が
   * 登録を確かめ、既定で開かずに断る）。一覧で分かった結果を先に見て、探索を省く。
   *
   * 読めないプロファイルがあって見つからないときは例外にする。`undefined`を返すと、別の
   * アカウントの会話を既定のアカウントで操作してしまう。
   */
  async ownerOf(sessionId: string): Promise<string | undefined> {
    const known = this.ownerCache.get(sessionId);
    if (known !== undefined) {
      return known ?? undefined;
    }
    const { found, failed } = await this.locateOne(sessionId);
    if (found !== undefined) {
      this.ownerCache.set(sessionId, found.source.profileId ?? null);
      return found.source.profileId;
    }
    const orphan = await this.locateInUnregisteredProfile(sessionId);
    if (orphan !== undefined) {
      this.ownerCache.set(sessionId, orphan);
      return orphan;
    }
    if (failed) {
      throw new Error(
        'この会話のアカウントを確かめられません。読めないプロファイルがあります。ログを確認してください',
      );
    }
    return undefined;
  }

  /**
   * 既定のホーム、登録済みのプロファイルの順に探す。`failed`は、読めないプロファイルがあって
   * 「どこにも無い」と言い切れないこと。
   */
  private async locateOne(sessionId: string): Promise<{
    found: { location: RolloutLocation; source: RolloutSource } | undefined;
    failed: boolean;
  }> {
    const own = (await this.locateRollouts(this.defaultSource)).get(sessionId);
    if (own !== undefined) {
      return { found: { location: own, source: this.defaultSource }, failed: false };
    }
    const { sources, failed: listFailed } = await this.profileSources();
    const { results, failed } = await this.readEachProfile(sources, async (source) => ({
      location: (await this.locateRollouts(source)).get(sessionId),
      source,
    }));
    for (const { location, source } of results) {
      if (location !== undefined) {
        return { found: { location, source }, failed: false };
      }
    }
    return { found: undefined, failed: listFailed || failed };
  }

  /**
   * 登録が消えた（または索引が読めない）のにホームのディレクトリが残るプロファイルから探す。
   * 読めないディレクトリは飛ばす。登録されていないので、会話の持ち主を疑う材料にしない。
   */
  private async locateInUnregisteredProfile(sessionId: string): Promise<string | undefined> {
    const names = await this.fs.listSubdirectories?.(`${this.paths.home}/profiles`);
    if (names === undefined || names.length === 0) {
      return undefined;
    }
    const registered = new Set((await this.profileSources()).sources.map((s) => s.profileId));
    for (const name of names) {
      if (!isValidProfileId(name) || registered.has(name)) {
        continue;
      }
      const source = { paths: codexPaths(`${this.paths.home}/profiles/${name}`), profileId: name };
      const locations = await this.locateRollouts(source).catch(() => undefined);
      if (locations?.has(sessionId) === true) {
        return name;
      }
    }
    return undefined;
  }

  /**
   * 新セッションへの引き継ぎに使えるロールアウトを解決する。
   *
   * JSONLの先頭メタデータが一致し、Codexが同じIDを`thread/read`で取得できるまで待たせる。
   * 作成日時が古いセッションも確認できるよう、履歴一覧の掲載順には依存しない。
   */
  async resolveHandoffRolloutPath(sessionId: string): Promise<string | undefined> {
    const { found } = await this.locateOne(sessionId);
    if (found === undefined) {
      return undefined;
    }
    const filePath = found.location.filePath;
    const meta = parseSessionMeta((await this.fs.readFirstLine(filePath)) ?? '');
    if (meta?.sessionId !== sessionId || this.persistedThreadLookup === undefined) {
      return undefined;
    }
    return (await this.persistedThreadLookup(sessionId, found.source.profileId))
      ? filePath
      : undefined;
  }

  /** id → ロールアウトの所在。archived_sessions 配下かどうかがアーカイブ状態そのもの。 */
  private async locateRollouts(
    source: RolloutSource = this.defaultSource,
  ): Promise<Map<string, RolloutLocation>> {
    const map = new Map<string, RolloutLocation>();

    const active = await this.fs.listRollouts(source.paths.sessions);
    for (const filePath of active) {
      const id = sessionIdFromRolloutName(basenameOf(filePath));
      if (id !== undefined) {
        map.set(id, { filePath, archived: false });
      }
    }

    const archived = await this.fs.listRollouts(source.paths.archivedSessions);
    for (const filePath of archived) {
      const id = sessionIdFromRolloutName(basenameOf(filePath));
      if (id !== undefined) {
        map.set(id, { filePath, archived: true });
      }
    }

    return map;
  }

  private async resolveMeta(id: string, filePath: string): Promise<SessionMeta | undefined> {
    const cached = this.cache.get(id);
    // 分岐元の有無を持たない古いキャッシュは一度だけ読み直す（Issue #2686）。派生スレッドは
    // 一覧に出さないので、読み直さない
    if (cached !== undefined && (cached.forkedFromId !== undefined || !isUserThread(cached))) {
      return cached;
    }

    const line = await this.fs.readFirstLine(filePath);
    const meta = line === undefined ? undefined : parseSessionMeta(line);
    if (meta === undefined) {
      return cached;
    }

    this.cache.set(id, meta);
    return meta;
  }

  /** 実体が消えたセッションのキャッシュを落とす。 */
  async pruneCache(): Promise<number> {
    const locations = await this.locateRollouts();
    // プロファイルの会話のメタも同じキャッシュに入る。読めないプロファイルがあるときは、
    // その分を誤って捨てないよう何も消さない（Issue #2427）
    const { sources, failed: listFailed } = await this.profileSources();
    const { results, failed } = await this.readEachProfile(sources, (source) =>
      this.locateRollouts(source),
    );
    if (listFailed || failed) {
      return 0;
    }
    for (const id of results.flatMap((found) => [...found.keys()])) {
      locations.set(id, { filePath: '', archived: false });
    }
    let removed = 0;
    for (const id of this.cache.keys()) {
      if (!locations.has(id)) {
        this.cache.delete(id);
        removed++;
      }
    }
    return removed;
  }
}
