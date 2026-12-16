/**
 * 複数のAIセッションを同席させる議論のホスト（Issue #2418）。VS Codeに依存する部分
 * （設定・同意のモーダル・進捗表示・記録の表示）と、実際の送受信の口を束ねる。
 * 議論の進め方そのものは`engine.ts`（VS Code非依存）にある。
 */

import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';

import { sanitize } from '../advisor/consult';
import type {
  DiscussionPort,
  DiscussResultToolResult,
  DiscussStartResult,
  DiscussToolArgs,
} from '../orchestrator/messaging';
import {
  parseSessionTarget,
  type SessionBridgePort,
  type SessionTarget,
} from '../orchestrator/sessionBridge';
import {
  runDiscussion,
  type AskReply,
  type DiscussionAskPort,
  type DiscussionInput,
  type DiscussionResult,
} from './engine';
import { renderDiscussionRecord } from './record';

/** 一時質問の待ち時間の上限（`chatManagerBase.ts`）に合わせる。 */
export const DISCUSSION_TIMEOUT_MAX_SECONDS = 180;
export const DISCUSSION_TOPIC_MAX_CHARS = 2000;
export const DISCUSSION_MIN_PARTICIPANTS = 2;
export const DISCUSSION_MAX_PARTICIPANTS = 4;
/** ウィンドウ内に残す議論の件数。超えたら終わったものから古い順に捨てる。 */
export const DISCUSSION_STORE_LIMIT = 20;
const POLL_INTERVAL_MS = 1000;

export interface DiscussionSettings {
  maxRounds: number;
  timeoutSeconds: number;
}

/** 既定オフ。範囲外の値と未信頼ワークスペースでは無効（`agent.advisor.*`と同じ流儀）。 */
export function readDiscussionSettings(): DiscussionSettings | undefined {
  if (!vscode.workspace?.isTrusted || !vscode.workspace.getConfiguration) return undefined;
  const config = vscode.workspace.getConfiguration('agent.discussion');
  if (config.get('enabled') !== true) return undefined;
  const maxRounds = config.get<number>('maxRounds', 3);
  const timeoutSeconds = config.get<number>('timeoutSeconds', 120);
  if (
    !Number.isInteger(maxRounds) ||
    maxRounds < 1 ||
    maxRounds > 5 ||
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < 10 ||
    timeoutSeconds > DISCUSSION_TIMEOUT_MAX_SECONDS
  )
    return undefined;
  return { maxRounds, timeoutSeconds };
}

export type SideAskResult =
  { ok: true; text: string } | { ok: false; error: string; unsupported?: boolean | undefined };

export interface DiscussionHostDeps {
  windowId: string;
  bridge: () => SessionBridgePort | undefined;
  /** このウィンドウのAntigravityタブへ一時質問する口（`AntigravityChats.sideAsk`）。 */
  antigravitySideAsk: (
    threadId: string,
    text: string,
    signal: AbortSignal,
    timeoutMs: number,
  ) => Promise<SideAskResult>;
  log: { info(message: string): void; warn(message: string): void };
  /** テスト用。省略すると1秒。 */
  pollIntervalMs?: number | undefined;
}

