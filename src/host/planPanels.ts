import * as vscode from 'vscode';
import { renderPlan } from '../core/plan/html';
import type { Conversation } from '../core/conversation';
import { CLI_NAMES, type PlanView, type ToPlan } from '../shared/model';
import { parseFromPlan } from '../shared/parse';
import type { ConversationHub } from './hub';
import { folderName } from './place';
import { webviewHtml, webviewOptions } from './webviewHtml';

export const PLAN_VIEW_TYPE = 'agentSessions.plan';

export interface PlanPanelsOptions {
  extensionUri: vscode.Uri;
  hub: ConversationHub;
  openChat(conversationId: string, column: vscode.ViewColumn): void;
}

interface OpenPlan {
  panel: vscode.WebviewPanel;
  show(version: number): void;
  /** 新しい版が届いた。読んでいる途中の版は替えない。 */
  arrive(version: number): void;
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

  /** 新しい版が届いたとき。まだ開いていなければ開く。 */
  arrive(conversationId: string, version: number): void {
    const current = this.open.get(conversationId);
    if (current === undefined) this.show(conversationId, version);
    else {
      current.arrive(version);
      current.panel.reveal(undefined, true);
    }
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

  /** 残してある計画を、新しい順に並べて選ばせる。 */
  async pick(): Promise<void> {
    const { store } = this.options.hub;
    const plans = store
      .list()
      .flatMap((meta) =>
        store.planVersions(meta.id).flatMap((version) => {
          const plan = store.readPlan(meta.id, version);
          return plan === undefined ? [] : [{ meta, plan }];
        }),
      )
      .sort((a, b) => b.plan.createdAt.localeCompare(a.plan.createdAt));
    if (plans.length === 0) {
      void vscode.window.showInformationMessage('残してある計画は無い');
      return;
    }
    const picked = await vscode.window.showQuickPick(
      plans.map(({ meta, plan }) => ({
        label: `${plan.title}（第${plan.version}版）`,
        description: `${CLI_NAMES[meta.cli]}｜${folderName(meta.cwd)}`,
        detail: `${new Date(plan.createdAt).toLocaleString('ja-JP')} ${plan.summary}`,
        id: meta.id,
        version: plan.version,
      })),
      { placeHolder: '開く計画を選ぶ', matchOnDescription: true, matchOnDetail: true },
    );
    if (picked !== undefined) this.show(picked.id, picked.version);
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
    // 計画を隠さないよう、会話は計画の左の列へ開く。計画が左端にあれば右へ開く
    const openChat = (): void => {
      const column = panel.viewColumn ?? vscode.ViewColumn.One;
      this.options.openChat(id, column > 1 ? column - 1 : vscode.ViewColumn.Beside);
    };
    // 返事をする前に新しい版が届いたら、替えずに知らせる。押す直前に替わると、読んでいない版を承認してしまう
    const arrive = (next: number): void => {
      if (this.view(conversation, version)?.state === 'superseded') update();
      else show(next);
    };
    const stopListening = this.options.hub.listen(id, {
      onChange: (changed) => {
        if (changed.some((item) => item.kind === 'plan')) update();
      },
    });
    this.open.set(id, { panel, show, arrive });
    panel.webview.onDidReceiveMessage((raw: unknown) => {
      const message = parseFromPlan(raw);
      if (message === undefined) return;
      if (message.type === 'ready') {
        isReady = true;
        update();
      } else if (message.type === 'show') show(message.version);
      else if (message.type === 'openChat') openChat();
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
    const plan = store.readPlan(id, version);
    if (item?.kind !== 'plan' || plan === undefined) return undefined;
    // HTMLを書く前に落ちた版は、残した本文から作り直す
    const previous = store.readPlan(id, version - 1)?.markdown;
    const html =
      store.readPlanHtml(id, version) ??
      renderPlan({
        markdown: plan.markdown,
        version,
        cliName: CLI_NAMES[cli],
        conversation: title,
        createdAt: new Date(plan.createdAt).toLocaleString('ja-JP'),
        ...(previous === undefined ? {} : { previous }),
      }).html;
    return {
      conversationId: id,
      html,
      version,
      versions: store.planVersions(id),
      state: item.state,
      delivery: item.delivery,
      itemId: item.id,
      place: `${folderName(cwd)}｜${CLI_NAMES[cli]}｜${title}`,
    };
  }
}
