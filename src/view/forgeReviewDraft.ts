/**
 * Forge Hubのカードから、PRの差分と指摘を選んで新規会話の下書きにする（Issue #2408）。
 * 流れは`runReviewDraftFlow`が持ち、ここはVS CodeのQuickPickと確認ダイアログをつなぐだけ。
 */
import * as vscode from 'vscode';
import type { ForgeHubService } from '../forge/hub';
import {
  runReviewDraftFlow,
  type ReviewDraftFlowOutcome,
  type ReviewDraftProvider,
} from '../forge/reviewDraftFlow';

/** 送信先のCLIの選択と、新しい会話を開いて入力欄へ入れる処理（`extension.ts`が渡す）。 */
export interface ReviewDraftOpener {
  pickProvider(): Promise<ReviewDraftProvider | undefined>;
  /** `cwd`で新しい会話を開き、入力欄へ`draft`を入れる。送信はしない。 */
  open(provider: ReviewDraftProvider, cwd: string, draft: string): Promise<boolean>;
}

const INSERT_ACTION = '入力欄へ入れる';
const RESELECT_ACTION = '選び直す';

export async function runForgeReviewDraft(
  service: Pick<ForgeHubService, 'fetchReviewDraftSnapshot' | 'fetchReviewHead'>,
  opener: ReviewDraftOpener,
  key: string,
  cwd: string,
): Promise<ReviewDraftFlowOutcome> {
  return runReviewDraftFlow({
    fetchSnapshot: () =>
      Promise.resolve(
        vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: 'PRの差分と指摘を取得しています',
          },
          () => service.fetchReviewDraftSnapshot(key),
        ),
      ),
    fetchHead: () => service.fetchReviewHead(key),
    pickItems: async (items, prNumber) => {
      const picked = await vscode.window.showQuickPick(
        items.map((item) => ({
          label: item.label,
          description: item.description,
          ...(item.detail === undefined ? {} : { detail: item.detail }),
          id: item.id,
        })),
        {
          canPickMany: true,
          ignoreFocusOut: true,
          matchOnDescription: true,
          matchOnDetail: true,
          placeHolder: `PR #${String(prNumber)}から、会話へ渡す差分と指摘を選択`,
        },
      );
      return picked?.map((item) => item.id);
    },
    pickProvider: () => opener.pickProvider(),
    confirm: async ({ message, detail }) =>
      (await vscode.window.showInformationMessage(
        message,
        { modal: true, detail },
        INSERT_ACTION,
      )) === INSERT_ACTION,
    askReselect: async (message) =>
      (await vscode.window.showWarningMessage(message, RESELECT_ACTION)) === RESELECT_ACTION,
    warn: (message) => void vscode.window.showWarningMessage(message),
    open: (provider, draft) => opener.open(provider, cwd, draft),
  });
}
