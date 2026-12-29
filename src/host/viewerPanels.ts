import { unwatchFile, watchFile } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, relative } from 'node:path';
import * as vscode from 'vscode';
import { viewerMessage } from '../core/viewer/message';
import type { FromViewer, ToViewer, ViewerFile, ViewerTarget } from '../shared/model';
import { parseFromViewer } from '../shared/parse';
import type { ConversationHub } from './hub';
import { openLink } from './links';
import { besideOf, folderName } from './place';
import { webviewHtml, webviewOptions } from './webviewHtml';

export const VIEWER_VIEW_TYPE = 'agentSessions.viewer';
const MAX_BYTES = 30 * 1024 * 1024;
/** 書き直しの途中の、欠けたファイルを読まないように待つ。 */
const SETTLE_MS = 200;
const WATCH_MS = 500;
const MAX_TARGETS = 20;

export interface ViewerPanelsOptions {
  extensionUri: vscode.Uri;
  hub: ConversationHub;
  openChat(conversationId: string, column: vscode.ViewColumn): void;
}

interface OpenViewer {
  panel: vscode.WebviewPanel;
  /** この資料を作った会話が分かったときに呼ぶ。 */
  setMaker(conversationId: string): void;
}

/** HTMLの資料のタブ。1つのファイルにつき1枚で、書き直されると中身を替える。 */
export class ViewerPanels {
  private readonly open = new Map<string, OpenViewer>();

  constructor(private readonly options: ViewerPanelsOptions) {}

  show(path: string, conversationId?: string): void {
    const current = this.open.get(path);
    if (current !== undefined) {
      if (conversationId !== undefined) current.setMaker(conversationId);
      current.panel.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      VIEWER_VIEW_TYPE,
      basename(path),
      conversationId === undefined ? vscode.ViewColumn.Active : vscode.ViewColumn.Beside,
      webviewOptions(this.options.extensionUri),
    );
    this.attach(panel, path, conversationId);
  }

  restore(panel: vscode.WebviewPanel, state: unknown): void {
    const { path, target } = (state ?? {}) as Record<string, unknown>;
    if (typeof path !== 'string' || this.open.has(path)) {
      panel.dispose();
      return;
    }
    panel.webview.options = webviewOptions(this.options.extensionUri);
    this.attach(panel, path, typeof target === 'string' ? target : undefined);
  }

  private attach(panel: vscode.WebviewPanel, path: string, from: string | undefined): void {
    let maker = from;
    let isReady = false;
    let timer: NodeJS.Timeout | undefined;
    let reads = 0;
    const post = (message: ToViewer): void => void panel.webview.postMessage(message);
    const update = async (): Promise<void> => {
      reads += 1;
      const read = reads;
      const file = await this.read(path, maker);
      // 後から始めた読み込みが先に終わったら、古い方は出さない
      if (isReady && read === reads) post(file);
    };
    const later = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => void update(), SETTLE_MS);
    };

    // VS Codeの見張りは、監視できる数の上限に達した環境で知らせが来ない。開いている1つだけなので、
    // 更新時刻を見に行く
    watchFile(path, { interval: WATCH_MS }, later);

    this.open.set(path, {
      panel,
      setMaker: (id) => {
        maker = id;
        void update();
      },
    });
    panel.webview.onDidReceiveMessage((raw: unknown) => {
      const message = parseFromViewer(raw);
      if (message === undefined) return;
      if (message.type === 'ready') {
        isReady = true;
        void update();
      } else if (message.type === 'openLink') this.follow(message.href, path, maker);
      else post(this.send(message, path, panel));
    });
    panel.onDidDispose(() => {
      isReady = false;
      clearTimeout(timer);
      unwatchFile(path, later);
      this.open.delete(path);
    });
    panel.webview.html = webviewHtml(panel.webview, this.options.extensionUri, 'viewer', {
      runsDocument: true,
    });
  }

  private async read(path: string, maker: string | undefined): Promise<ToViewer> {
    try {
      const { size } = await stat(path);
      if (size > MAX_BYTES) {
        return { type: 'failed', path, text: `大きすぎて開けない（${Math.round(size / 1e6)}MB）` };
      }
      const html = await readFile(path, 'utf8');
      const targets = this.targets(path);
      const target = maker ?? this.findMaker(path, targets);
      const file: ViewerFile = {
        path,
        html,
        targets,
        ...(target === undefined ? {} : { target }),
      };
      return { type: 'file', file };
    } catch (error) {
      const isGone = (error as NodeJS.ErrnoException).code === 'ENOENT';
      const text = isGone ? 'ファイルが無くなった' : `ファイルを読めない: ${String(error)}`;
      return { type: 'failed', path, text };
    }
  }

  /** 返事の送り先になる会話。新しい順。 */
  private targets(path: string): ViewerTarget[] {
    const all = this.options.hub.store.list();
    const near = all.filter((meta) => path.startsWith(`${meta.cwd}/`));
    return (near.length === 0 ? all : near)
      .slice(0, MAX_TARGETS)
      .map((meta) => ({ id: meta.id, title: meta.title, place: folderName(meta.cwd) }));
  }

  /** この資料の名前が出てくる、いちばん新しい会話。 */
  private findMaker(path: string, targets: ViewerTarget[]): string | undefined {
    const { store } = this.options.hub;
    const name = basename(path);
    return targets.find(({ id }) =>
      store
        .readItems(id)
        .some(
          (item) => (item.kind === 'text' || item.kind === 'tool') && textOf(item).includes(name),
        ),
    )?.id;
  }

  private follow(href: string, path: string, maker: string | undefined): void {
    void openLink(href, dirname(path), (next) => this.show(next, maker));
  }

  private send(
    message: Extract<FromViewer, { type: 'send' }>,
    path: string,
    panel: vscode.WebviewPanel,
  ): ToViewer {
    const { hub, openChat } = this.options;
    // 会話のタブを先に開く。開いている間だけ、会話が動き続ける
    openChat(message.conversationId, besideOf(panel));
    const conversation = hub.open(message.conversationId);
    if (conversation === undefined) return { type: 'refused', text: '送り先の会話が見つからない' };
    if (conversation.allItems.some((i) => i.kind === 'plan' && i.state === 'waiting')) {
      const text = '送り先の会話は、計画への返事を待っている。先に計画の画面で答える';
      return { type: 'refused', text };
    }
    const { cwd, mode } = conversation.info;
    const near = relative(cwd, path);
    const text = viewerMessage(
      near.startsWith('..') ? path : near,
      message.approve,
      message.comment,
    );
    const refusal = conversation.send(text, message.approve ? 'default' : mode);
    return refusal === undefined ? { type: 'sent' } : { type: 'refused', text: refusal };
  }
}

function textOf(item: { text?: string; title?: string; detail?: string }): string {
  return `${item.text ?? ''}\n${item.title ?? ''}\n${item.detail ?? ''}`;
}
