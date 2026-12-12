import { randomUUID } from 'node:crypto';
import type {
  ConversationAdapter,
  ConversationState,
  ConversationTarget,
} from '../provider/conversation';
import { ClaudeConversationAdapter } from './conversationAdapter';
import type { ClaudeStreamSession } from './streamSession';

interface Registration {
  dispose(): void;
}

/** CORE（#2384）の登録口。画面から受け取ったIDでプロセスや作業場所を引かない。 */
export interface ClaudeConversationHost {
  register(
    state: ConversationState,
    adapter: ConversationAdapter,
    reload: (target: ConversationTarget) => number,
  ): Registration;
}

export class ClaudeConversationRegistry {
  private readonly active = new Map<ClaudeStreamSession, Registration>();
  private readonly starts = new Map<string, Registration>();
  private readonly roots = new Map<string, string>();
  private generation = 0;
  private opening = 0;
  private readonly deferred = new Map<ClaudeStreamSession, string>();
  private disposed = false;

  constructor(
    private readonly host: ClaudeConversationHost,
    private readonly scope: Pick<ConversationTarget, 'windowId' | 'environmentId' | 'accountRef'>,
    private readonly start: (cwd: string) => Promise<ClaudeStreamSession | undefined>,
  ) {}

  /** 通常タブで既に起動した会話にも同じプロセスを使う。 */
  track(cwd: string, session: ClaudeStreamSession): void {
    if (
      this.disposed ||
      this.active.has(session) ||
      !session.threadId ||
      (!session.hasProcess && !session.suspended)
    )
      return;
    // openNewが戻る前に同じタブの状態変更が届く。並行して開いた別タブも後で照合する。
    if (this.opening) this.deferred.set(session, cwd);
    else this.register(cwd, session);
  }

  updateRoots(paths: readonly string[]): void {
    for (const [cwd, entry] of this.starts) {
      if (!paths.includes(cwd)) {
        this.starts.delete(cwd);
        entry.dispose();
      }
    }
    for (const cwd of paths) {
      if (!this.starts.has(cwd)) this.register(cwd);
    }
  }

  private register(cwd: string, existing?: ClaudeStreamSession): void {
    const rootId = this.roots.get(cwd) ?? randomUUID();
    this.roots.set(cwd, rootId);
    const target: ConversationTarget = {
      ...this.scope,
      rootId,
      provider: 'claude',
      sessionId: existing?.threadId ?? 'new:' + randomUUID(),
      generation: ++this.generation,
    };
    let session = existing;
    const open = async () => {
      this.opening++;
      try {
        session = await this.start(cwd);
        if (!session || this.disposed || this.starts.get(cwd) !== entry) return undefined;
        this.active.set(session, entry);
        this.starts.delete(cwd);
        this.register(cwd);
        return session;
      } finally {
        this.opening--;
        if (!this.opening) {
          for (const [stream, folder] of this.deferred) this.track(folder, stream);
          this.deferred.clear();
        }
      }
    };
    const adapter = new ClaudeConversationAdapter(target, existing ?? open, () => entry.dispose());
    const registration = this.host.register(adapter.state, adapter, () => adapter.state.revision);
    const entry = {
      dispose: () => {
        registration.dispose();
        adapter.dispose();
        if (session) this.active.delete(session);
      },
    };
    if (existing) this.active.set(existing, entry);
    else this.starts.set(cwd, entry);
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.starts.values()) entry.dispose();
    for (const entry of this.active.values()) entry.dispose();
    this.starts.clear();
  }
}
