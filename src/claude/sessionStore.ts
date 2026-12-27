import { FIRST_PROMPT_MAX, type SessionSummary } from '../codex/types';
import type { FileSystemPort, HeadDigest } from '../session/ports';
import {
  isWithinAny,
  MTIME_CONCURRENCY_LIMIT,
  type ListOptions,
  type ListResult,
} from '../session/sessionStore';
import { mapWithLimit } from '../util/concurrency';
import { basenameOf } from '../util/paths';
import type { ClaudePaths } from './cliLocator';
import { ClaudeSessionNameStore } from './sessionNames';
import { ClaudeSessionIndex, type ClaudeSessionIndexEntry } from './sessionIndex';
import {
  createTranscriptHeadReader,
  parseTranscriptHead,
  sessionIdFromTranscriptName,
  transcriptDirSlug,
} from './transcript';
import type { TranscriptMeta } from './types';

/**
 * 素性を得るために読む先頭行数。
 * `queue-operation` などが数行挟まるため1行では足りない。
 *
 * 40行では足りない（Issue #1145）。hookの出力やIDEの選択範囲がattachmentとして
 * 積まれるセッションでは最初の発言が100行目を越えることがあり、実測216件のうち4件で
 * 名前を取りこぼしていた。`readHeadUntil` は素性が揃った時点で読むのをやめるため、
 * 上限を上げても通常のセッションで読む量は変わらない。
 */
const HEAD_LINES = 128;

/**
 * 素性を読むときに1ファイルから読み込むバイト数の上限（Issue #885）。
 *
 * transcriptは1行にtool_resultを丸ごと積むため、40行が数MBになることがある。
 * cwdとsessionIdは通常先頭の数行で揃うので、揃わないまま膨らんだファイルは
 * ここで打ち切って次へ進む。
 */
const HEAD_MAX_BYTES = 256 * 1024;

/**
 * 裏の指示だけで終わったセッションを表す印（Issue #1145）。
 *
 * `/usage` のようなスラッシュコマンドは、statuslineなどが裏で起動したものであって
 * 人が始めた作業ではない。手元では216件中86件（40%）がこれに当たり、すべて
 * `(名称未設定)` として履歴に並んで一覧を読めなくしていた。
 */
const BACKGROUND_ONLY = 'background-only';

/**
 * 裏の指示だけで終わったセッションか（Issue #1145）。
 *
 * 発言の形をしたエントリはあるのに、制御タグ（`<command-name>` など）を落とすと本文が
 * 何も残らない、という状態を見る。`/usage` のようなスラッシュコマンドがこれに当たる。
 *
 * 発言そのものが1件も無いセッションは対象にしない。始めたばかりでまだ最初の指示が
 * 書かれていない場合が同じ形になるため、消すと進行中のセッションが履歴から消える。
 *
 * 判定の材料は先頭 `HEAD_LINES` 行の範囲で集めたものなので、それより後ろに最初の発言が
 * あるセッションは誤って外れうる。手元の実測では最初の発言は最も遅いもので114行目に
 * あり、128行の範囲に収まっている。外れても消えるのは一覧の1行だけで、transcriptは
 * そのまま残る。
 */
function isBackgroundOnly(meta: TranscriptMeta): boolean {
  return (
    meta.sawUserEntry && (meta.firstUserText === undefined || meta.firstUserText.trim() === '')
  );
}

/**
 * 表示名。人の発言が無いセッションは `cross-session-message` の本文で代える
 * （Issue未起票、2026-09-13）。オーケストレーターとpeerセッション間のやり取りだけの
 * セッションは、これが無いと全件 `(名称未設定)` になり一覧で見分けが付かない。
 */
function displayName(meta: TranscriptMeta): string | undefined {
  return meta.firstUserText ?? meta.peerMessageText;
}

/**
 * 索引を作り直す範囲（Issue #885）。
 *
 * `limit` を指定すると件数が揃った時点で走査をやめる（初回表示を早く出すため）。
 * 省くと範囲内を最後まで走査する（索引を完成させるため）。
 */
interface RefreshScope {
  scope: ListOptions['scope'];
  workspaceFolders: string[];
  limit?: number;
}

