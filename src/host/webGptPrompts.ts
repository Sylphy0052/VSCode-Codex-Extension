/** WebGPTとの議論を始める前に、議題と送信先を利用者へ見せる。 */
import * as vscode from 'vscode';
import { toLabel } from '../core/label';
import { withoutLinks } from '../core/notices';
import { INVISIBLE } from '../core/redact';
import type { Proposal, WebGptHost } from '../core/webgpt/desk';
import { isWebGptConfirmOn, webGptEndpoint } from './settings';

/** 取り消せる通知を出しておく長さ。 */
const NOTICE_S = 10;
/** 確認の画面の返事を待つ長さ。これを過ぎた返事では始めない。 */
export const CONFIRM_MS = 120_000;
const MAX_FROM = 40;
const MAX_TOPIC = 120;
const START = '始める';

export const webGptHost: WebGptHost = {
  endpoint: webGptEndpoint,
  mustConfirm: isWebGptConfirmOn,
  announce,
  confirm,
};

const targetOf = ({ urls, maxSends }: Proposal): string =>
  `${urls.length === 0 ? 'ChatGPTの新しい会話' : urls.join(' ')} （会話ごとに${maxSends}回まで）`;

async function announce(proposal: Proposal, signal: AbortSignal): Promise<boolean> {
  const { from, topic } = proposal;
  const title = withoutLinks(
    `「${toLabel(from, MAX_FROM)}」がWebGPTとの議論を始める。送信先: ${targetOf(proposal)} 議題: ${toLabel(topic, MAX_TOPIC)}`,
  );
  let isAllowed: boolean | undefined;
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, cancellable: true, title },
    (progress, token) =>
      new Promise<void>((resolve) => {
        let left = NOTICE_S;
        const show = (increment: number): void =>
          progress.report({ message: `あと${left}秒で始まる`, increment });
        const finish = (how: boolean): void => {
          isAllowed ??= how;
          clearInterval(timer);
          signal.removeEventListener('abort', cancel);
          resolve();
        };
        const cancel = (): void => finish(false);
        const timer = setInterval(() => {
          left -= 1;
          if (left <= 0) finish(true);
          else show(100 / NOTICE_S);
        }, 1_000);
        token.onCancellationRequested(cancel);
        signal.addEventListener('abort', cancel);
        show(0);
        if (token.isCancellationRequested || signal.aborted) cancel();
      }),
  );
  // 取り消す機会が無いまま、始めない
  if (isAllowed === undefined) throw new Error('通知を出せなかった');
  return isAllowed;
}

/** 議題の全文を見せる。通知と違い、返事が無ければ始めない。 */
async function confirm(proposal: Proposal, signal: AbortSignal): Promise<boolean> {
  const { from } = proposal;
  // 見えている文と違う意味に見せる文字を除く
  const topic = proposal.topic.replace(INVISIBLE, '');
  const asked = vscode.window.showWarningMessage(
    `「${withoutLinks(toLabel(from, MAX_FROM))}」が、WebGPT（ブラウザーのChatGPT）との議論を始めようとしている。始めますか？`,
    { modal: true, detail: `送信先: ${targetOf(proposal)}\n\n議題:\n${topic}` },
    START,
  );
  let stop = (): void => undefined;
  const late = new Promise<undefined>((resolve) => {
    stop = () => resolve(undefined);
  });
  const timer = setTimeout(stop, CONFIRM_MS);
  signal.addEventListener('abort', stop, { once: true });
  try {
    return (await Promise.race([asked, late])) === START;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}
