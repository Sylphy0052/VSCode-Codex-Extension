import type { CodexPaths } from '../codex/cliLocator';
import { summarize } from '../codex/conversation';
import { parseSessionIndex } from '../codex/sessionIndex';
import {
  firstUserMessage,
  isUserThread,
  parseSessionMeta,
  sessionIdFromRolloutName,
} from '../codex/sessionMeta';
import type { SessionMeta, SessionSummary } from '../codex/types';
import { mapWithLimit } from '../util/concurrency';
import { basenameOf, isWithinAnyRoot } from '../util/paths';
import type {
  FileSystemPort,
  MetaCachePort,
  PersistedThreadLookupPort,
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

  constructor(
    private readonly fs: FileSystemPort,
    private readonly paths: CodexPaths,
    private readonly cache: MetaCachePort,
  ) {}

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
    const named = await mapWithLimit(limited, MTIME_CONCURRENCY_LIMIT, async (session) => {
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
    return (await this.listFromFiles(options, true)).sessions;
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
  private async listFromFiles(options: ListOptions, archivedOnly = false): Promise<ListResult> {
    const content = await this.fs.readTextFile(this.paths.sessionIndex);
    const { entries, skipped } =
      content === undefined ? { entries: [], skipped: 0 } : parseSessionIndex(content);
    const indexed = new Map(entries.map((e) => [e.id, e]));

    const locations = await this.locateRollouts();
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
    const content = await this.fs.readTextFile(this.paths.sessionIndex);
    const entries = content === undefined ? [] : parseSessionIndex(content).entries;
    const indexed = new Map(entries.map((e) => [e.id, e]));
    const locations = await this.locateRollouts();

    const resolved = await mapWithLimit(ids, MTIME_CONCURRENCY_LIMIT, async (id) => {
      const location = locations.get(id);
      if (location === undefined) {
        return undefined;
      }
      const meta = await this.resolveMeta(id, location.filePath);
      if (meta === undefined) {
        return undefined;
      }
      const entry = indexed.get(id);
      const updatedAt =
        entry?.updatedAt ?? new Date((await this.fs.mtimeMs(location.filePath)) ?? 0).toISOString();
      const session: SessionSummary = {
        id,
        provider: 'codex',
        threadName: entry?.threadName ?? (await this.firstInstruction(location.filePath)),
        updatedAt,
        cwd: meta.cwd,
        archived: location.archived,
      };
      return session;
    });
    return resolved.filter((s): s is SessionSummary => s !== undefined);
  }

  /** 会話ビューアなど、全文を読む用途のためにロールアウトの場所を解決する。 */
  async resolveRolloutPath(sessionId: string): Promise<string | undefined> {
    return (await this.locateRollouts()).get(sessionId)?.filePath;
  }

  /**
   * 新セッションへの引き継ぎに使えるロールアウトを解決する。
   *
   * JSONLの先頭メタデータが一致し、Codexが同じIDを`thread/read`で取得できるまで待たせる。
   * 作成日時が古いセッションも確認できるよう、履歴一覧の掲載順には依存しない。
   */
  async resolveHandoffRolloutPath(sessionId: string): Promise<string | undefined> {
    const filePath = await this.resolveRolloutPath(sessionId);
    if (filePath === undefined) {
      return undefined;
    }
    const meta = parseSessionMeta((await this.fs.readFirstLine(filePath)) ?? '');
    if (meta?.sessionId !== sessionId || this.persistedThreadLookup === undefined) {
      return undefined;
    }
    return (await this.persistedThreadLookup(sessionId)) ? filePath : undefined;
  }

  /** id → ロールアウトの所在。archived_sessions 配下かどうかがアーカイブ状態そのもの。 */
  private async locateRollouts(): Promise<Map<string, RolloutLocation>> {
    const map = new Map<string, RolloutLocation>();

    const active = await this.fs.listRollouts(this.paths.sessions);
    for (const filePath of active) {
      const id = sessionIdFromRolloutName(basenameOf(filePath));
      if (id !== undefined) {
        map.set(id, { filePath, archived: false });
      }
    }

    const archived = await this.fs.listRollouts(this.paths.archivedSessions);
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
    if (cached !== undefined) {
      return cached;
    }

    const line = await this.fs.readFirstLine(filePath);
    if (line === undefined) {
      return undefined;
    }

    const meta = parseSessionMeta(line);
    if (meta === undefined) {
      return undefined;
    }

    this.cache.set(id, meta);
    return meta;
  }

  /** 実体が消えたセッションのキャッシュを落とす。 */
  async pruneCache(): Promise<number> {
    const locations = await this.locateRollouts();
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
