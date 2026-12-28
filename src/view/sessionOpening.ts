import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import type { SessionProvider } from '../orchestrator/sessionBridge';
import type {
  McHistoryItem,
  McHistorySearchResult,
  McOpenMode,
  McOpenResult,
} from '../webview/missionControl/protocol';
import { REVOKED_REASON, searchHistoryBodies, type HistoryBody } from './historyBodySearch';
import { unrecordedTurns } from './historyTail';

export interface SessionEndpoint {
  provider: SessionProvider;
  threadId: string;
  cwd: string;
  title: string;
  /** ホスト内だけで使う起動ごとのオブジェクト。PIDやタブ名は再利用される。 */
  process: object | undefined;
  session: object;
  ended?: boolean;
  request: string | undefined;
  history(): string;
  /**
   * `history`に無い発言があるとき、入っている範囲の説明（Issue #2787）。Claude CodeとCodexでは
   * 会話記録を読んで補い、記録が無いときだけ画面に出す（Issue #2814）。
   */
  historyScope?(): string | undefined;
  reveal(): void;
}

type Saved = Pick<SessionEndpoint, 'title' | 'provider' | 'threadId' | 'cwd'> & {
  text: string;
  scope: string | undefined;
  updatedAt: number;
};

function key(provider: SessionProvider, id: string, cwd: string): string {
  return JSON.stringify([provider, id, cwd]);
}

const RECENT_MARK = '…（直近の発話を表示）\n';
const RECENT_SCOPE = '直近の発言だけを検索しました';
const LATER_MARK = '…（この画面で開いた後の発話を表示）\n';
const UNRECORDED_MARK = '…（以下は、会話記録にまだ無い発話）\n';

/** 共通画面で途中から開いた会話の`historyScope`。開く前の発言は控えに無い。 */
export const JOINED_SCOPE = '共通画面で開いた後の発言だけを検索しました';

/** 会話記録を読む。`whole`が真なら一覧に無い会話も探し、無いと読めないを分けて返す。 */
export type HistoryReader = (item: McHistoryItem, whole?: boolean) => Promise<HistoryBody>;

function recentHistory(text: string): string {
  return text.length > 64000 ? RECENT_MARK + text.slice(-64000) : text;
}

/** 切り出した文字列は元の全文を参照し続けるため、控えには写しを持つ。単独サロゲートも保つ。 */
function detachHistory(text: string): string {
  return Buffer.from(text, 'utf16le').toString('utf16le');
}

/** 通常タブに発話が残らない共通画面の接続用。履歴から指示は送らない。 */
export class ConversationTranscript {
  private text = '';

  start(prompt: string): void {
    this.append((this.text ? '\n\n' : '') + '利用者\n' + prompt + '\n応答\n');
  }

  append(delta: string): void {
    this.text = recentHistory(this.text + delta);
  }

  readonly read = (): string => this.text;
}

interface Row {
  item: McHistoryItem;
  saved: Saved | undefined;
  resumable: boolean;
  process?: WeakRef<object> | undefined;
  session?: WeakRef<object> | undefined;
  request?: string | undefined;
}

/** この拡張ホストのローカル接続だけを扱う。画面にはプロセスやファイルパスを選ばせない。 */
export class SessionOpenings {
  private readonly closed: Map<string, Saved>;
  /** この画面へ渡した行。画面ごとに持ち、ほかの画面の一覧の読み込みで消さない。 */
  private readonly rows = new Map<number, Row>();
  /** 全画面の行。会話の終了をどの画面の行にも反映する。 */
  private readonly views: Set<Map<number, Row>>;
  private readonly counter: { value: number };
  private readonly resuming: Set<string>;
  /** 本文検索の番号。新しい検索で上げ、古い検索を打ち切る（画面ごと）。 */
  private searchToken = 0;
  /** 今の検索で一致を返した行と、その本文を読んだ会話記録。続きのページでも引き継ぐ。 */
  private searchHits: { generation: number; files: Map<number, string> } | undefined;

