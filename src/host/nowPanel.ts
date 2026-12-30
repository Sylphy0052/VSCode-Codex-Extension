import * as vscode from 'vscode';
import type { Conversation } from '../core/conversation';
import { goneReason, materialOf, NOT_STOPPED, queueOf, type Material } from '../core/now';
import {
  CLI_NAMES,
  RESUME_TEXT,
  type AttentionRow,
  type FromNow,
  type NowCard,
  type NowView,
  type ToNow,
} from '../shared/model';
import { parseFromNow } from '../shared/parse';
import type { BoardWatch } from './boardWatch';
import type { Diffs } from './diffs';
import type { ConversationHub } from './hub';
import { readBranch } from './place';
import { Reply } from './reply';
import { webviewHtml, webviewOptions } from './webviewHtml';

export const NOW_VIEW_TYPE = 'agentSessions.now';

export interface NowPanelOptions {
  extensionUri: vscode.Uri;
  hub: ConversationHub;
  watch: BoardWatch;
  newChat(): void;
  /** 「全体」を開く。 */
  openTimeline(): void;
  openChat(id: string): void;
  closeChat(id: string): Promise<void>;
  diffs: Diffs;
  /** 届かなかったことを、画面の外で知らせる。 */
  warnUndelivered(title: string, reason: string, draft: string | undefined): void;
}

/** 画面に出している1件。要対応から外れても、利用者が次へ移るまで出し続ける。 */
interface Current {
  row: AttentionRow;
  material: Material;
  branch?: string;
  gone?: string;
  reply?: Reply;
}
type Act<T extends FromNow['type']> = Extract<FromNow, { type: T }>;

/** 「いま」のタブ。1つのウィンドウに1枚で、要対応の1件と、答える材料を出す。 */
export class NowPanel {
  private panel: vscode.WebviewPanel | undefined;
  private isReady = false;
  private current: Current | undefined;
  /** 開いたら出す1件。一覧をまだ読めていないときに、読めるまで覚えておく。 */
  private wanted: string | undefined;
  /** 後回しにした物。後回しにした順。 */
  private later: string[] = [];
  /**
   * 返事を送った物と、その待ち始めの時刻。一覧に反映されるまでの間に、同じ物をもう一度出さない。
   * 止まった会話は同じ印で何度も出るので、時刻が変わっていれば別の物とみなす。
   */
  private readonly replied = new Map<string, string>();
  /** 返事が届いた物。画面が残している書きかけを、次に中身を送るときに消させる。 */
  private arrived: string[] = [];

  constructor(private readonly options: NowPanelOptions) {
    options.watch.listen(() => this.refresh());
  }

  /** タブを前に出す。keyがあれば、その1件を出す。 */
  show(key?: string): void {
    if (key !== undefined) this.want(key);
    // 開き直したときは、済んだ物ではなく次の1件を出す
    else if (this.current !== undefined && isOver(this.current)) this.current = undefined;
    if (this.panel === undefined) {
      this.attach(
        vscode.window.createWebviewPanel(
          NOW_VIEW_TYPE,
          'いま',
          vscode.ViewColumn.Active,
          webviewOptions(this.options.extensionUri),
        ),
      );
    } else this.panel.reveal();
    this.refresh();
  }

  isShowing(key: string): boolean {
    const { panel, current } = this;
    // 返事を送った後は、その経過を出している。同じ会話がまた止まっても、見えてはいない
    return panel?.visible === true && current?.row.key === key && isOpen(current);
  }

  /** VS Codeを開き直したとき、残っていたタブを同じ1件へ戻す。 */
  restore(panel: vscode.WebviewPanel, state: unknown): void {
    if (this.panel !== undefined) {
      panel.dispose();
      return;
    }
    const key = (state as { key?: unknown } | undefined)?.key;
    if (typeof key === 'string') this.wanted = key;
    panel.webview.options = webviewOptions(this.options.extensionUri);
    this.attach(panel);
  }

