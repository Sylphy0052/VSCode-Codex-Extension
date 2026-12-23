/**
 * Antigravityの会話のやり取りを、Mission Controlの会話詳細が読む項目の列にする（Issue #2712）。
 *
 * ACPの会話は`ChatState`を持たないため、発言とツールの呼出しをここで並べ、ツールの開始・終了と
 * 承認・回答の待ちを、ほかの2つのCLIと同じ記録（`ToolTimeline`）へ渡す。`vscode`に依存しない。
 */

import type { ChatItem, FileDiff } from '../appserver/chatState';
import { toToolTiming, type ToolTiming } from '../chat/toolIntervals';
import { isRunningStatus, ToolTimeline } from '../chat/toolTimeline';
import { isToolTurnKind } from '../provider/childHistory';
import { record, rows, str, type Fields } from './acp';
import { toolStatusOf } from './restoreTrack';

/** 1項目に控える本文の文字数の上限。画面へ送る長さより長く、会話の全体を溜め込まない。 */
const MAX_TEXT_CHARS = 20_000;

/** ACPのツールの種類（`ToolKind`）と、画面の見出しを決める項目の種類。 */
const ITEM_KINDS: ReadonlyMap<string, string> = new Map([
  ['execute', 'commandExecution'],
  ['read', 'fileRead'],
  ['search', 'webSearch'],
]);
const OTHER_TOOL_KIND = 'mcpToolCall';

const UNRECORDED: ToolTiming = { state: 'unrecorded' };

/** 画面へ渡す、会話のやり取りの元になる値。 */
export interface AntigravityTurnSource {
  items: readonly ChatItem[];
  timingOf: (item: ChatItem) => ToolTiming | undefined;
}

type Speaker = 'userMessage' | 'agentMessage';

interface Wait {
  readonly requestId: string;
  readonly itemId?: string;
}

export class AntigravityTurnLog {
  private items: readonly ChatItem[] = [];
  private changes = 0;
  /** 時間を計る呼出し。履歴の再生で読んだ分は、実際の時刻が分からないので入れない。 */
  private live: readonly ChatItem[] = [];
  private waits: readonly Wait[] = [];
  private readonly timeline = new ToolTimeline(isToolTurnKind);
  /** 応答が終わっても終了の通知が届かなかった呼出し。 */
  private readonly unfinished = new Set<string>();
  /** 終了が開始より先に届いた呼出し。 */
  private readonly reversed = new Set<string>();
  /** 続きの断片を足してよい発言か。ツールや思考が挟まれば区切る。 */
  private isOpen = false;
  private openMessageId = '';
  private seq = 0;

  /** やり取りが変わるたびに増える値。画面は、この値が変わったら取り直す。 */
  get revision(): number {
    return this.changes;
  }

  private get list(): readonly ChatItem[] {
    return this.items;
  }

  private set list(next: readonly ChatItem[]) {
    this.items = next;
    this.changes += 1;
  }

  constructor(private readonly now: () => number = Date.now) {
    // 最初の観測は基準になるだけで記録されない。会話が始まる前に済ませる
    this.observe();
  }

  source(): AntigravityTurnSource {
    const now = this.now();
    return { items: this.list, timingOf: (item) => this.timingOf(item, now) };
  }

  /** こちらから送った指示。ACPは送った本文を通知し直さない。 */
  sent(text: string): void {
    this.isOpen = false;
    this.push(blank(this.nextId(), 'userMessage', clip(text)));
  }

  /** `session/update`を1件読む。`isReplay`は履歴の再生中か。 */
  update(update: Fields, isReplay: boolean): void {
    const kind = str(update.sessionUpdate);
    if (kind === 'user_message_chunk') {
      // 送った指示は`sent`で足す
      if (isReplay) this.append('userMessage', update);
      return;
    }
    if (kind === 'agent_message_chunk') {
      this.append('agentMessage', update);
      return;
    }
    if (kind === 'agent_thought_chunk') this.isOpen = false;
    if (kind === 'tool_call' || kind === 'tool_call_update') this.tool(update, isReplay);
  }

  /**
   * 承認・質問への回答を待つ。待った時間は、対象の呼出しの待機時間になる。
   * 承認の要求には、まだ通知の届いていない呼出しの内容が載ることがあるので、先に読む。
   */
  async wait<R>(tool: Fields, run: () => Promise<R>): Promise<R> {
    const toolCallId = str(tool.toolCallId);
    const itemId = toolCallId === '' ? undefined : itemIdOf(toolCallId);
    if (itemId !== undefined && !this.list.some((item) => item.id === itemId)) {
      this.tool({ ...tool, status: 'pending' }, false);
    }
    const wait: Wait = {
      requestId: String(++this.seq),
      ...(itemId === undefined ? {} : { itemId }),
    };
    this.waits = [...this.waits, wait];
    this.observe();
    try {
      return await run();
    } finally {
      this.waits = this.waits.filter((w) => w !== wait);
      this.observe();
    }
  }