/** `ClaudeSessionStore.refreshFile` が返す、索引が変わったセッション（Issue #1402）。 */
export interface ClaudeTranscriptChange {
  sessionId: string;
  /** 変化の前後のcwd（分かるものだけ）。空なら、どのワークスペースの一覧にも出ない。 */
  cwds: string[];
}

/** 索引がどの範囲で作られたかを表す鍵（Issue #885）。 */
function scopeKey(scope: RefreshScope | undefined): string {
  if (scope === undefined) {
    return 'all:';
  }
  return `${scope.scope}:${[...scope.workspaceFolders].sort().join('\u0000')}`;
}

/**
 * Claude Code のセッション一覧。
 *
 * Codexの `session_index.jsonl` にあたる索引が無いため、前回読み取った一覧を
 * `globalState`へ保存する。起動時はそのスナップショットを返し、実ファイルとの照合は
 * バックグラウンドで行う。
 *
 * 表示名は「人が付けた名前（`ClaudeSessionNameStore`） > transcriptの最初の発言」の順で
 * 解決する（issue #199）。CLI側の `rename_session` は実在するが読み戻す索引が無いため、
 * ここでは使わない（`control.ts` の `buildRenameSessionRequest` のJSDoc参照）。
 */
export class ClaudeSessionStore {
  private refreshing = false;
  private refreshScheduled = false;
  private stale = true;
  private unresolved = 0;
  /** 裏の指示だけのセッションとして一覧から外した件数（Issue #1145）。 */
  private filteredOut = 0;
  private onRefreshed: (() => void) | undefined;
  /**
   * 直近の `list` が求めた範囲（Issue #885）。バックグラウンドの照合はこの範囲を引き継ぐ。
   * 以前は範囲を渡さずに走らせていたため、起動直後に全transcriptを開き直していた。
   */
  private lastScope: RefreshScope | undefined;
  /**
   * 索引を作ったときの範囲（Issue #885）。ワークスペース絞り込みで作った索引には
   * 他のワークスペースのセッションが入らないため、`scope` を切り替えたら
   * `stale` と同じ扱いで照合し直す。これが無いと `scope: all` へ変えたとき、
   * 絞り込み済みの索引をそのまま返して他ワークスペースのセッションが消える。
   */
  private indexedScopeKey: string | undefined;

  constructor(
    private readonly fs: FileSystemPort,
    private readonly paths: ClaudePaths,
    /**
     * 人が付け直した名前の保存先（issue #199）。既定はテスト等で使い回せる no-op
     * （`ClaudeSessionNameStore` のJSDoc参照）。
     */
    private readonly names: ClaudeSessionNameStore = new ClaudeSessionNameStore(),
    private readonly index: ClaudeSessionIndex = new ClaudeSessionIndex(),
  ) {}

  async list(options: ListOptions): Promise<ListResult> {
    this.lastScope = { scope: options.scope, workspaceFolders: options.workspaceFolders };
    // 索引が無いとき、および索引が別の範囲で作られているときは、その場で作り直す。
    // 後者を待たずに返すと、`scope` を切り替えた直後の1回だけ絞り込み済みの索引が
    // そのまま出てしまう（Issue #885）
    if (this.index.all().length === 0 || this.indexedScopeKey !== scopeKey(this.lastScope)) {
      await this.refreshIndex({ ...this.lastScope, limit: options.maxEntries });
      this.scheduleRefresh();
    } else if (this.stale) {
      this.scheduleRefresh();
    }

    return this.listFromIndex(options);
  }

  /**
   * バックグラウンド照合の完了を受ける。履歴ツリーの再描画に使う。watcherからの差分更新
   * （`refreshFile`）では呼ばない（Issue #1402）。
   */
  setOnRefreshed(listener: (() => void) | undefined): void {
    this.onRefreshed = listener;
  }

