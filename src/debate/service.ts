/**
 * 新しい会話2つによる議論（Issue #2622）の開始から結論の返却まで。MCPツール`start_debate`と
 * 会話の下のボタンの両方がここを通る。画面の操作は{@link DebateUi}に任せ、`vscode`に依存しない。
 */

import { randomUUID } from 'node:crypto';

import { runDiscussion, type DiscussionResult } from '../discussion/engine';
import { DEFAULT_PROMPT_STYLE, type DiscussionPromptStyle } from '../discussion/prompts';
import type { Logger } from '../log';
import type { TaskSessionHost } from '../orchestrator/taskSession';
import type { Provider } from '../orchestrator/workflow';
import { openReadOnlySession } from '../readOnlySession/readOnlySession';
import { whenIdle, type IdlePort, type IdleWait } from '../view/whenIdle';

import { createDebateAskPort, type DebateReplacement } from './askPort';
import {
  applyTier,
  DEBATE_MIN_ROUNDS,
  DEFAULT_DEBATE_PARTICIPANTS,
  describeMember,
  PROVIDER_LABEL,
  substituteMember,
  type DebateMember,
  type DebateSettings,
} from './members';
import { renderDebateRecord } from './record';
import type { DebateRequest, DebateStartResult, DebateTier } from './types';

export const DEBATE_TOPIC_MAX_CHARS = 4000;
export const DEBATE_CONTEXT_MAX_CHARS = 4000;
/** 確認を待つ上限。Codexのツール呼び出しの時間切れ（15分）より短くする。 */
export const DEBATE_CONFIRM_TIMEOUT_MS = 10 * 60 * 1000;
const FAILURE_REASON_MAX_CHARS = 300;

const DEBATE_PROMPT_STYLE: Readonly<DiscussionPromptStyle> = {
  ...DEFAULT_PROMPT_STYLE,
  promptMaxChars: 24_000,
  topicMaxChars: DEBATE_TOPIC_MAX_CHARS,
  statementMaxChars: 6000,
  statementTargetChars: 1500,
  pointMaxChars: 400,
  // 全員が賛成した論点はそのまま「合意した結論」として載るため、問いの形にさせない
  pointRule: '論点は、そのまま結論として読める言い切りの文で書き、疑問形にしないでください。',
  toolRule: 'ファイルの変更はしないでください。作業フォルダーの読み取りとWeb検索は使えます。',
};

/** 議論を始めた会話。 */
export interface DebateOrigin {
  /** 会話を見分ける値。閉じたときに{@link DebateService.originClosed}へ同じ値を渡す。 */
  key: object;
  title: string;
  cwd: string;
  port: IdlePort;
  /** 今は始められない理由。始められるなら`undefined`。 */
  unavailableReason(): string | undefined;
  /** 会話へ1件の発言として送る。 */
  send(text: string): void | Promise<void>;
}

export interface DebateUi {
  /** 承諾されたか。`signal`が中断されたら、答えを待たずに`false`を返してよい。 */
  confirm(detail: string, requester: string, signal: AbortSignal): Promise<boolean>;
  /** ボタンからの入力。やめたら`undefined`。 */
  askTopic(
    initial: string,
    describeTier: (tier: DebateTier) => string,
  ): Promise<{ topic: string; tier: DebateTier } | undefined>;
  withProgress<T>(
    title: string,
    task: (report: (message: string) => void, cancelled: AbortSignal) => Promise<T>,
  ): Promise<T>;
  openDocument(markdown: string): Promise<void>;
  notify(level: 'info' | 'warn', message: string): void;
}

export interface DebateServiceDeps {
  ui: DebateUi;
  log: Logger;
  hosts: Readonly<Record<Provider, TaskSessionHost>>;
  readSettings(): { ok: true; value: DebateSettings } | { ok: false; reason: string };
  /** CLIが見つかるプロバイダー。 */
  usableProviders(): ReadonlySet<Provider>;
  /** `tier`が`deep`のときのモデル。 */
  deepModels: Readonly<Record<Provider, string>>;
  isTrusted(): boolean;
  /** CLIへ送る本文と記録の伏せ字。 */
  mask(text: string): string;
  /** 記録を、データであり指示ではないと示して包む。 */
  wrapRecord(record: string): string;
  confirmTimeoutMs?: number | undefined;
}

