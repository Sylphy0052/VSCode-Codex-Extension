/** 全部のウィンドウの会話の、今の状態。記録と、動かしているウィンドウの印を照らして出す。 */
import { isCutOff, type ConversationMeta, type ConversationStore } from './store';
import type { WindowInfo } from './windows';

export interface SeenConversation extends ConversationMeta {
  /** 動かしている、生きているウィンドウ。居なければ無い。 */
  owner?: string;
  /** 動かしていたウィンドウが、片付けをせずに落ちた。 */
  isAbandoned: boolean;
}
export interface Overview {
  /** 新しく動いた順。状態と返事待ちは、動かすウィンドウが無くなった分を直してある。 */
  conversations: SeenConversation[];
  /** 記録が壊れていて読めない会話の番号。 */
  unreadable: string[];
  windows: WindowInfo[];
}

export function readOverview(store: ConversationStore): Overview {
  const { conversations, unreadable } = store.list();
  return {
    conversations: conversations.map((meta) => see(store, meta)),
    unreadable,
    windows: store.windows.list(),
  };
}

function see(store: ConversationStore, meta: ConversationMeta): SeenConversation {
  const owner = store.ownerOf(meta.id);
  // 答えた要求は、動かしているウィンドウがCLIへ渡すまでの間も出さない
  const waiting = meta.waiting.filter(
    ({ itemId, kind }) =>
      store.decisions.mark(meta.id, itemId) === 'none' &&
      // CLIが止まると、許可と質問にはもう答えられない。計画だけは、開き直せば答えられる
      (owner !== undefined || kind === 'plan'),
  );
  const status = statusOf(meta, waiting.length > 0, owner !== undefined);
  if (owner !== undefined) return { ...meta, waiting, status, owner, isAbandoned: false };
  return { ...meta, waiting, status, isAbandoned: store.abandonedAt(meta.id) !== undefined };
}

function statusOf(
  meta: ConversationMeta,
  isWaiting: boolean,
  hasOwner: boolean,
): ConversationMeta['status'] {
  if (isWaiting) return 'waiting';
  if (!hasOwner) return isCutOff(meta) || meta.waiting.length > 0 ? 'failed' : 'idle';
  return meta.status === 'waiting' ? 'running' : meta.status;
}

/** 前に読んだ時から変わったかを見る。 */
export class OverviewWatch {
  private last: string | undefined;

  constructor(
    private readonly store: ConversationStore,
    private readonly onChange: (overview: Overview) => void,
    private readonly onError: (reason: string) => void,
  ) {}

  /** 読めなければ理由を知らせ、次に読めたときは、前と同じ中身でも知らせる。 */
  refresh(): void {
    let overview: Overview;
    try {
      overview = readOverview(this.store);
    } catch (error) {
      this.last = undefined;
      this.onError(error instanceof Error ? error.message : String(error));
      return;
    }
    const text = JSON.stringify(overview);
    if (text === this.last) return;
    this.last = text;
    this.onChange(overview);
  }
}