  /**
   * watcherから呼ぶ差分更新。変更されたtranscriptだけを読み直し、全件のmtime取得を避ける。
   *
   * `onRefreshed`は呼ばず、変わったセッションを返す（Issue #1402）。一覧を作り直すかは
   * 呼び出し側が範囲（ワークスペース外のセッションか）を見て決め、間引いて行う。
   * 索引に変化が無ければ`undefined`。
   */
  async refreshFile(filePath: string): Promise<ClaudeTranscriptChange | undefined> {
    const id = sessionIdFromTranscriptName(basenameOf(filePath));
    if (id === undefined) {
      return undefined;
    }
    const previous = this.index.get(filePath);
    const stat = await this.statFile(filePath);
    let cwd: string | undefined;
    if (stat.mtimeMs === undefined) {
      this.index.delete(filePath);
    } else {
      if (previous !== undefined && previous.mtimeMs === stat.mtimeMs) {
        return undefined;
      }
      if (
        this.canSkipHeadRead(previous, stat) &&
        (await this.headUnchanged(filePath, previous.head))
      ) {
        // 索引に既にあるファイルへの通常の追記（サイズ増加・inode不変・先頭の範囲が
        // 同じ内容）。先頭は変わらないため読み直さず、mtime/size/ino/updatedAtだけ
        // 更新する（Issue #1460, #1466）
        cwd = previous.session.cwd;
        this.index.set({
          filePath,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          ino: stat.ino,
          head: previous.head,
          session: { ...previous.session, updatedAt: new Date(stat.mtimeMs).toISOString() },
        });
      } else {
        const { meta, head } = await this.readHeadMeta(filePath);
        // 裏の指示だけのセッションは索引に入れない（Issue #1145）。`/usage` を打つたびに
        // 履歴が1件増えるのを防ぐ
        cwd = meta?.cwd;
        if (meta === undefined || isBackgroundOnly(meta)) {
          this.index.delete(filePath);
        } else {
          this.index.set({
            filePath,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            ino: stat.ino,
            head,
            session: {
              id,
              provider: 'claude',
              threadName: displayName(meta),
              updatedAt: new Date(
                (stat.mtimeMs ?? Date.parse(meta.startedAt ?? '')) || 0,
              ).toISOString(),
              cwd: meta.cwd,
              archived: false,
              // 名前を付けた後も最初の依頼文で探せるように持つ（Issue #2178）
              ...(meta.firstUserText === undefined
                ? {}
                : { firstPrompt: meta.firstUserText.slice(0, FIRST_PROMPT_MAX) }),
            },
          });
        }
      }
    }
    this.index.requestPersist();
    // 消えた・一覧から外れたセッションは、索引にあったときのcwdで範囲を判定する
    const cwds = [previous?.session.cwd, cwd].filter((c): c is string => c !== undefined);
    return { sessionId: id, cwds };
  }

  /** `refreshFile` の即時flush（Issue #1460）。deactivateからの最適化用の呼び出しを想定する。 */
  async flushIndex(): Promise<void> {
    await this.index.flush();
  }

  /**
   * `mtimeMs` に加えてサイズ・inodeも取る（Issue #1460）。`statLite` を持たないポート
   * （テストのフェイク等）では `mtimeMs` だけ取り、`canSkipHeadRead` を常に false にして
   * 安全側（先頭を読み直す）へ倒す。
   */
  private async statFile(
    filePath: string,
  ): Promise<{ mtimeMs: number | undefined; size: number | undefined; ino: number | undefined }> {
    const statLite = this.fs.statLite?.bind(this.fs);
    if (statLite === undefined) {
      return { mtimeMs: await this.fs.mtimeMs(filePath), size: undefined, ino: undefined };
    }
    const stat = await statLite(filePath);
    return stat ?? { mtimeMs: undefined, size: undefined, ino: undefined };
  }

  /**
   * 索引にある `previous` へ、`readHeadMeta` を省いて先頭の読み直しを飛ばせるか
   * （Issue #1460）。新しいファイル・サイズ縮小（切り詰め）・inode変化（同じパスへの
   * 置き換え）・旧schema（sizeが無い）のいずれかなら false を返し、呼び出し側に
   * 先頭を読み直させる。
   *
   * true でも、同じinodeのまま書き直された場合（途中の行を消した後の追記でサイズが
   * 戻った等）を区別できない。呼び出し側は続けて `headUnchanged` で先頭の範囲を
   * 照合する（Issue #1466）。
   */
  private canSkipHeadRead(
    previous: ClaudeSessionIndexEntry | undefined,
    stat: { mtimeMs: number | undefined; size: number | undefined; ino: number | undefined },
  ): previous is ClaudeSessionIndexEntry {
    if (previous === undefined || previous.size === undefined || stat.size === undefined) {
      return false;
    }
    if (stat.size < previous.size) {
      return false;
    }
    if (previous.ino !== undefined && stat.ino !== undefined && previous.ino !== stat.ino) {
      return false;
    }
    return true;
  }