  private attach(panel: vscode.WebviewPanel): void {
    this.panel = panel;
    panel.webview.onDidReceiveMessage((raw: unknown) => {
      const message = parseFromNow(raw);
      if (message !== undefined) this.receive(message);
    });
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.isReady = false;
      this.current = undefined;
      this.wanted = undefined;
    });
    panel.webview.html = webviewHtml(panel.webview, this.options.extensionUri, 'now');
  }

  private post(message: ToNow): void {
    if (this.isReady) void this.panel?.webview.postMessage(message);
  }
  private refuse(text: string): void {
    this.post({ type: 'refused', text });
  }

  private refresh(): void {
    const { state } = this.options.watch;
    if (this.panel === undefined || state === undefined) return;
    if (state.type === 'failed') {
      this.post(state);
      return;
    }
    const { here, work, older, attention } = state.board;
    this.later = this.later.filter((key) => attention.some((row) => row.key === key));
    const open = attention.filter(({ key, since }) => this.replied.get(key) !== since);
    const queue = queueOf(open, this.later);
    const wanted = queue.find(({ key }) => key === this.wanted);
    this.wanted = undefined;
    if (wanted !== undefined) this.select(wanted);
    // 何も出していないときだけ、届いた物を出す。読んでいる物を勝手に替えない
    else if (this.current === undefined && queue[0] !== undefined) this.select(queue[0]);
    const { current } = this;
    if (current !== undefined) this.follow(current, queue);
    const next = queue.find(
      (row) => current === undefined || row.key !== current.row.key || current.reply !== undefined,
    );
    const view: NowView = {
      ...(current === undefined ? {} : { card: cardOf(current, queue) }),
      at: queue.findIndex(({ key }) => key === current?.row.key) + 1,
      count: queue.length,
      ...(next === undefined ? {} : { next: { key: next.key, title: next.title } }),
      hasFolder: here.length > 0,
      hasConversations: work.length + older > 0,
      ...(this.arrived.length === 0 ? {} : { arrived: this.arrived }),
    };
    this.post({ type: 'now', view });
    // 隠れている間は画面に届かない。前に出たときに送り直す
    if (this.isReady && this.panel.visible) this.arrived = [];
  }

  /** 出している1件が、まだ要対応にあるかを見る。 */
  private follow(current: Current, queue: AttentionRow[]): void {
    const row = queue.find(({ key }) => key === current.row.key);
    if (row !== undefined) {
      if (row.since !== current.row.since && current.reply === undefined) {
        current.material = materialOf(this.options.hub.store, row);
      }
      current.row = row;
      delete current.gone;
    } else if (current.reply === undefined) {
      current.gone ??= goneReason(this.options.hub.store, current.row);
    }
  }

  private want(key: string): void {
    // 出している物をもう一度選んだだけなら、送った返事の経過を消さない
    if (this.current?.row.key !== key || isOver(this.current)) this.wanted = key;
  }

  private select(row: AttentionRow): void {
    const material = materialOf(this.options.hub.store, row);
    const current: Current = { row, material };
    this.current = current;
    if (material.cwd === undefined) return;
    void readBranch(material.cwd).then((branch) => {
      if (branch === undefined || this.current !== current) return;
      current.branch = branch;
      this.refresh();
    });
  }

  private receive(message: FromNow): void {
    switch (message.type) {
      case 'ready':
        this.isReady = true;
        this.refresh();
        return;
      case 'newChat':
        this.options.newChat();
        return;
      case 'openTimeline':
        this.options.openTimeline();
        return;
      case 'openFolder':
        void vscode.commands.executeCommand('workbench.action.files.openFolder');
        return;
      case 'show':
        this.wanted = message.key;
        // 選んだ物がもう無ければ、残りの先頭を出す
        this.current = undefined;
        this.refresh();
        return;
      default:
        void this.act(message);
    }
  }

  /** 出している1件への操作。 */
  private async act(
    message: Exclude<
      FromNow,
      { type: 'show' | 'ready' | 'newChat' | 'openFolder' | 'openTimeline' }
    >,
  ) {
    const { current } = this;
    if (current?.row.key !== message.key) {
      this.refuse('画面が古い。今の表示を確かめて、もう一度押す');
      this.refresh();
      return;
    }
    const { conversationId } = current.row;
    try {
      switch (message.type) {
        case 'later':
          this.later = [...this.later.filter((key) => key !== message.key), message.key];
          this.current = undefined;
          break;
        case 'answer':
          this.answer(current, message);
          break;
        case 'openEdit': {
          const { itemId, index } = message;
          const refusal = await this.options.diffs.openEdit(conversationId, itemId, index);
          if (refusal !== undefined) this.refuse(refusal);
          break;
        }
        case 'resume':
          this.resume(current, message.text.trim());
          break;
        case 'redeliver': {
          const refusal = current.reply?.redeliver(message.send);
          if (refusal !== undefined) this.refuse(refusal);
          break;
        }
        case 'interrupt':
          if (isOpen(current) && current.row.kind === 'stalled') this.interrupt(conversationId);
          else this.refuse(current.gone ?? 'この会話は、応答なしではない');
          break;
        case 'openChat':
          this.options.openChat(conversationId);
          break;
        case 'close':
          if (isOpen(current) && current.row.canClose) await this.options.closeChat(conversationId);
          else this.refuse(current.gone ?? 'この会話は、ここからは閉じられない');
          break;
      }
    } catch (error) {
      this.refuse(error instanceof Error ? error.message : String(error));
    }
    this.refresh();
  }

  private answer(current: Current, { itemId, answer }: Act<'answer'>): void {
    if (current.row.itemId !== itemId) {
      this.refuse('答える相手が見つからない');
      return;
    }
    const isNo =
      (answer.kind === 'permission' && !answer.allow) ||
      (answer.kind === 'plan' && !answer.approve);
    const text =
      answer.kind === 'plan'
        ? answer.comment
        : answer.kind === 'question'
          ? Object.values(answer.answers).flat().join('、')
          : '';
    this.send(current, { text, isNo }, (reply) => reply.answer(itemId, answer));
  }

  private resume(current: Current, written: string): void {
    const { cli } = current.row;
    const { blocked } = this.options.hub.limits(cli);
    if (current.row.kind !== 'stopped') this.refuse(NOT_STOPPED);
    // 開くと会話の持ち主になる。送れないと分かっていれば、開かない
    else if (blocked !== undefined) this.refuse(`${CLI_NAMES[cli]}を使えない: ${blocked}`);
    else {
      const text = written === '' ? RESUME_TEXT : written;
      this.send(current, { text, isNo: false }, (reply) => reply.resume(text));
    }
  }

  private send(
    current: Current,
    start: { text: string; isNo: boolean },
    run: (reply: Reply) => string | undefined,
  ): void {
    if (current.reply !== undefined || current.gone !== undefined) {
      this.refuse(current.gone ?? 'もう返事を送っている');
      return;
    }
    const reply: Reply = new Reply(this.options.hub, this.open(current.row.conversationId), {
      ...start,
      onChange: () => this.onReply(current, reply),
    });
    current.reply = reply;
    this.replied.set(current.row.key, current.row.since);
    let refusal: string | undefined;
    try {
      refusal = run(reply);
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error);
    }
    if (refusal === undefined) return;
    reply.dispose();
    delete current.reply;
    this.replied.delete(current.row.key);
    this.refuse(refusal);
  }

  /** 画面を見ていない間に届かなかった返事は、通知で知らせる。 */
  private onReply(current: Current, reply: Reply): void {
    const { step, reason, text } = reply.view;
    const { key } = current.row;
    // 届いたと確かめられなかった物は、まだ待っていればもう一度出す
    if (step === 'missed' || step === 'silent') this.replied.delete(key);
    if (step === 'delivered' || step === 'resumed' || step === 'stopped') {
      this.arrived = [...this.arrived.filter((other) => other !== key), key];
    }
    const isSeen = this.current === current && this.panel?.visible === true;
    if (!isSeen && (step === 'missed' || step === 'unknown' || step === 'silent')) {
      const why = reason ?? '届いたか確かめられない。会話を開いて、送り直すかを選ぶ';
      const told = step === 'missed' ? `届かなかった: ${why}` : why;
      this.options.warnUndelivered(reply.title, told, text);
    }
    if (this.current === current) this.refresh();
  }

  private interrupt(id: string): void {
    const { hub } = this.options;
    const conversation = this.open(id);
    // 見ている画面が無い会話は、頼み終えたら手放す
    const release = hub.listen(id, { onChange: () => undefined, onClose: () => undefined });
    try {
      conversation.interrupt();
    } finally {
      release();
    }
  }

  private open(id: string): Conversation {
    const conversation = this.options.hub.open(id);
    if (conversation === undefined) throw new Error('会話の記録が見つからない');
    return conversation;
  }
}

/** まだ答えていない物か。 */
function isOpen({ gone, reply }: Current): boolean {
  return gone === undefined && reply === undefined;
}

/** 返事が済んだか、要対応から外れたか。 */
function isOver({ gone, reply }: Current): boolean {
  return gone !== undefined || reply?.isSettled === true;
}

function cardOf(current: Current, queue: AttentionRow[]): NowCard {
  const { row, material, branch, gone, reply } = current;
  const newer =
    gone === undefined || row.kind !== 'plan'
      ? undefined
      : queue.find((r) => r.kind === 'plan' && r.conversationId === row.conversationId);
  return {
    row,
    ...material.shown,
    ...(branch === undefined ? {} : { branch }),
    ...(gone === undefined ? {} : { gone }),
    ...(newer === undefined ? {} : { newer: { key: newer.key } }),
    ...(reply === undefined ? {} : { reply: reply.view }),
  };
}
