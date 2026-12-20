/**
 * Mission Controlの会話から担当CLIを交代する（Issue #2428）。
 *
 * 画面から受けるのは交代先と、利用者が編集した要約だけ。作業フォルダーと版は拡張が持つ。
 * 交代は応答を待たずに進め、画面は`status`で経過を読む。画面を閉じても交代は続く。
 */

import type { GitCommandRunner } from '../orchestrator/worktree';
import type { ConversationIdentity } from '../provider/conversationIdentity';
import type { TakeoverRef } from '../takeover/owners';
import { parseSummary } from '../takeover/summary';
import { TAKEOVER_LABELS, type Takeovers } from '../takeover/transfer';
import type {
  TakeoverProvider,
  TakeoverRequest,
  TakeoverResult,
  TakeoverView,
} from '../webview/missionControl/takeoverProtocol';

/** Mission Controlへ渡す、交代の進行役と交代先の表示。 */
export interface TakeoverPort {
  takeovers: Pick<Takeovers, 'status' | 'draft' | 'transfer' | 'cancel' | 'recheck' | 'release'>;
  /** 交代先の実行先とアカウント。 */
  identify(provider: TakeoverProvider): ConversationIdentity;
  /**
   * Antigravityの会話を交代元にするときの作業フォルダー。このウィンドウのタブで、信頼済みの
   * 作業フォルダーの会話でなければ`undefined`。
   */
  antigravityPlace?(sessionId: string): string | undefined;
}

const PROVIDERS: readonly TakeoverProvider[] = ['claude', 'codex', 'antigravity'];

const isProvider = (value: unknown): value is TakeoverProvider =>
  PROVIDERS.some((provider) => provider === value);

function parseRequest(value: unknown): TakeoverRequest {
  const r = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  switch (r.op) {
    case 'status':
    case 'draft':
    case 'cancel':
    case 'recheck':
    case 'release':
      return { op: r.op };
    case 'transfer':
      if (typeof r.draftId === 'string' && isProvider(r.destination))
        return {
          op: 'transfer',
          draftId: r.draftId,
          destination: r.destination,
          summary: parseSummary(r.summary),
        };
  }
  throw new Error('担当CLIの交代の操作を読み取れませんでした。');
}

export async function runTakeoverRequest(
  { takeovers, identify }: TakeoverPort,
  ref: TakeoverRef,
  cwd: string,
  request: unknown,
): Promise<TakeoverResult> {
  const view = (): TakeoverView => ({
    place: cwd,
    destinations: PROVIDERS.filter((other) => other !== ref.provider).map((other) => {
      const { displayName, rootLabel } = identify(other);
      return {
        provider: other,
        label: TAKEOVER_LABELS[other],
        where: `${rootLabel} · ${displayName ?? 'アカウント未確認'}`,
      };
    }),
    ...takeovers.status(ref),
  });
  const parsed = parseRequest(request);
  switch (parsed.op) {
    case 'status':
      return { kind: 'view', view: view() };
    case 'draft': {
      const draft = await takeovers.draft(ref);
      return { kind: 'view', view: view(), draft };
    }
    case 'transfer': {
      const started = takeovers.transfer(ref, parsed.draftId, parsed.destination, parsed.summary);
      if ('review' in started)
        return {
          kind: 'view',
          view: view(),
          draft: started.review,
          message:
            '認証情報とみられる箇所を伏せたため、文面が変わりました。確かめてから、もう一度交代してください。',
        };
      // 終わりは待たない。失敗は`status`の`outcome`に出る
      void started.done;
      return { kind: 'view', view: view() };
    }
    case 'cancel': {
      const accepted = takeovers.cancel(ref);
      return {
        kind: 'view',
        view: view(),
        message: accepted ? '取り消しています…' : '取り消せる交代はありません。',
      };
    }
    case 'recheck': {
      const stopped = await takeovers.recheck(ref);
      return {
        kind: 'view',
        view: view(),
        message: stopped
          ? undefined
          : '交代先が止まったことを、まだ確かめられません。交代先の会話を確認してください。',
      };
    }
    case 'release':
      takeovers.release(ref);
      return { kind: 'view', view: view() };
  }
}

/** 要約の下書きに入れる、未コミットの変更の一覧。ファイルの中身は入れない。 */
export async function readUncommittedChanges(git: GitCommandRunner, cwd: string): Promise<string> {
  const outputs: string[] = [];
  for (const args of [
    ['status', '--short'],
    ['diff', '--stat', '--no-ext-diff', '--no-textconv', 'HEAD'],
  ]) {
    const result = await git.run(args, cwd, { env: { GIT_OPTIONAL_LOCKS: '0' } });
    if (result.code !== 0) throw new Error('未コミットの変更を読み取れませんでした。');
    outputs.push(result.stdout.trimEnd());
  }
  return outputs.filter((text) => text !== '').join('\n\n');
}