  /**
   * 素性を読み終えた先頭の範囲が、索引を作ったときと同じ内容か（Issue #1466）。
   * 範囲を持たないエントリ（旧schema・範囲が確定しなかった）や、照合できないポート
   * では false を返し、呼び出し側に先頭を読み直させる。
   */
  private async headUnchanged(filePath: string, head: HeadDigest | undefined): Promise<boolean> {
    const digestHead = this.fs.digestHead?.bind(this.fs);
    if (head === undefined || digestHead === undefined) {
      return false;
    }
    return (await digestHead(filePath, head.bytes)) === head.sha256;
  }

  private listFromIndex(options: ListOptions): ListResult {
    const ordered = this.index
      .all()
      .sort((a, b) => b.session.updatedAt.localeCompare(a.session.updatedAt));

    const sessions: SessionSummary[] = [];

    for (const { session, filePath } of ordered) {
      if (sessions.length >= Math.max(0, options.maxEntries)) {
        break;
      }
      if (
        options.scope === 'workspace' &&
        !isWithinAny(session.cwd ?? '', options.workspaceFolders)
      ) {
        continue;
      }
      sessions.push({
        ...session,
        // 解決順: 人が付けた名前 > transcriptの最初の発言（issue #199の受入基準）
        threadName: this.names.get(session.id) ?? session.threadName,
        // 索引の保存形式は変えず、読み出す時に付ける（既存の索引にも効く。Issue #2178）
        transcriptPath: filePath,
      });
    }

    return {
      sessions,
      skippedIndexLines: 0,
      unresolved: this.unresolved,
      filteredOut: this.filteredOut,
    };
  }

  /**
   * idを指定してセッションを引く（Issue #1389、お気に入りビュー用）。
   *
   * 索引は作り直さず、`onRefreshed` も呼ばない。お気に入りは全ワークスペースから出すため、
   * `list` を `scope: 'all'` で呼ぶと、履歴ビューの範囲で作った索引との間で作り直しが交互に
   * 続いていた（Issue #1389）。索引に載っているものはそこから返し、載っていないものだけ
   * `projects/` を1回走査してtranscriptの先頭を読む。
   */
  async getSessions(ids: readonly string[]): Promise<SessionSummary[]> {
    const sessions: SessionSummary[] = [];
    const missing: string[] = [];
    for (const id of ids) {
      const indexed = this.index.findBySessionId(id);
      if (indexed !== undefined && (await this.fs.mtimeMs(indexed.filePath)) !== undefined) {
        sessions.push(indexed.session);
      } else {
        missing.push(id);
      }
    }

    if (missing.length > 0) {
      const files = new Map<string, string>();
      for (const filePath of await this.listAllJsonl()) {
        const id = sessionIdFromTranscriptName(basenameOf(filePath));
        if (id !== undefined) {
          files.set(id, filePath);
        }
      }
      for (const id of missing) {
        const filePath = files.get(id);
        if (filePath === undefined) {
          continue;
        }
        const entry = await this.readIndexEntry(filePath, id, await this.statFile(filePath));
        if (entry !== undefined && entry !== BACKGROUND_ONLY) {
          sessions.push(entry.session);
        }
      }
    }

    // 解決順: 人が付けた名前 > transcriptの最初の発言（`listFromIndex` と同じ）
    return sessions.map((session) => ({
      ...session,
      threadName: this.names.get(session.id) ?? session.threadName,
    }));
  }

  /** 索引に載っているtranscriptの場所。走査も読み込みもしない（同期で引ける）。 */
  knownTranscriptPath(sessionId: string): string | undefined {
    return this.index.findBySessionId(sessionId)?.filePath;
  }

  /** 人が付けた名前を読む（issue #199）。付けていなければ `undefined`。 */
  getName(sessionId: string): string | undefined {
    return this.names.get(sessionId);
  }

  /**
   * 人が付けた名前を保存する（issue #199）。ウィンドウのリロード後も `list` / `getName` に
   * 反映される（`globalState` 実体への書き込みが `await` で確定してから返る）。
   */
  async rename(sessionId: string, name: string): Promise<void> {
    await this.names.set(sessionId, name);
  }

