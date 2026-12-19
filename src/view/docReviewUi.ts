import * as vscode from 'vscode';

import { isDocReviewAspectId, type DocReviewAspectId } from '../docReview/aspects';
import {
  DOC_REVIEW_AUDIENCE_MAX_CHARS,
  type AspectChoice,
  type DocReviewUi,
} from '../docReview/service';
import type { DocReviewTargetInput } from '../docReview/target';

/** 文書レビュー（Issue #2623）の画面の操作。流れは`docReview/service.ts`が決める。 */

export const DOC_REVIEW_UNAVAILABLE_MESSAGE =
  '文書レビューを始められません。フォルダーを開いてから、もう一度試してください';

const SEND_LABEL = '会話へ送る';

type TargetItem = vscode.QuickPickItem & {
  pick: 'editor' | 'file' | 'response';
  uri?: vscode.Uri | undefined;
};

/**
 * エディターのタブで開いているファイル。各グループで前面のタブを先に並べる。
 *
 * ボタンは会話のwebviewから押すので、その時点の`activeTextEditor`は空になる。会話と同じグループの
 * 裏にあるファイルは`visibleTextEditors`にも出ないため、タブから集める。
 */
function openFileUris(): vscode.Uri[] {
  const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs);
  const uris = [...tabs.filter((tab) => tab.isActive), ...tabs.filter((tab) => !tab.isActive)]
    .map((tab) => tab.input)
    .filter(
      (input): input is vscode.TabInputText | vscode.TabInputCustom =>
        input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom,
    )
    .map((input) => input.uri);
  return [...new Map(uris.map((uri) => [uri.toString(), uri])).values()];
}

async function readFileTarget(uri: vscode.Uri): Promise<DocReviewTargetInput | undefined> {
  try {
    const document = await vscode.workspace.openTextDocument(uri);
    return {
      kind: 'file',
      path: document.isUntitled || document.uri.scheme !== 'file' ? undefined : document.uri.fsPath,
      text: document.getText(),
      dirty: document.isDirty,
    };
  } catch {
    void vscode.window.showWarningMessage('このファイルは文書として読めませんでした');
    return undefined;
  }
}

async function pickTarget(
  lastResponse: string | undefined,
): Promise<DocReviewTargetInput | undefined> {
  const items: TargetItem[] = [
    ...openFileUris().map((uri) => ({
      label: 'エディターで開いているファイル',
      description: vscode.workspace.asRelativePath(uri),
      pick: 'editor' as const,
      uri,
    })),
    { label: 'ファイルを選ぶ', pick: 'file' },
    ...(lastResponse === undefined
      ? []
      : [{ label: 'この会話の直近の応答', pick: 'response' as const }]),
  ];
  const picked = await vscode.window.showQuickPick(items, {
    title: '文書をレビューする（1/3 対象）',
    placeHolder: 'レビューする文書を選びます（1回に1つ）',
    matchOnDescription: true,
    ignoreFocusOut: true,
  });
  if (picked === undefined) return undefined;
  if (picked.pick === 'response') {
    return lastResponse === undefined ? undefined : { kind: 'response', text: lastResponse };
  }
  if (picked.uri !== undefined) return readFileTarget(picked.uri);
  const files = await vscode.window.showOpenDialog({
    canSelectMany: false,
    canSelectFiles: true,
    canSelectFolders: false,
    openLabel: 'レビューする',
  });
  const file = files?.[0];
  return file === undefined ? undefined : readFileTarget(file);
}

type AspectItem = vscode.QuickPickItem & { id: DocReviewAspectId };

function pickAspects(choices: readonly AspectChoice[]): Promise<DocReviewAspectId[] | undefined> {
  return new Promise((resolve) => {
    const quickPick = vscode.window.createQuickPick<AspectItem>();
    quickPick.title = '文書をレビューする（2/3 観点）';
    quickPick.canSelectMany = true;
    quickPick.ignoreFocusOut = true;
    quickPick.matchOnDetail = true;
    quickPick.items = choices.map((choice) => ({
      id: choice.id,
      label: choice.label,
      description: `${choice.assignment}${choice.replacedReason === undefined ? '' : `（置き換え: ${choice.replacedReason}）`}`,
      detail: choice.focus,
    }));
    quickPick.selectedItems = quickPick.items;
    const update = (): void => {
      quickPick.placeholder = `選んだ観点ごとに新しい会話を開きます（${quickPick.selectedItems.length}件）。Enterで進みます`;
    };
    update();
    quickPick.onDidChangeSelection(update);
    let settled = false;
    const finish = (value: DocReviewAspectId[] | undefined): void => {
      if (settled) return;
      settled = true;
      quickPick.dispose();
      resolve(value);
    };
    quickPick.onDidAccept(() =>
      finish(quickPick.selectedItems.map((item) => item.id).filter(isDocReviewAspectId)),
    );
    quickPick.onDidHide(() => finish(undefined));
    quickPick.show();
  });
}

export const docReviewUi: DocReviewUi = {
  pickTarget,
  pickAspects,

  askAudience: () =>
    Promise.resolve(
      vscode.window.showInputBox({
        title: '文書をレビューする（3/3 想定する読者）',
        prompt: '想定する読者を1行で。空のままEnterなら指定なしで始めます',
        ignoreFocusOut: true,
        validateInput: (value) =>
          value.trim().length > DOC_REVIEW_AUDIENCE_MAX_CHARS
            ? `${DOC_REVIEW_AUDIENCE_MAX_CHARS}文字以内にしてください`
            : undefined,
      }),
    ),

  withProgress: (title, task) =>
    Promise.resolve(
      vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title, cancellable: true },
        async (progress, token) => {
          const abort = new AbortController();
          const subscription = token.onCancellationRequested(() => abort.abort());
          try {
            return await task((message) => progress.report({ message }), abort.signal);
          } finally {
            subscription.dispose();
          }
        },
      ),
    ),

  openDocument: async (markdown) => {
    const document = await vscode.workspace.openTextDocument({
      language: 'markdown',
      content: markdown,
    });
    await vscode.window.showTextDocument(document, { preview: false });
  },

  notifyDone: async (message, offerSend) => {
    const answer = offerSend
      ? await vscode.window.showInformationMessage(message, SEND_LABEL)
      : await vscode.window.showInformationMessage(message);
    return answer === SEND_LABEL;
  },

  notify: (level, message) => {
    void (level === 'warn'
      ? vscode.window.showWarningMessage(message)
      : vscode.window.showInformationMessage(message));
  },
};

/** 設定`agent.docReview.*`の生の値。検証は`parseDocReviewSettings`が行う。 */
export function readRawDocReviewSettings(): {
  assignments: unknown;
  maxParallel: unknown;
  timeoutSeconds: unknown;
} {
  const config = vscode.workspace.getConfiguration('agent.docReview');
  return {
    assignments: config.get<unknown>('assignments'),
    maxParallel: config.get<unknown>('maxParallel'),
    timeoutSeconds: config.get<unknown>('timeoutSeconds'),
  };
}
