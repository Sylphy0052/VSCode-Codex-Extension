/**
 * 会話と対応づけたプレビュー画面の管理（Issue #2431）。
 *
 * 内蔵のSimple Browserは画面を1枚だけ使い回し（新しいVS Codeでは別の内蔵ブラウザーへURLを渡すだけ）、
 * どの作業場所の画面かも閉じたことも拡張から分からない。
 * そのため画面を自分で持ち、会話（provider・実行環境・作業ルート・起動世代・セッション）とポートごとに
 * 1枚を対応づける。止まった・接続先が変わった画面は、中身を消して理由を出す。
 */

import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { previewPageHtml, previewReleasedHtml, type PreviewPageInfo } from './previewPage';
import { scopeKey, type PreviewScope } from './previewPorts';

export const PREVIEW_VIEW_TYPE = 'codex.preview';

export interface PreviewPage {
  readonly scope: PreviewScope;
  readonly port: number;
  readonly uri: string;
  /** 表示しているURL（転送先へ変換した後）。 */
  readonly external: string;
  /** 会話の作業フォルダー（表示用）。 */
  readonly place: string;
}

/**
 * `live`: 会話と対応している。`detached`: 対応は外れたがページは残した。
 * `released`: 対応が外れ、理由だけを出している。
 */
type PageState = 'live' | 'detached' | 'released';

interface OpenPage {
  page: PreviewPage;
  readonly panel: vscode.WebviewPanel;
  state: PageState;
}

function samePlace(a: PreviewPage, scope: PreviewScope, port: number): boolean {
  return (
    a.port === port &&
    a.scope.environmentId === scope.environmentId &&
    a.scope.rootId === scope.rootId
  );
}

function titleOf(page: PreviewPage): string {
  return `プレビュー: ${path.basename(page.place)} :${String(page.port)}`;
}

function newNonce(): string {
  return randomBytes(16).toString('hex');
}

export class PreviewPages {
  private open: readonly OpenPage[] = [];

  /** 対応が有効な画面。 */
  live(): PreviewPage[] {
    return this.open.filter((o) => o.state === 'live').map((o) => o.page);
  }

  find(scope: PreviewScope, port: number): PreviewPage | undefined {
    return this.entry(scope, port)?.page;
  }

  private entry(scope: PreviewScope, port: number): OpenPage | undefined {
    const key = scopeKey(scope);
    return this.open.find(
      (o) => o.state === 'live' && o.page.port === port && scopeKey(o.page.scope) === key,
    );
  }

  /** 開いている画面へ戻る。無ければ偽。 */
  reveal(scope: PreviewScope, port: number): boolean {
    const entry = this.entry(scope, port);
    entry?.panel.reveal(undefined, true);
    return entry !== undefined;
  }

  /**
   * ページを表示する。同じ会話・ポートの画面か、同じ作業場所・ポートで対応が外れた画面があれば
   * そのタブを使い、無ければエディタの隣に作る。
   */
  show(page: PreviewPage): void {
    const reused =
      this.entry(page.scope, page.port) ??
      this.open.find((o) => o.state !== 'live' && samePlace(o.page, page.scope, page.port));
    const entry = reused ?? this.create(page);
    entry.page = page;
    entry.state = 'live';
    entry.panel.title = titleOf(page);
    entry.panel.webview.html = previewPageHtml(newNonce(), this.info(page));
    if (reused) reused.panel.reveal(undefined, true);
  }

  /** 対応を外す。以前のページは消し、理由だけを残す。 */
  release(page: PreviewPage, reason: string): void {
    const entry = this.liveEntryOf(page);
    if (!entry) return;
    entry.state = 'released';
    entry.panel.webview.html = previewReleasedHtml(newNonce(), this.info(page), reason);
  }

  /** 対応だけを外し、ページは残す。次に開くときは確認を経てこのタブを使う。 */
  detach(page: PreviewPage): void {
    const entry = this.liveEntryOf(page);
    if (!entry) return;
    entry.state = 'detached';
    entry.panel.title = `${titleOf(page)}（会話と対応なし）`;
  }

  private liveEntryOf(page: PreviewPage): OpenPage | undefined {
    return this.open.find((o) => o.page === page && o.state === 'live');
  }

  private info(page: PreviewPage): PreviewPageInfo {
    const { uri, external, place } = page;
    return { uri, external, place, environmentId: page.scope.environmentId };
  }

  private create(page: PreviewPage): OpenPage {
    const panel = vscode.window.createWebviewPanel(
      PREVIEW_VIEW_TYPE,
      titleOf(page),
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: true,
        enableCommandUris: false,
        localResourceRoots: [],
        // 背面へ回っても、入力途中のフォームなどページの状態を保つ
        retainContextWhenHidden: true,
      },
    );
    const entry: OpenPage = { page, panel, state: 'live' };
    this.open = [...this.open, entry];
    panel.onDidDispose(() => {
      this.open = this.open.filter((o) => o !== entry);
    });
    panel.webview.onDidReceiveMessage((message: unknown) => {
      if (
        entry.state === 'released' ||
        !message ||
        typeof message !== 'object' ||
        !('type' in message) ||
        message.type !== 'openExternal'
      )
        return;
      // openExternalは転送先への変換も行うので、変換前のURLを渡す
      void vscode.env.openExternal(vscode.Uri.parse(entry.page.uri));
    });
    return entry;
  }
}