  /**
   * 会話ビューアなど、全文を読む用途のために場所を解決する。
   *
   * 索引に載っていればそこから引く（Issue #887）。この経路は会話を開くたび
   * （リロード後の復元を含む）に通るため、毎回 `projects/` を再帰走査していると
   * 復元されるタブの枚数だけ走査が積み上がる。索引が指すパスは消えていることが
   * あるので、実在を確かめてから返す。
   */
  async resolveTranscriptPath(sessionId: string): Promise<string | undefined> {
    const indexed = this.index.findBySessionId(sessionId);
    if (indexed !== undefined && (await this.fs.mtimeMs(indexed.filePath)) !== undefined) {
      return indexed.filePath;
    }
    const found = await this.listAllJsonl();
    return found.find(
      (filePath) => sessionIdFromTranscriptName(basenameOf(filePath)) === sessionId,
    );
  }

  /**
   * `resolveTranscriptPath`と同じ場所を返す。読めないフォルダーがあって見つからないときは、
   * 「無い」と言い切れないので例外にする（系列の年表、Issue #2742）。記録がどのフォルダーに
   * あるかは分からないので、別の作業フォルダーの記録の置き場所を読めないときも例外にする。
   */
  async resolveTranscriptPathOrThrow(sessionId: string): Promise<string | undefined> {
    const found = await this.resolveTranscriptPath(sessionId);
    if (found !== undefined) return found;
    const unreadable = await this.unreadableRecordDirectory();
    if (unreadable !== undefined) {
      throw new Error(`会話記録を探せません。読めないフォルダーがあります: ${unreadable}`);
    }
    // 上の探索だけが一時的に失敗していると、ここまで来ても「無い」とは言い切れない。
    // 読めると確かめた後にもう1度探す（Issue #2889）
    return this.resolveTranscriptPath(sessionId);
  }

  /** 会話記録の置き場所のうち、あるのに開けない最初のフォルダー。 */
  private async unreadableRecordDirectory(): Promise<string | undefined> {
    for (const root of await this.projectRoots()) {
      const unreadable = await this.fs.unreadableDirectory?.(root);
      if (unreadable !== undefined) return unreadable;
    }
    // `profiles`自体を開けないと、`projectRoots`にプロファイルが1つも載らない（Issue #2889）。
    // 開けるときは、記録と関係の無いフォルダーを見ないよう中は調べない
    const profilesDir = this.profilesDir();
    if (
      this.fs.listDirectory === undefined ||
      (await this.fs.listDirectory(profilesDir)) !== undefined
    ) {
      return undefined;
    }
    return this.fs.unreadableDirectory?.(profilesDir);
  }

  /**
   * idから作業ディレクトリを引く。
   *
   * リロードで復元されたパネルはcwdを持たないため、transcriptの素性から取り戻す。
   */
  async resolveCwd(sessionId: string): Promise<string | undefined> {
    // 実体が消えていれば undefined を返す契約は変えない（呼び出し側はワークスペース
    // フォルダへ退避する）。そのうえで、解決できたパスが索引の指す先と同じなら
    // 索引が持つcwdをそのまま使い、transcriptを開き直さない（Issue #887）
    const filePath = await this.resolveTranscriptPath(sessionId);
    if (filePath === undefined) {
      return undefined;
    }
    const indexed = this.index.findBySessionId(sessionId);
    if (indexed?.filePath === filePath && indexed.session.cwd !== undefined) {
      return indexed.session.cwd;
    }
    return (await this.readHeadMeta(filePath)).meta?.cwd;
  }

  /** 初回・キャッシュ不整合時だけtranscriptを照合する。 */
  private async refreshIndex(scope?: RefreshScope): Promise<void> {
    if (this.refreshing) {
      return;
    }
    this.refreshing = true;
    try {
      const next = await this.readIndexFromFiles(scope);
      this.index.replace(next.entries);
      this.unresolved = next.unresolved;
      this.filteredOut = next.filteredOut;
      // 件数で打ち切ったなら索引は途中までなので、あとで走査し直す必要がある
      this.stale = scope?.limit !== undefined;
      this.indexedScopeKey = scopeKey(scope);
      // 初回のrefreshIndex完了を索引へ知らせる（Issue #1460レビュー指摘）。これより前の
      // watcher発requestPersistは書き込みを予約せず待っていたので、ここで初めて予約が動く
      this.index.markReady();
      this.onRefreshed?.();
    } finally {
      this.refreshing = false;
    }
  }

