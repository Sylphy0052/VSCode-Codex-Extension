import { randomUUID } from 'node:crypto';
import type { AgentProvider } from '../core/agent';
import { Conversation, type ConversationOptions } from '../core/conversation';
import type { ConversationStore } from '../core/store';
import type { CliId, Item, Status } from '../shared/model';

const POLL_MS = 1_000;

export interface HubListener {
  onChange(changed: Item[]): void;
  onPlan?(version: number): void;
  /** 利用者が会話を閉じた。 */
  onClose(): void;
}

/** このウィンドウで開いている会話。同じ会話を2つ作らない。画面を閉じても、動かした会話は続ける。 */
export class ConversationHub {
  /** 拡張機能を起動するたびに変わる、このウィンドウの印。 */
  private readonly owner = randomUUID();
  private readonly live = new Map<string, Conversation>();
  private readonly listeners = new Map<string, Set<HubListener>>();
  private readonly timer: NodeJS.Timeout;

  constructor(
    readonly store: ConversationStore,
    private readonly providers: ReadonlyMap<CliId, AgentProvider>,
  ) {
    this.timer = setInterval(() => this.poll(), POLL_MS);
    this.timer.unref();
  }

  /** CLIを使えない理由と、計画モードを使えない理由。 */
  limits(cli: CliId): { blocked?: string; planBlocked?: string } {
    const provider = this.providers.get(cli);
    if (provider === undefined) return { blocked: 'まだつながっていない' };
    const [blocked, planBlocked] = [provider.blocked?.(), provider.planBlocked?.()];
    return {
      ...(blocked === undefined ? {} : { blocked }),
      ...(planBlocked === undefined ? {} : { planBlocked }),
    };
  }

  create(cli: CliId, cwd: string): Conversation {
    // 番号は作った後に決まる。作っている間の変化は、開いた側が全部を読み直すので知らせなくてよい
    const created: { id?: string } = {};
    const conversation = Conversation.create(
      { cli, cwd },
      this.options(cli, () => created.id),
    );
    created.id = conversation.info.id;
    this.live.set(created.id, conversation);
    return conversation;
  }

  /** 開いていればそれを、無ければ記録から開いて返す。記録が無ければundefined。 */
  open(id: string): Conversation | undefined {
    const current = this.live.get(id);
    if (current !== undefined) return current;
    const cli = this.store.readMeta(id)?.cli;
    if (cli === undefined) return undefined;
    const conversation = Conversation.load(
      id,
      this.options(cli, () => id),
    );
    if (conversation !== undefined) this.live.set(id, conversation);
    return conversation;
  }

  listen(id: string, listener: HubListener): () => void {
    const all = this.listeners.get(id) ?? new Set();
    this.listeners.set(id, all.add(listener));
    return () => {
      all.delete(listener);
      if (all.size > 0) return;
      this.listeners.delete(id);
      this.releaseUnused(id);
    };
  }

  /** このウィンドウで開いている会話の状態。開いていなければundefined。 */
  statusOf(id: string): Status | undefined {
    return this.live.get(id)?.status;
  }

  /** 利用者が会話を閉じる。CLIを止め、見ている画面も閉じさせる。できなければ理由を返す。 */
  close(id: string): string | undefined {
    const refusal = this.live.get(id)?.close();
    if (refusal !== undefined) return refusal;
    // 画面より先に外す。画面が閉じるときの後始末で、もう一度手放さないため
    this.live.delete(id);
    for (const listener of [...(this.listeners.get(id) ?? [])]) listener.onClose();
    return undefined;
  }

  dispose(): void {
    clearInterval(this.timer);
    for (const conversation of this.live.values()) conversation.dispose();
    this.live.clear();
  }

  /** 見ている画面が無く、ここで動かしてもいない会話を手放す。 */
  private releaseUnused(id: string): void {
    const conversation = this.live.get(id);
    if (conversation === undefined || conversation.isKept || this.listeners.has(id)) return;
    conversation.dispose();
    this.live.delete(id);
  }

  private poll(): void {
    const errors: unknown[] = [];
    for (const [id, conversation] of this.live) {
      try {
        conversation.poll();
        this.releaseUnused(id);
      } catch (error) {
        // 1つの失敗で、ほかの会話の持ち主の印まで古くしない
        errors.push(error);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, '会話の照合に失敗した');
  }

  private options(cli: CliId, id: () => string | undefined): ConversationOptions {
    const each = (run: (listener: HubListener) => void): void => {
      for (const listener of [...(this.listeners.get(id() ?? '') ?? [])]) run(listener);
    };
    return {
      store: this.store,
      provider: this.providers.get(cli),
      owner: this.owner,
      onChange: (changed) => each((listener) => listener.onChange(changed)),
      onPlan: (version) => each((listener) => listener.onPlan?.(version)),
    };
  }
}