interface StoredDiscussion {
  caller: string;
  result?: DiscussionResult;
  record?: string;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Claude・Codexは一時質問を投げて結果を読みに行き、Antigravityは複製した会話へ問う。 */
export function createDiscussionAsk(
  deps: DiscussionHostDeps,
  timeoutSeconds: number,
): DiscussionAskPort {
  const poll = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
  const askBridge = async (
    target: SessionTarget,
    text: string,
    signal: AbortSignal,
  ): Promise<AskReply> => {
    const bridge = deps.bridge();
    if (bridge === undefined) return { ok: false, error: 'セッションへの経路がありません' };
    const asked = await bridge.ask(target, text);
    if (!asked.ok || asked.questionId === undefined) {
      return { ok: false, error: asked.error ?? '問いを送れませんでした' };
    }
    const deadline = Date.now() + timeoutSeconds * 1000;
    while (!signal.aborted) {
      if (Date.now() >= deadline) return { ok: false, error: '時間切れ' };
      await sleep(poll, signal);
      if (signal.aborted) break;
      const status = await bridge.askResult(target, asked.questionId);
      if (!status.ok) return { ok: false, error: status.error ?? '回答を読めませんでした' };
      if (status.status === 'done') return { ok: true, text: status.answer ?? '' };
      if (status.status === 'failed') {
        return { ok: false, error: status.reason ?? '相手の会話が失敗しました' };
      }
    }
    return { ok: false, error: '取り消されました' };
  };
  return {
    async ask(ref, text, signal) {
      const parsed = parseSessionTarget(ref);
      if (parsed?.kind !== 'session') return { ok: false, error: '宛先の形が不正です' };
      const target = parsed.target;
      if (target.provider === 'antigravity') {
        if (target.windowId !== deps.windowId) {
          return {
            ok: false,
            unsupported: true,
            error: '別ウィンドウのAntigravityへは一時質問を送れません',
          };
        }
        return deps.antigravitySideAsk(target.threadId, text, signal, timeoutSeconds * 1000);
      }
      return askBridge(target, text, signal);
    },
  };
}

type Validation =
  | {
      ok: true;
      participants: { ref: string; share: 'summary' | 'statements' }[];
      chair: string;
      roundLimit: number;
    }
  | { ok: false; reason: string };

/** 引数と、`list_sessions`に載っているかを確かめる。 */
export function validateDiscussion(
  args: DiscussToolArgs,
  settings: DiscussionSettings,
  knownRefs: ReadonlySet<string>,
): Validation {
  if (args.topic.length > DISCUSSION_TOPIC_MAX_CHARS) {
    return { ok: false, reason: `topicは${DISCUSSION_TOPIC_MAX_CHARS}文字以内にしてください` };
  }
  const count = args.participants.length;
  if (count < DISCUSSION_MIN_PARTICIPANTS || count > DISCUSSION_MAX_PARTICIPANTS) {
    return {
      ok: false,
      reason: `参加者は${DISCUSSION_MIN_PARTICIPANTS}〜${DISCUSSION_MAX_PARTICIPANTS}件で指定してください`,
    };
  }
  const refs = args.participants.map((p) => p.to);
  if (new Set(refs).size !== refs.length) {
    return { ok: false, reason: '参加者に同じセッションを重ねて指定できません' };
  }
  for (const ref of [...refs, args.chair]) {
    if (parseSessionTarget(ref)?.kind !== 'session') {
      return { ok: false, reason: `宛先の形が不正です: ${ref}` };
    }
    if (!knownRefs.has(ref)) {
      return {
        ok: false,
        reason: `見つからないセッションです（list_sessionsで確認してください）: ${ref}`,
      };
    }
  }
  const roundLimit = args.roundLimit ?? settings.maxRounds;
  if (roundLimit < 1 || roundLimit > settings.maxRounds) {
    return { ok: false, reason: `roundLimitは1〜${settings.maxRounds}で指定してください` };
  }
  return {
    ok: true,
    participants: args.participants.map((p) => ({ ref: p.to, share: p.share })),
    chair: args.chair,
    roundLimit,
  };
}

function describeRef(ref: string, windowId: string): string {
  const parsed = parseSessionTarget(ref);
  if (parsed?.kind !== 'session') return ref;
  const where = parsed.target.windowId === windowId ? 'このウィンドウ' : '別ウィンドウ';
  return `${parsed.target.provider}（${where}）`;
}

export function consentDetail(
  validated: Extract<Validation, { ok: true }>,
  settings: DiscussionSettings,
  windowId: string,
  titles: (ref: string) => string,
): string {
  const max = validated.roundLimit * (validated.participants.length + 1);
  const label = (ref: string): string => `${describeRef(ref, windowId)} ${titles(ref)}`.trim();
  return [
    `進行役: ${label(validated.chair)}`,
    ...validated.participants.map((p, index) => {
      const scope =
        p.share === 'statements' ? '他の参加者の発言も共有' : '進行役の要約と論点表のみ共有';
      return `参加者${index + 1}: ${label(p.ref)} — ${scope}`;
    }),
    `周回上限: ${validated.roundLimit}周`,
    `最大送信数: ${max}件（各会話へ議題と発言を一時質問として送ります。本流の会話には残りません）`,
    `1発言の待ち時間: ${settings.timeoutSeconds}秒`,
  ].join('\n');
}

/**
 * 議論の口を作る。返す関数は`tools/list`のたびに呼ばれ、設定が無効なら`undefined`を返して
 * ツールを見せない。結果はウィンドウ内のメモリにだけ置き、呼び出し元のセッションだけが読める。
 */
export function createDiscussionPortProvider(
  deps: DiscussionHostDeps,
): () => DiscussionPort | undefined {
  const store = new Map<string, StoredDiscussion>();
  let running = false;

  const remember = (id: string, entry: StoredDiscussion): void => {
    store.set(id, entry);
    for (const [key, value] of store) {
      if (store.size <= DISCUSSION_STORE_LIMIT) break;
      if (value.result !== undefined) store.delete(key);
    }
  };

  const port: DiscussionPort = {
    async start(callerRef, args): Promise<DiscussStartResult> {
      const settings = readDiscussionSettings();
      if (settings === undefined) {
        return { accepted: false, reason: '議論の機能が無効です（agent.discussion.enabled）' };
      }
      if (running) {
        return { accepted: false, reason: '別の議論が進行中です。終わってから始めてください' };
      }
      const sessions = deps.bridge()?.listSessions() ?? [];
      const known = new Set(sessions.map((s) => s.ref));
      const validated = validateDiscussion(args, settings, known);
      if (!validated.ok) return { accepted: false, reason: validated.reason };
      const titleOf = (ref: string): string => sessions.find((s) => s.ref === ref)?.title ?? '';
      const topic = sanitize(args.topic);
      const max = validated.roundLimit * (validated.participants.length + 1);
      running = true;
      try {
        const answer = await vscode.window.showWarningMessage(
          `AIセッション ${validated.participants.length}件の議論を始めますか。`,
          {
            modal: true,
            detail: `議題: ${topic.slice(0, 200)}\n\n${consentDetail(validated, settings, deps.windowId, titleOf)}`,
          },
          '開始する',
        );
        if (answer !== '開始する') {
          running = false;
          return { accepted: false, reason: '利用者が議論の開始を許可しませんでした' };
        }
      } catch (error) {
        running = false;
        throw error;
      }
      const discussionId = randomUUID().slice(0, 8);
      remember(discussionId, { caller: callerRef });
      const input: DiscussionInput = {
        discussionId,
        topic,
        participants: validated.participants,
        chair: validated.chair,
        roundLimit: validated.roundLimit,
        mask: sanitize,
      };
      void runInBackground(input, settings, discussionId);
      return {
        accepted: true,
        discussionId,
        reason: `議論を開始しました（最大${max}件を送信）。discuss_resultで記録を読んでください`,
      };
    },
    result(callerRef, discussionId): DiscussResultToolResult {
      const entry = store.get(discussionId);
      if (entry === undefined || entry.caller !== callerRef) {
        return { status: 'unknown', reason: '該当する議論がありません' };
      }
      if (entry.result === undefined || entry.record === undefined) {
        return { status: 'running', reason: '議論は進行中です。間を置いて読み直してください' };
      }
      return { status: 'done', outcome: entry.result.outcome, record: entry.record };
    },
  };

  async function runInBackground(
    input: DiscussionInput,
    settings: DiscussionSettings,
    discussionId: string,
  ): Promise<void> {
    const controller = new AbortController();
    const ask = createDiscussionAsk(deps, settings.timeoutSeconds);
    try {
      const result = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `議論 ${discussionId}`,
          cancellable: true,
        },
        async (progress, token) => {
          token.onCancellationRequested(() => controller.abort());
          return runDiscussion(
            {
              ...input,
              onProgress: (p) =>
                progress.report({
                  message: `第${p.round}/${p.roundLimit}周 送信${p.sends.used}/${p.sends.max}`,
                }),
            },
            ask,
            controller.signal,
          );
        },
      );
      const record = renderDiscussionRecord(result);
      const entry = store.get(discussionId);
      if (entry !== undefined) remember(discussionId, { ...entry, result, record });
      deps.log.info(`議論 ${discussionId} が終わりました（${result.outcome}）`);
      try {
        const document = await vscode.workspace.openTextDocument({
          language: 'markdown',
          content: record,
        });
        await vscode.window.showTextDocument(document, { preview: false });
      } catch (error) {
        deps.log.warn(
          `議論の記録を開けませんでした: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.log.warn(`議論 ${discussionId} が失敗しました: ${message}`);
      const entry = store.get(discussionId);
      if (entry !== undefined) {
        const failed: DiscussionResult = {
          discussionId,
          topic: input.topic,
          chair: input.chair,
          participants: [...input.participants],
          roundLimit: input.roundLimit,
          outcome: 'failed',
          statements: [],
          agreements: [],
          dissents: [],
          openQuestions: [],
          departures: [],
          sends: { used: 0, max: input.roundLimit * (input.participants.length + 1) },
          summary: '',
        };
        remember(discussionId, {
          ...entry,
          result: failed,
          record: `${renderDiscussionRecord(failed)}\n\n実行中にエラー: ${sanitize(message)}\n`,
        });
      }
    } finally {
      running = false;
    }
  }

  return () => (readDiscussionSettings() === undefined ? undefined : port);
}