  private scheduleRefresh(): void {
    if (this.refreshScheduled || this.refreshing) {
      return;
    }
    this.refreshScheduled = true;
    setTimeout(() => {
      this.refreshScheduled = false;
      // 件数上限だけ外し、ワークスペースの絞り込みは引き継ぐ（Issue #885）
      void this.refreshIndex(this.lastScope).catch(() => undefined);
    }, 0);
  }

  private async readIndexFromFiles(scope?: RefreshScope): Promise<{
    entries: ClaudeSessionIndexEntry[];
    unresolved: number;
    filteredOut: number;
  }> {
    const narrowed = await this.narrowedTranscripts(scope);
    if (narrowed !== undefined) {
      const result = await this.buildEntries(narrowed, scope);
      // ディレクトリ名はcwdと食い違うことがある（`transcriptDirSlug`のJSDoc参照）。
      // 1件も拾えなかったときだけ全走査へ広げ、絞り込みの取りこぼしを防ぐ
      if (result.entries.length > 0) {
        return result;
      }
    }
    return this.buildEntries(await this.listAllJsonl(), scope);
  }

  /**
   * 履歴を読む`projects`の一覧。既定の`<home>/projects`に、プロファイルごとの
   * `<home>/profiles/<id>/projects`を足す（Issue #2427）。プロファイルの会話の履歴は
   * 既定と別の場所へ書かれるため、足さないと一覧にもresumeにも出ない。
   */
  private async projectRoots(): Promise<string[]> {
    const roots = [this.paths.projects];
    const listSubdirectories = this.fs.listSubdirectories?.bind(this.fs);
    if (listSubdirectories === undefined) {
      return roots;
    }
    const profilesDir = this.profilesDir();
    for (const name of await listSubdirectories(profilesDir).catch(() => [])) {
      roots.push(`${profilesDir}/${name}/projects`);
    }
    return roots;
  }

  /** プロファイルごとのホームを置く場所（Issue #2427）。 */
  private profilesDir(): string {
    return `${this.paths.home}/profiles`;
  }

  private async listAllJsonl(): Promise<string[]> {
    // プロファイルの`projects`が無い・読めないときは、既定の履歴だけを返す
    const lists = await Promise.all(
      (await this.projectRoots()).map((root) =>
        root === this.paths.projects
          ? this.fs.listJsonl(root)
          : this.fs.listJsonl(root).catch(() => []),
      ),
    );
    return lists.flat();
  }

  /**
   * ワークスペース絞り込みのとき、`projects/` 直下のディレクトリ名だけで候補を削る
   * （Issue #885）。絞り込めない条件なら `undefined` を返し、呼び出し側が全走査する。
   */
  private async narrowedTranscripts(scope?: RefreshScope): Promise<string[] | undefined> {
    const listSubdirectories = this.fs.listSubdirectories?.bind(this.fs);
    if (scope?.scope !== 'workspace' || listSubdirectories === undefined) {
      return undefined;
    }
    const prefixes = scope.workspaceFolders
      .map((folder) => transcriptDirSlug(folder))
      .filter((slug) => slug !== '');
    if (prefixes.length === 0) {
      return undefined;
    }
    const dirs: string[] = [];
    for (const root of await this.projectRoots()) {
      const names = await listSubdirectories(root).catch(() => []);
      for (const name of names) {
        if (prefixes.some((prefix) => name === prefix || name.startsWith(`${prefix}-`))) {
          dirs.push(`${root}/${name}`);
        }
      }
    }
    if (dirs.length === 0) {
      return undefined;
    }
    const nested = await mapWithLimit(dirs, MTIME_CONCURRENCY_LIMIT, (dir) =>
      this.fs.listJsonl(dir),
    );
    return nested.flat();
  }

