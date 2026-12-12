import type { SessionProvider } from '../orchestrator/sessionBridge';
import type { McHistoryItem, McOpenMode, McOpenResult } from '../webview/missionControl/protocol';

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
  reveal(): void;
}

type Saved = Pick<SessionEndpoint, 'title' | 'provider' | 'threadId' | 'cwd'> & {
  text: string;
  updatedAt: number;
};

function key(provider: SessionProvider, id: string, cwd: string): string {
  return JSON.stringify([provider, id, cwd]);
}

function recentHistory(text: string): string {
  return text.length > 64000 ? '…（直近の発話を表示）\n' + text.slice(-64000) : text;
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

/** この拡張ホストのローカル接続だけを扱う。画面にはプロセスやファイルパスを選ばせない。 */
export class SessionOpenings {
  private readonly closed = new Map<string, Saved>();
  private readonly rows = new Map<
    number,
    {
      item: McHistoryItem;
      saved: Saved | undefined;
      resumable: boolean;
      process?: WeakRef<object> | undefined;
      session?: WeakRef<object> | undefined;
      request?: string | undefined;
    }
  >();
  private generation = 0;
  private readonly resuming = new Set<string>();

  constructor(
    private readonly windowId: string,
    private readonly current: () => SessionEndpoint[],
    private readonly read: (item: McHistoryItem) => Promise<string>,
    private readonly resume: (item: McHistoryItem) => Promise<string | undefined>,
  ) {}

  ended = (endpoint: SessionEndpoint): void => {
    const { provider, threadId, cwd, title } = endpoint;
    const id = key(provider, threadId, cwd);
    this.closed.delete(id);
    const saved = {
      provider,
      threadId,
      cwd,
      title,
      text: recentHistory(endpoint.history()),
      updatedAt: Date.now(),
    };
    this.closed.set(id, saved);
    // 行を渡した後に同じ会話を開き直して閉じても、元の行には元のタブの発話を残す。
    for (const row of this.rows.values()) {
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
      const generation = ++this.generation;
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
    const tabHistory =
      current &&
      current.session === row.session?.deref() &&
      (!current.process || current.process === row.process?.deref())
        ? current.history()
        : undefined;
    const text = tabHistory || saved?.text || (await this.read(item));
    if (this.rows.get(generation) !== row) return { kind: 'unknown' };
    return {
      kind: 'history',
      text: recentHistory(text),
      status: current?.ended || (!current && saved) ? 'ended' : 'unknown',
    };
  }
}
