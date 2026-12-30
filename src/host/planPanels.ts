import * as vscode from 'vscode';
import type { Conversation } from '../core/conversation';
import { planHtml } from '../core/plan/stored';
import { nextMode } from '../core/store';
import { CLI_NAMES, type PlanView, type ToPlan } from '../shared/model';
import { parseFromPlan } from '../shared/parse';
import type { ConversationHub } from './hub';
import { besideOf, folderName } from './place';
import { webviewHtml, webviewOptions } from './webviewHtml';

export const PLAN_VIEW_TYPE = 'agentSessions.plan';

export interface PlanPanelsOptions {
  extensionUri: vscode.Uri;
  hub: ConversationHub;
  openChat(conversationId: string, column: vscode.ViewColumn): void;
  openHistory(): void;
}

interface OpenPlan {
  panel: vscode.WebviewPanel;
  show(version: number): void;
  /** 出している計画の要求の番号。 */
  itemId(): string | undefined;
}

/** 計画のタブ。1つの会話につき1枚で、版は中で切り替える。 */
export class PlanPanels {
  private readonly open = new Map<string, OpenPlan>();

  constructor(private readonly options: PlanPanelsOptions) {}

  show(conversationId: string, version: number): void {
    const current = this.open.get(conversationId);
    if (current !== undefined) {
      current.show(version);
      current.panel.reveal(undefined, true);
      return;
    }
    const conversation = this.options.hub.open(conversationId);
    if (conversation === undefined) {
      void vscode.window.showWarningMessage('この計画の会話が見つからない');
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      PLAN_VIEW_TYPE,
      '計画',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      webviewOptions(this.options.extensionUri),
    );
    this.attach(panel, conversation, version);
  }

  /** 会話を見ている間に新しい版が届いた。読んでいる途中の版は替えずに、前へ出す。 */
  arrive(conversationId: string, version: number): void {
    const current = this.open.get(conversationId);
    if (current === undefined) this.show(conversationId, version);
    else current.panel.reveal(undefined, true);
  }

  isShowing(conversationId: string, itemId: string): boolean {
    const current = this.open.get(conversationId);
    return current?.panel.visible === true && current.itemId() === itemId;
  }

  restore(panel: vscode.WebviewPanel, state: unknown): void {
    panel.webview.options = webviewOptions(this.options.extensionUri);
    const { conversationId, version } = (state ?? {}) as Record<string, unknown>;
    const conversation =
      typeof conversationId === 'string' && !this.open.has(conversationId)
        ? this.options.hub.open(conversationId)
        : undefined;
    if (conversation === undefined || typeof version !== 'number') panel.dispose();
    else this.attach(panel, conversation, version);
  }

  private attach(panel: vscode.WebviewPanel, conversation: Conversation, first: number): void {
    const { id } = conversation.info;
    let version = first;
    let isReady = false;
    const post = (message: ToPlan): void => void panel.webview.postMessage(message);
    const update = (): void => {
      const plan = this.view(conversation, version);
      if (plan === undefined) return;
      panel.title = `計画 第${version}版`;
      if (isReady) post({ type: 'plan', plan });
    };
    const show = (next: number): void => {
      version = next;
      update();
    };
    const openChat = (): void => this.options.openChat(id, besideOf(panel));
    // 返事をする前に新しい版が届いたら、替えずに知らせる。押す直前に替わると、読んでいない版を承認してしまう
    const arrive = (next: number): void => {
      if (this.view(conversation, version)?.state === 'superseded') update();
      else show(next);
    };
    const stopListening = this.options.hub.listen(id, {
      onChange: (changed) => {
        if (changed.some((item) => item.kind === 'plan')) update();
      },
      onPlan: arrive,
      onClose: () => panel.dispose(),
    });
    this.open.set(id, {
      panel,
      show,
      itemId: () =>
        conversation.allItems.find((i) => i.kind === 'plan' && i.version === version)?.id,
    });
    panel.webview.onDidReceiveMessage((raw: unknown) => {
      const message = parseFromPlan(raw);
      if (message === undefined) return;
      if (message.type === 'ready') {
        isReady = true;
        update();
      } else if (message.type === 'show') show(message.version);
      else if (message.type === 'openChat') openChat();
      else if (message.type === 'openHistory') this.options.openHistory();
      else {
        // 承認の後に出る操作の許可へ答えられるよう、会話のタブも開いておく
        openChat();
        const refusal = conversation.answer(message.itemId, message.answer);
        if (refusal !== undefined) post({ type: 'refused', text: refusal });
        update();
      }
    });
    panel.onDidDispose(() => {
      this.open.delete(id);
      stopListening();
    });
    panel.webview.html = webviewHtml(panel.webview, this.options.extensionUri, 'plan');
  }

  private view(conversation: Conversation, version: number): PlanView | undefined {
    const { store } = this.options.hub;
    const { id, cwd, cli, title } = conversation.info;
    const item = conversation.allItems.find((i) => i.kind === 'plan' && i.version === version);
    const html = planHtml(store, { id, cli, title }, version);
    if (item?.kind !== 'plan' || html === undefined) return undefined;
    return {
      conversationId: id,
      html,
      version,
      versions: store.planVersions(id),
      state: item.state,
      delivery: item.delivery,
      itemId: item.id,
      place: `${folderName(cwd)}｜${CLI_NAMES[cli]}｜${title}`,
      nextMode: nextMode(conversation.info),
    };
  }
}