interface DebatePlan {
  id: string;
  topic: string;
  context: string | undefined;
  roundLimit: number;
  turnTimeoutMs: number;
  members: ReadonlyMap<string, DebateMember>;
  /** 段を当てはめた、置き換え前の組と既定の組。 */
  configured: readonly DebateMember[];
  tierDefaults: readonly DebateMember[];
  usable: ReadonlySet<Provider>;
  replacements: readonly DebateReplacement[];
}

const REFS = ['participant1', 'participant2'] as const;

function labelOf(ref: string): string {
  const index = REFS.findIndex((known) => known === ref);
  return index < 0 ? '参加者' : `参加者${index + 1}`;
}

/** 進行役は参加者1が兼ね、1周に参加者2人の発言と進行役の整理で3回送る。 */
export function debateMaxSends(roundLimit: number): number {
  return roundLimit * (REFS.length + 1);
}

export class DebateService {
  private phase: 'idle' | 'confirming' | 'running' = 'idle';
  /** 確認中の会話と、確認の打ち切り。 */
  private confirming: { key: object; abort: AbortController } | undefined;
  private running: AbortController | undefined;
  private readonly deliveries = new Map<IdleWait, object>();
  private disposed = false;

  constructor(private readonly deps: DebateServiceDeps) {}

  /** MCPツールからの開始。利用者の承諾を待ち、議論の終わりは待たずに返す。 */
  async startFromTool(origin: DebateOrigin, request: DebateRequest): Promise<DebateStartResult> {
    const prepared = this.prepare(origin, request);
    if (!prepared.ok) return { accepted: false, reason: prepared.reason };
    const plan = prepared.value;
    const abort = new AbortController();
    this.phase = 'confirming';
    this.confirming = { key: origin.key, abort };
    let timedOut = false;
    const timeoutMs = this.deps.confirmTimeoutMs ?? DEBATE_CONFIRM_TIMEOUT_MS;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, timeoutMs);
    let started = false;
    try {
      const accepted = await this.deps.ui.confirm(
        this.consentDetail(origin, plan),
        origin.title,
        abort.signal,
      );
      if (timedOut) {
        return {
          accepted: false,
          reason: `利用者の確認が${Math.round(timeoutMs / 60_000)}分以内に済まなかったため、始めませんでした`,
        };
      }
      if (abort.signal.aborted || this.disposed || !origin.port.isOpen()) {
        return { accepted: false, reason: '確認の間に会話が閉じられたため、始めませんでした' };
      }
      if (!accepted) {
        return { accepted: false, reason: '利用者が断ったため、始めませんでした' };
      }
      started = true;
      this.begin(origin, plan);
      return { accepted: true, debateId: plan.id };
    } finally {
      clearTimeout(timer);
      this.confirming = undefined;
      if (!started) this.phase = 'idle';
    }
  }

  /** ボタンからの開始。議題の確定を承諾とする。 */
  async startFromButton(origin: DebateOrigin, initialTopic: string): Promise<void> {
    // 入力の前に、始められないと分かる理由を出す。議題は入力の後に確かめる
    const preflight = this.prepare(origin, { topic: '（未入力）' });
    if (!preflight.ok) {
      this.deps.ui.notify('warn', preflight.reason);
      return;
    }
    this.phase = 'confirming';
    let plan: DebatePlan | undefined;
    try {
      const input = await this.deps.ui.askTopic(initialTopic, (tier) => this.describeTier(tier));
      if (input === undefined) return;
      this.phase = 'idle';
      const prepared = this.prepare(origin, input);
      if (!prepared.ok) {
        this.deps.ui.notify('warn', prepared.reason);
        return;
      }
      if (!origin.port.isOpen()) {
        this.deps.ui.notify('warn', '入力の間に会話が閉じられたため、議論を始めませんでした');
        return;
      }
      plan = prepared.value;
    } finally {
      this.phase = 'idle';
    }
    this.begin(origin, plan);
  }

  /** 議論を始めた会話が閉じたときに、ビューが呼ぶ。 */
  originClosed(key: object): void {
    if (this.confirming?.key === key) this.confirming.abort.abort();
    for (const [wait, waitingKey] of [...this.deliveries]) {
      if (waitingKey === key) wait.notifyClosed();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.confirming?.abort.abort();
    this.running?.abort();
    for (const wait of this.deliveries.keys()) wait.cancel();
    this.deliveries.clear();
  }

  private prepare(
    origin: DebateOrigin,
    request: DebateRequest,
  ): { ok: true; value: DebatePlan } | { ok: false; reason: string } {
    const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });
    if (this.disposed) return fail('拡張機能が終了処理中です');
    if (!this.deps.isTrusted()) return fail('議論には信頼済みのワークスペースが必要です');
    if (this.phase !== 'idle') {
      return fail('このウィンドウで別の議論が確認中か進行中です。終わってから始めてください');
    }
    const unavailable = origin.unavailableReason();
    if (unavailable !== undefined) return fail(unavailable);
    const topic = request.topic.trim();
    if (topic === '') return fail('議題を指定してください');
    if (topic.length > DEBATE_TOPIC_MAX_CHARS) {
      return fail(`議題は${DEBATE_TOPIC_MAX_CHARS}文字以内にしてください`);
    }
    const context = request.context?.trim() ?? '';
    if (context.length > DEBATE_CONTEXT_MAX_CHARS) {
      return fail(`補足は${DEBATE_CONTEXT_MAX_CHARS}文字以内にしてください`);
    }
    const settings = this.deps.readSettings();
    if (!settings.ok) return settings;
    const { participants, maxRounds, turnTimeoutSeconds } = settings.value;
    const roundLimit = request.roundLimit ?? maxRounds;
    if (!Number.isInteger(roundLimit) || roundLimit < DEBATE_MIN_ROUNDS || roundLimit > maxRounds) {
      return fail(`周回の上限は${DEBATE_MIN_ROUNDS}〜${maxRounds}の整数にしてください`);
    }

    const tier = request.tier ?? 'top';
    const configured = applyTier(participants, tier, this.deps.deepModels);
    const tierDefaults = applyTier(DEFAULT_DEBATE_PARTICIPANTS, tier, this.deps.deepModels);
    const usable = this.deps.usableProviders();
    const members = new Map<string, DebateMember>();
    const replacements: DebateReplacement[] = [];
    for (const [index, member] of configured.entries()) {
      const ref = REFS[index];
      if (ref === undefined) continue;
      if (usable.has(member.provider)) {
        members.set(ref, member);
        continue;
      }
      const next = substituteMember(member, configured, tierDefaults, usable);
      if (next === undefined) {
        return fail('Claude CodeとCodexのどちらのCLIも見つからないため、始められません');
      }
      members.set(ref, next);
      replacements.push({
        ref,
        from: member,
        to: next,
        reason: `${PROVIDER_LABEL[member.provider]}のCLIが見つからない`,
      });
    }
    return {
      ok: true,
      value: {
        id: `debate-${randomUUID().slice(0, 8)}`,
        topic: this.deps.mask(topic),
        context: context === '' ? undefined : this.deps.mask(context),
        roundLimit,
        turnTimeoutMs: turnTimeoutSeconds * 1000,
        members,
        configured,
        tierDefaults,
        usable,
        replacements,
      },
    };
  }

  private describeTier(tier: DebateTier): string {
    const settings = this.deps.readSettings();
    if (!settings.ok) return settings.reason;
    const { participants, maxRounds } = settings.value;
    const members = applyTier(participants, tier, this.deps.deepModels).map(describeMember);
    return `${members.join(' と ')}、最大${debateMaxSends(maxRounds)}回送信`;
  }

  private consentDetail(origin: DebateOrigin, plan: DebatePlan): string {
    return [
      `議題:\n${plan.topic}`,
      ...(plan.context === undefined ? [] : [`補足:\n${plan.context}`]),
      [...plan.members]
        .map(([ref, member]) => `${labelOf(ref)}: ${describeMember(member)}`)
        .join('\n'),
      [
        `最大の送信数: ${debateMaxSends(plan.roundLimit)}回（${plan.roundLimit}周）`,
        `作業フォルダー: ${origin.cwd}`,
        '新しい会話を2つ開きます。参加者はファイルを変更できず、読み取りとWeb検索を使えます。',
      ].join('\n'),
    ].join('\n\n');
  }

  /** 議論を始める。終わりは待たない。 */
  private begin(origin: DebateOrigin, plan: DebatePlan): void {
    this.phase = 'running';
    void this.run(origin, plan)
      .catch((error: unknown) => {
        const reason = this.describeFailure(error instanceof Error ? error.message : String(error));
        this.deps.log.error(`議論 ${plan.id} が失敗しました: ${reason}`);
        this.deps.ui.notify('warn', `議論を続けられませんでした: ${reason}`);
        if (this.disposed) return;
        // 結論を待っている元の会話へも、終わったことを伝える
        this.deliver(
          origin,
          `# 議論の記録 ${plan.id}\n\n議題: ${plan.topic}\n\n想定外の失敗で終わり、結論は出ていない: ${reason}`,
          plan.id,
        );
      })
      .finally(() => {
        this.running = undefined;
        this.phase = 'idle';
      });
  }

  private async run(origin: DebateOrigin, plan: DebatePlan): Promise<void> {
    const abort = new AbortController();
    this.running = abort;
    const port = createDebateAskPort({
      members: plan.members,
      usable: plan.usable,
      timeoutMs: plan.turnTimeoutMs,
      open: (ref, member) =>
        openReadOnlySession(
          this.deps.hosts[member.provider],
          {
            ...member,
            cwd: origin.cwd,
            title: `議論 ${labelOf(ref)} ${PROVIDER_LABEL[member.provider]}`,
            openTab: true,
          },
          this.deps.log,
        ),
      substitute: (member, usable) =>
        substituteMember(member, plan.configured, plan.tierDefaults, usable),
      describeFailure: (reason) => this.describeFailure(reason),
    });
    this.deps.log.info(`議論 ${plan.id} を始めます（上限${plan.roundLimit}周）`);
    const result: DiscussionResult = await this.deps.ui.withProgress(
      '2つの会話で議論しています',
      async (report, cancelled) => {
        const stop = (): void => abort.abort();
        if (cancelled.aborted) stop();
        cancelled.addEventListener('abort', stop, { once: true });
        try {
          return await runDiscussion(
            {
              discussionId: plan.id,
              topic: plan.topic,
              context: plan.context,
              participants: REFS.map((ref) => ({ ref, share: 'statements' as const })),
              chair: REFS[0],
              roundLimit: plan.roundLimit,
              // 1周目は論点の表がまだ無く、賛否を数えられない
              minRounds: DEBATE_MIN_ROUNDS,
              style: DEBATE_PROMPT_STYLE,
              mask: (text) => this.deps.mask(text),
              onProgress: (p) =>
                report(
                  `第${p.round}/${p.roundLimit}周 ${labelOf(p.asking)}の答えを待っています（送信${p.sends.used + 1}/${p.sends.max}）`,
                ),
            },
            port,
            abort.signal,
          );
        } finally {
          cancelled.removeEventListener('abort', stop);
        }
      },
    );
    this.deps.log.info(`議論 ${plan.id} が終わりました（${result.outcome}）`);
    if (this.disposed) {
      this.deps.log.warn(`議論 ${plan.id} の記録は、拡張機能の終了により届けられませんでした`);
      return;
    }
    this.deliver(
      origin,
      renderDebateRecord({
        result,
        labelOf,
        memberOf: (ref) => port.memberOf(ref),
        replacements: [...plan.replacements, ...port.replacements()],
        deniedCount: port.deniedCount(),
      }),
      plan.id,
    );
  }

  /** 元の会話が待機に戻ったら記録を送る。閉じられていたら文書として開く。 */
  private deliver(origin: DebateOrigin, record: string, id: string): void {
    const openDocument = (): void => {
      this.deps.ui.openDocument(record).catch((error: unknown) => {
        this.deps.log.warn(`議論 ${id} の記録を開けませんでした: ${String(error)}`);
      });
    };
    const wait = whenIdle(origin.port, {
      onClosed: () => {
        this.deliveries.delete(wait);
        openDocument();
      },
      onIdle: () => {
        this.deliveries.delete(wait);
        const text = [
          `この会話から始めた議論（${id}）が終わりました。記録を読み、合意した結論・未決・少数意見を利用者へ短く伝えてください。結論に書かれた作業は、利用者に頼まれるまで始めないでください。`,
          '',
          this.deps.wrapRecord(record),
        ].join('\n');
        Promise.resolve()
          .then(() => origin.send(text))
          .catch((error: unknown) => {
            this.deps.log.warn(`議論 ${id} の記録を会話へ送れませんでした: ${String(error)}`);
            openDocument();
          });
      },
    });
    this.deliveries.set(wait, origin.key);
  }

  private describeFailure(reason: string): string {
    const text = this.deps.mask(reason).replace(/\s+/gu, ' ').trim();
    return text.length > FAILURE_REASON_MAX_CHARS
      ? `${text.slice(0, FAILURE_REASON_MAX_CHARS)}…`
      : text;
  }
}