  private async buildEntries(
    files: readonly string[],
    scope?: RefreshScope,
  ): Promise<{
    entries: ClaudeSessionIndexEntry[];
    unresolved: number;
    filteredOut: number;
  }> {
    const named = files
      .map((filePath) => ({ filePath, id: sessionIdFromTranscriptName(basenameOf(filePath)) }))
      .filter((entry): entry is { filePath: string; id: string } => entry.id !== undefined);

    const ordered = await mapWithLimit(named, MTIME_CONCURRENCY_LIMIT, async ({ filePath, id }) => {
      const stat = await this.statFile(filePath);
      return { filePath, id, ...stat };
    });
    ordered.sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));

    const entries: ClaudeSessionIndexEntry[] = [];
    let unresolved = 0;
    let filteredOut = 0;
    for (const { filePath, id, mtimeMs, size, ino } of ordered) {
      const cached = this.index.get(filePath);
      const entry =
        cached !== undefined && cached.mtimeMs === mtimeMs
          ? cached
          : await this.readIndexEntry(filePath, id, { mtimeMs, size, ino });
      if (entry === BACKGROUND_ONLY) {
        filteredOut += 1;
        continue;
      }
      if (entry === undefined) {
        unresolved += 1;
        continue;
      }
      if (
        scope?.scope === 'workspace' &&
        !isWithinAny(entry.session.cwd ?? '', scope.workspaceFolders)
      ) {
        continue;
      }
      entries.push(entry);
      if (scope?.limit !== undefined && entries.length >= Math.max(0, scope.limit)) {
        break;
      }
    }

    return { entries, unresolved, filteredOut };
  }

  /**
   * 素性が揃った時点で読むのをやめる先頭読み（Issue #885）。
   *
   * `readHeadUntil` を持たないポート（テストのフェイク等）では、これまでどおり
   * 先頭 `HEAD_LINES` 行を読んでから解釈する。どの経路でも結果は同じ（JSONLの行に
   * 生の `\r` が無い前提。`readHeadDigestUntil` のJSDoc参照）。
   *
   * `readHeadDigestUntil` を持つポートでは、読んだ範囲のバイト数とハッシュも返す
   * （Issue #1466）。`head` が `undefined` のエントリは次の追記で先頭を読み直す。
   */
  private async readHeadMeta(
    filePath: string,
  ): Promise<{ meta: TranscriptMeta | undefined; head: HeadDigest | undefined }> {
    const readHeadDigestUntil = this.fs.readHeadDigestUntil?.bind(this.fs);
    if (readHeadDigestUntil !== undefined) {
      const reader = createTranscriptHeadReader();
      const head = await readHeadDigestUntil(filePath, HEAD_LINES, HEAD_MAX_BYTES, (line) =>
        reader.push(line),
      );
      return { meta: reader.result(), head };
    }
    const readHeadUntil = this.fs.readHeadUntil?.bind(this.fs);
    if (readHeadUntil === undefined) {
      return {
        meta: parseTranscriptHead(await this.fs.readHead(filePath, HEAD_LINES)),
        head: undefined,
      };
    }
    const reader = createTranscriptHeadReader();
    await readHeadUntil(filePath, HEAD_LINES, HEAD_MAX_BYTES, (line) => reader.push(line));
    return { meta: reader.result(), head: undefined };
  }

  /**
   * 索引の1件を読む。
   *
   * 素性が読めなければ `undefined`、裏の指示だけのセッションなら `BACKGROUND_ONLY`
   * を返す（Issue #1145）。呼び出し側はこの2つを区別して数える。
   */
  private async readIndexEntry(
    filePath: string,
    id: string,
    stat: { mtimeMs: number | undefined; size: number | undefined; ino: number | undefined },
  ): Promise<ClaudeSessionIndexEntry | undefined | typeof BACKGROUND_ONLY> {
    const { meta, head } = await this.readHeadMeta(filePath);
    if (meta === undefined) {
      return undefined;
    }
    if (isBackgroundOnly(meta)) {
      return BACKGROUND_ONLY;
    }
    return {
      filePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ino: stat.ino,
      head,
      session: {
        id,
        provider: 'claude' as const,
        threadName: displayName(meta),
        updatedAt: new Date((stat.mtimeMs ?? Date.parse(meta.startedAt ?? '')) || 0).toISOString(),
        cwd: meta.cwd,
        archived: false,
      },
    };
  }
}