  constructor(
    private readonly windowId: string,
    private readonly current: () => SessionEndpoint[],
    private readonly read: HistoryReader,
    private readonly resume: (item: McHistoryItem) => Promise<string | undefined>,
    parent?: SessionOpenings,
  ) {
    this.closed = parent?.closed ?? new Map();
    this.views = parent?.views ?? new Set();
    this.counter = parent?.counter ?? { value: 0 };
    this.resuming = parent?.resuming ?? new Set();
    this.views.add(this.rows);
  }

  /**
   * 別の画面（ブラウザーのタブ。Issue #2517）用。終了した会話の控え・再開中の印・行の番号は
   * 共有し、渡した行と照合する接続（その画面のManagerの会話）だけを分ける。履歴の読み方と
   * 再開の仕方は、その画面の履歴の一覧を見るものを渡せる（Issue #2518）。
   */
  forView(
    current: () => SessionEndpoint[],
    read: HistoryReader = this.read,
    resume: (item: McHistoryItem) => Promise<string | undefined> = this.resume,
  ): SessionOpenings {
    return new SessionOpenings(this.windowId, current, read, resume, this);
  }

  /** forViewで作った画面を閉じたときに呼ぶ。 */
  dispose(): void {
    this.views.delete(this.rows);
    this.reset();
  }

  ended = (endpoint: SessionEndpoint): void => {
    const { provider, threadId, cwd, title } = endpoint;
    const id = key(provider, threadId, cwd);
    this.closed.delete(id);
    const saved = {
      provider,
      threadId,
      cwd,
      title,
      text: detachHistory(recentHistory(endpoint.history())),
      scope: endpoint.historyScope?.(),
      updatedAt: Date.now(),
    };
    this.closed.set(id, saved);
    // 行を渡した後に同じ会話を開き直して閉じても、元の行には元のタブの発話を残す。
    for (const row of [...this.views].flatMap((rows) => [...rows.values()])) {
      if (
        row.session?.deref() === endpoint.session &&
        key(row.item.provider, row.item.threadId, row.item.cwdFull) === id &&
        (!endpoint.process || row.process?.deref() === endpoint.process)
      ) {
        row.saved = saved;
      }
    }
    // 終了済みタブを保持せず、直近の表示用テキストだけを残す。
    if (this.closed.size > 50) this.closed.delete(this.closed.keys().next().value!);
  };

  reset(): void {
    this.rows.clear();
    // 一覧を取り直す・画面を閉じると、行の番号が変わるので進行中の本文検索をやめる
    this.searchToken++;
    this.searchHits = undefined;
  }

  list(items: McHistoryItem[]): McHistoryItem[] {
    this.reset();
    const live = new Map(this.current().map((e) => [key(e.provider, e.threadId, e.cwd), e]));
    const all = new Map(
      items.map((item) => [key(item.provider, item.threadId, item.cwdFull), item]),
    );
    const memoryOnly = new Set<string>();
    for (const [id, e] of [...this.closed, ...live]) {
      if (all.has(id)) continue;
      memoryOnly.add(id);
      all.set(id, {
        provider: e.provider,
        threadId: e.threadId,
        cwdFull: e.cwd,
        title: e.title,
        repoKey: e.cwd,
        repoLabel: e.cwd,
        archived: false,
        updatedAt: 'updatedAt' in e ? e.updatedAt : Date.now(),
      });
    }
    return Array.from(all, ([id, item]) => {
      const endpoint = live.get(id);
      const saved = endpoint ? undefined : this.closed.get(id);
      // CodexとClaude Codeの再開先は履歴一覧から解決する。ACPはIDで直接ロードできる。
      const resumable =
        !endpoint &&
        !item.transcriptMissing &&
        (!memoryOnly.has(id) || item.provider === 'antigravity');
      const generation = ++this.counter.value;
      this.rows.set(generation, {
        item,
        saved,
        resumable,
        process: endpoint?.process && new WeakRef(endpoint.process),
        session: endpoint && new WeakRef(endpoint.session),
        request: endpoint?.request,
      });
      const status = endpoint?.process
        ? 'running'
        : endpoint?.ended || (!endpoint && this.closed.has(id))
          ? 'ended'
          : 'unknown';
      return {
        ...item,
        // ファイルが消えてもタブに残った履歴は読める。再開の可否は元の記録で判断する。
        ...(item.transcriptMissing && (saved?.text || endpoint)
          ? { transcriptMissing: false }
          : {}),
        opening: {
          windowId: this.windowId,
          generation,
          status,
          resumable,
        },
      };
    });
  }