  /** 応答が終わった。終了の通知が届かなかった呼出しを、計測中のまま残さない。 */
  settle(): void {
    this.isOpen = false;
    const isLeft = (item: ChatItem): boolean =>
      isToolTurnKind(item) && isRunningStatus(item.status);
    const left = this.list.filter(isLeft);
    if (left.length === 0) return;
    for (const { id } of left) this.unfinished.add(id);
    this.list = this.list.map((item) => (isLeft(item) ? { ...item, status: undefined } : item));
    this.live = this.live.filter((item) => !this.unfinished.has(item.id));
    this.observe();
  }

  private timingOf(item: ChatItem, now: number): ToolTiming | undefined {
    if (!isToolTurnKind(item)) return undefined;
    if (this.reversed.has(item.id)) return { state: 'partial' };
    if (this.unfinished.has(item.id)) return UNRECORDED;
    const result = this.timeline.timingFor(item.id, now);
    return result === undefined ? UNRECORDED : toToolTiming(result, isRunningStatus(item.status));
  }

  private append(kind: Speaker, update: Fields): void {
    const content = record(update.content);
    const text = str(content.text);
    if (content.type !== 'text' || text === '') return;
    const messageId = str(update.messageId);
    const last = this.list[this.list.length - 1];
    if (this.isOpen && last?.kind === kind && messageId === this.openMessageId) {
      this.list = [...this.list.slice(0, -1), { ...last, text: clip(last.text + text) }];
      return;
    }
    this.push(blank(this.nextId(), kind, clip(text)));
    this.isOpen = true;
    this.openMessageId = messageId;
  }

  private tool(update: Fields, isReplay: boolean): void {
    const toolCallId = str(update.toolCallId);
    if (toolCallId === '') return;
    this.isOpen = false;
    const id = itemIdOf(toolCallId);
    const existing = this.list.find((item) => item.id === id);
    const reported = toolStatusOf(str(update.status));
    const isEnded = existing !== undefined && !isRunningStatus(existing.status);
    if (isEnded && isRunningStatus(reported) && !this.unfinished.has(id)) this.reversed.add(id);
    // 遅れて届いた開始で、終わった呼出しを実行中へ戻さない
    const status = isEnded ? existing.status : (reported ?? existing?.status ?? 'inProgress');
    const item = toolItem(existing ?? blank(id, OTHER_TOOL_KIND, ''), update, status);
    if (existing === undefined) this.push(item);
    else this.list = this.list.map((i) => (i.id === id ? item : i));
    if (isReplay || this.unfinished.has(id)) return;
    this.live = this.live.some((i) => i.id === id)
      ? this.live.map((i) => (i.id === id ? item : i))
      : [...this.live, item];
    this.observe();
  }

  private push(item: ChatItem): void {
    this.list = [...this.list, item];
  }

  private nextId(): string {
    return `agy-turn:${++this.seq}`;
  }

  private observe(): void {
    this.timeline.observe(
      {
        items: this.live,
        approvals: this.waits.map(({ requestId, itemId }) => ({ requestId, itemId })),
        prompts: [],
      },
      this.now(),
    );
  }
}

/** 更新には変わった値だけが載るので、無い値は前の値を残す。 */
function toolItem(previous: ChatItem, update: Fields, status: string | undefined): ChatItem {
  const content = rows(update.content);
  const diffs = content.flatMap(diffOf);
  const text = content
    .filter((c) => c.type === 'content')
    .map((c) => str(record(c.content).text))
    .filter((t) => t !== '')
    .join('\n');
  const reportedKind = str(update.kind);
  const base =
    reportedKind === '' ? previous.kind : (ITEM_KINDS.get(reportedKind) ?? OTHER_TOOL_KIND);
  const nextDiffs = diffs.length > 0 ? diffs : previous.diffs;
  return {
    ...previous,
    // 差分の無いファイル変更は一覧に載らない。差分が届くまでは、ほかのツールと同じ形で出す
    kind: nextDiffs.length > 0 ? 'fileChange' : base,
    detail: str(update.title) || previous.detail,
    text: text === '' ? previous.text : clip(text),
    status,
    diffs: nextDiffs,
  };
}

function diffOf(content: Fields): FileDiff[] {
  const path = str(content.path);
  if (content.type !== 'diff' || path === '') return [];
  const oldText = str(content.oldText);
  const newText = str(content.newText);
  return [
    {
      path,
      kind: oldText === '' ? 'add' : 'update',
      movePath: undefined,
      editReplace: undefined,
      diff: clip(
        [prefixLines(oldText, '-'), prefixLines(newText, '+')].filter((t) => t !== '').join('\n'),
      ),
    },
  ];
}

function prefixLines(text: string, prefix: string): string {
  return text === ''
    ? ''
    : text
        .split('\n')
        .map((line) => prefix + line)
        .join('\n');
}

const itemIdOf = (toolCallId: string): string => `agy-tool:${toolCallId}`;

const clip = (text: string): string => text.slice(0, MAX_TEXT_CHARS);

function blank(id: string, kind: string, text: string): ChatItem {
  return { id, kind, text, detail: '', status: undefined, turnId: undefined, diffs: [] };
}
