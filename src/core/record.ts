/** 会話の見出しと、今の状態。変えるたびに記録へ書き、一覧へ知らせる。 */
import { randomUUID } from 'node:crypto';
import type { Choice, ContextUse, EndKind, Item, Mode, Status } from '../shared/model';
import { isPlanWaiting, nextMode, type ConversationMeta, type ConversationStore } from './store';
import { runningTool, waitingRequests } from './waiting';

/** 作業が続いている間に、最後に動いた時刻を書き直す間隔。 */
const SAVE_ACTIVE_MS = 30_000;
/** まだ発言の無い会話の題。 */
export const NEW_TITLE = '新しい会話';

export interface RecordHost {
  readonly store: ConversationStore;
  items(): Item[];
  /** CLIが作業の途中か。 */
  isActive(): boolean;
  /** 見出しが変わった。 */
  onChange(): void;
}

/** 新しい会話の見出し。 */
export function newMeta(start: Pick<ConversationMeta, 'cli' | 'cwd' | 'choice'>): ConversationMeta {
  const createdAt = new Date().toISOString();
  return {
    id: randomUUID(),
    cli: start.cli,
    cwd: start.cwd,
    title: NEW_TITLE,
    mode: 'default',
    ...(start.choice === undefined ? {} : { choice: start.choice }),
    createdAt,
    running: false,
    status: 'idle',
    lastActiveAt: createdAt,
    waiting: [],
    closed: false,
  };
}

export class ConversationRecord {
  private state: Status = 'idle';
  private savedAt = 0;

  constructor(
    private meta: ConversationMeta,
    private readonly host: RecordHost,
  ) {}

  get info(): Readonly<ConversationMeta> {
    return this.meta;
  }
  get status(): Status {
    return this.state;
  }
  get runningTool(): string | undefined {
    return this.host.isActive() ? runningTool(this.host.items()) : undefined;
  }

  update(change: Partial<ConversationMeta>): void {
    this.meta = { ...this.meta, ...change };
    this.savedAt = Date.now();
    this.host.store.writeMeta(this.meta);
    this.host.onChange();
  }

  /** 利用者かCLIが動いた。記録へは、ほかの変化と一緒か、間をあけて書く。 */
  touch(): void {
    this.meta = { ...this.meta, lastActiveAt: new Date().toISOString(), closed: false };
    if (Date.now() - this.savedAt >= SAVE_ACTIVE_MS) this.update({});
  }

  setStatus(status: Status): void {
    this.state = status;
    const how = this.host.isActive() ? undefined : this.meta.ended?.how;
    const mark = { at: new Date().toISOString(), state: status, how };
    this.host.store.flow.turn(this.meta.id, this.meta.status, mark);
    this.update({
      running: this.host.isActive(),
      status,
      waiting: waitingRequests(this.host.items(), this.meta.waiting),
      runningTool: this.runningTool,
    });
  }

  /** 記録には、この後の状態と一緒に書く。先に書くと、終わったのに作業中の記録が残る。 */
  markEnd(how: EndKind, at = new Date().toISOString()): void {
    this.meta = { ...this.meta, ended: { at, how } };
  }

  /** 計画に入るときは、承認の後に戻る権限を覚えておく。 */
  choose(mode: Mode, choice: Choice | undefined): void {
    const workMode = mode === 'plan' ? nextMode(this.meta) : mode;
    this.update({ mode, workMode, ...(choice === undefined ? {} : { choice }) });
  }

  setContext({ used, compactAt, max }: ContextUse): void {
    const limits = {
      ...(compactAt === undefined ? {} : { compactAt }),
      ...(max === undefined ? {} : { max }),
    };
    this.update({ context: { used, ...limits } });
  }

  /** 動かしているウィンドウが残した見出しに合わせる。 */
  reread(): void {
    this.meta = this.host.store.readMeta(this.meta.id) ?? this.meta;
    this.state = this.meta.status;
  }
  /** 会話を引き取った。前の持ち主の状態は、もう当てはまらない。 */
  resetStatus(): void {
    this.state = 'idle';
  }

  /** 動かすウィンドウが無くなった時刻で、続いている時間の線を閉じる。線の記録が壊れていても、会話は使えるようにする。 */
  cutFlow(at: string): void {
    if (isPlanWaiting(this.meta)) return;
    try {
      this.host.store.flow.cut(this.meta.id, at);
    } catch {
      // 壊れていることは、「全体」が読めない会話の数として出す
    }
  }
}