  async openSession(
    windowId: string,
    sessionId: string,
    generation: number,
    mode: McOpenMode,
  ): Promise<McOpenResult> {
    const row = this.rows.get(generation);
    if (!row || windowId !== this.windowId || row.item.threadId !== sessionId)
      return { kind: 'unknown' };
    const { item } = row;
    const id = key(item.provider, sessionId, item.cwdFull);
    const candidates = this.current().filter(
      (e) => e.provider === item.provider && e.threadId === sessionId,
    );
    const current = candidates.find((e) => e.cwd === item.cwdFull);
    // 照合から表示までは同期。終了・接続の差し替え・ターン交代時に別タブを探し直さない。
    if (
      mode === 'terminal' &&
      current?.process &&
      current.process === row.process?.deref() &&
      current.session === row.session?.deref() &&
      current.request === row.request
    ) {
      current.reveal();
      return { kind: 'terminal' };
    }
    if (mode === 'resume') {
      if (
        !row.resumable ||
        row.saved !== this.closed.get(id) ||
        candidates.length ||
        this.resuming.has(id)
      )
        return { kind: 'unknown' };
      // 再開の要求は一度だけ消費する。結果不明でも自動で再試行しない。
      this.rows.delete(generation);
      this.resuming.add(id);
      try {
        const error = await this.resume(item);
        return error ? { kind: 'unknown', error } : { kind: 'resumable' };
      } finally {
        this.resuming.delete(id);
      }
    }
    const { saved } = row;
    const text = (await this.heldText(row, current)) || readText(await this.read(item));
    if (this.rows.get(generation) !== row) return { kind: 'unknown' };
    return {
      kind: 'history',
      text: recentHistory(text),
      status: current?.ended || (!current && saved) ? 'ended' : 'unknown',
    };
  }

  /**
   * 直前に渡した一覧の本文を検索する（Issue #2397）。本文の取り方は`openSession`の履歴表示と
   * 同じ（生きているタブ→終了したタブの控え→会話記録）。新しい検索が始まった、または一覧を
   * 取り直した（行が消えた）ら打ち切る。1ページを読むたびに、それまでに一致した会話記録の権限を
   * 確かめ直し、読めなくなった行の抜粋を消させる（Issue #2791）。
   */
  async searchBodies(
    query: string,
    cursor: number | undefined,
    generation: number,
  ): Promise<McHistorySearchResult> {
    const token = ++this.searchToken;
    const rows = this.rows;
    const snapshot = [...rows.entries()];
    const read = new Map<number, string>();
    if (cursor === undefined || this.searchHits?.generation !== generation) {
      this.searchHits = { generation, files: new Map() };
    }
    const { files } = this.searchHits;
    const result = await searchHistoryBodies({
      rows: snapshot.map(([opening, row]) => ({ opening, provider: row.item.provider })),
      query,
      cursor,
      generation,
      isCurrent: () => token === this.searchToken,
      body: async (opening) => {
        const row = rows.get(opening);
        if (!row) return undefined;
        const body = await this.bodyOf(row);
        if (body.file !== undefined) read.set(opening, body.file);
        // 読んでいる間に一覧を取り直した・画面を閉じたら、その行の本文を返さない
        return rows.get(opening) === row ? body : undefined;
      },
    });
    if (result.stale) return result;
    for (const { opening } of result.hits) {
      const file = read.get(opening);
      if (file !== undefined) files.set(opening, file);
    }
    const revoked = new Set(await unreadable(files));
    if (token !== this.searchToken)
      return { ...result, stale: true, hits: [], skipped: [], partial: true };
    if (revoked.size === 0) return result;
    const current = new Set(result.hits.map(({ opening }) => opening));
    for (const opening of revoked) files.delete(opening);
    return {
      ...result,
      hits: result.hits.filter(({ opening }) => !revoked.has(opening)),
      skipped: [
        ...result.skipped,
        ...[...revoked].map((opening) => ({ opening, reason: REVOKED_REASON })),
      ],
      revoked: [...revoked].filter((opening) => !current.has(opening)),
      partial: true,
    };
  }

  private async bodyOf(row: Row): Promise<HistoryBody> {
    const { item } = row;
    const current = this.current().find(
      (e) => e.provider === item.provider && e.threadId === item.threadId && e.cwd === item.cwdFull,
    );
    const tab = this.tabHistory(row, current);
    const text = tab || row.saved?.text;
    if (text) {
      const isCut = text.startsWith(RECENT_MARK);
      const scope = tab ? current?.historyScope?.() : row.saved?.scope;
      const held: HistoryBody = {
        // 控えの先頭の案内は発話ではないので検索しない
        text: isCut ? text.slice(RECENT_MARK.length) : text,
        recorded: true,
        complete: true,
      };
      // Antigravityは会話記録を読めず、控えに無い発言は検索できない（Issue #2787）
      if (item.provider === 'antigravity') {
        if (!isCut && scope === undefined) return held;
        return { ...held, scope: isCut ? RECENT_SCOPE : scope };
      }
      if (!isCut && scope === undefined) return held;
      // 発言が欠けた控えの代わりに記録を読む。記録が無ければ控えを検索して範囲を示し、
      // 読めないときは控えの抜粋も出さない（Issue #2801、#2814）
      const whole = await this.read(item, true);
      if (whole.unreadable) return whole;
      if (whole.recorded) return { ...whole, recent: held.text };
      return { ...held, scope: isCut ? RECENT_SCOPE : scope };
    }
    if (item.provider === 'antigravity' || item.transcriptMissing)
      return { text: '', recorded: false, complete: true };
    return this.read(item);
  }

  /**
   * 履歴の表示に使う控え。途中から開いたClaude CodeとCodexの会話は、開く前の発言を会話記録で補う
   * （Issue #2814）。記録がまだ追い付いていない発言は、控えを後ろに付けて残す。
   */
  private async heldText(
    row: Row,
    current: SessionEndpoint | undefined,
  ): Promise<string | undefined> {
    const tab = this.tabHistory(row, current);
    const text = tab || row.saved?.text;
    const scope = tab ? current?.historyScope?.() : row.saved?.scope;
    if (!text || scope === undefined || row.item.provider === 'antigravity') return text;
    const whole = await this.read(row.item, true);
    if (whole.unreadable) return '会話記録を読めませんでした。\n' + LATER_MARK + text;
    if (!whole.recorded) return LATER_MARK + text;
    const held = text.startsWith(RECENT_MARK) ? text.slice(RECENT_MARK.length) : text;
    const rest = unrecordedTurns(whole.text, held);
    return readText(whole) + (rest && '\n\n' + UNRECORDED_MARK + rest);
  }

  /** 行を渡したときのタブがまだ開いていれば、その発話。 */
  private tabHistory(row: Row, current: SessionEndpoint | undefined): string | undefined {
    return current &&
      current.session === row.session?.deref() &&
      (!current.process || current.process === row.process?.deref())
      ? current.history()
      : undefined;
  }
}

/** 読めなくなった会話記録の行。確かめられないときも、読めないものとして抜粋を残さない。 */
async function unreadable(files: ReadonlyMap<number, string>): Promise<number[]> {
  const checked = await Promise.all(
    Array.from(files, async ([opening, file]) => {
      try {
        await access(file, constants.R_OK);
        return undefined;
      } catch {
        return opening;
      }
    }),
  );
  return checked.filter((opening) => opening !== undefined);
}

/** 会話記録から読んだ本文を、履歴の表示用の文にする。 */
function readText(body: HistoryBody): string {
  return body.text + (body.complete ? '' : '\n記録を最後まで読めませんでした。');
}

/** Antigravityの会話を開く。開けなければ、画面に出す理由を返す。 */
export function resumeAntigravity(
  chats: { open(cwd: string, source: { kind: 'load'; sessionId: string }): void },
  item: Pick<McHistoryItem, 'cwdFull' | 'threadId'>,
): string | undefined {
  try {
    chats.open(item.cwdFull, { kind: 'load', sessionId: item.threadId });
    return undefined;
  } catch (e: unknown) {
    // 目録には別のフォルダーの会話も載るので、どこを開けばよいかを示す（Issue #2688）
    return `${e instanceof Error ? e.message : String(e)}（この会話の作業フォルダー: ${item.cwdFull}）`;
  }
}
