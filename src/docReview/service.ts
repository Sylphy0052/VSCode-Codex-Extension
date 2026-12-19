/**
 * 文書レビュー（Issue #2623）の開始から報告の返却まで。観点ごとに新しい会話を1つ開き、1ターンで
 * レビューさせる。画面の操作は{@link DocReviewUi}に任せ、`vscode`に依存しない。
 */

import { randomUUID } from 'node:crypto';

import { AntigravityUnavailableError, NO_COMMAND_NOTE } from '../antigravity/readOnlySession';
import type { Logger } from '../log';
import type { TaskSessionHost } from '../orchestrator/taskSession';
import type { Provider } from '../orchestrator/workflow';
import { openReadOnlySession, type ReadOnlySession } from '../readOnlySession/readOnlySession';
import { whenIdle, type IdlePort, type IdleWait } from '../view/whenIdle';

import {
  DOC_REVIEW_ASPECTS,
  DOC_REVIEW_ASPECT_IDS,
  type DocReviewAspect,
  type DocReviewAspectId,
} from './aspects';
import { buildReviewPrompt } from './prompts';
import { describeAssignment, renderReport, type AspectOutcome } from './report';
import {
  antigravityModelId,
  DOC_REVIEW_PROVIDER_LABEL,
  replaceAssignment,
  resolveAssignments,
  type DocReviewAssignment,
  type DocReviewReplacement,
  type DocReviewSettings,
} from './settings';
import { decideTarget, type DocReviewTarget, type DocReviewTargetInput } from './target';

export const DOC_REVIEW_AUDIENCE_MAX_CHARS = 500;
const FAILURE_REASON_MAX_CHARS = 300;

/** 文書レビューを始めた会話。 */
export interface DocReviewOrigin {
  /** 会話を見分ける値。閉じたときに{@link DocReviewService.originClosed}へ同じ値を渡す。 */
  key: object;
  title: string;
  cwd: string;
  port: IdlePort;
  /** 今は始められない理由。始められるなら`undefined`。 */
  unavailableReason(): string | undefined;
  /** 会話へ1件の発言として送る。 */
  send(text: string): void | Promise<void>;
  /** この会話の直近の応答の本文。無ければ`undefined`。 */
  lastResponse(): string | undefined;
}

/** 観点を選ぶ画面の1行。 */
export interface AspectChoice {
  id: DocReviewAspectId;
  label: string;
  /** 見る点。 */
  focus: string;
  /** 担当の説明。置き換えたときは置き換え後。 */
  assignment: string;
  /** 設定の担当を使えず、置き換えた理由。置き換えていなければ無い。 */
  replacedReason?: string | undefined;
}

export interface DocReviewUi {
  /** 対象を選ばせる。やめたら`undefined`。選べない理由は画面側で知らせて`undefined`を返す。 */
  pickTarget(lastResponse: string | undefined): Promise<DocReviewTargetInput | undefined>;
  /** 観点を選ばせる（最初はすべて選んである）。やめたら`undefined`。 */
  pickAspects(choices: readonly AspectChoice[]): Promise<DocReviewAspectId[] | undefined>;
  /** 想定する読者を1行で聞く。空でもよい。やめたら`undefined`。 */
  askAudience(): Promise<string | undefined>;
  withProgress<T>(
    title: string,
    task: (report: (message: string) => void, cancelled: AbortSignal) => Promise<T>,
  ): Promise<T>;
  openDocument(markdown: string): Promise<void>;
  /** 終わりの通知。`offerSend`なら「会話へ送る」を添え、押されたら`true`を返す。 */
  notifyDone(message: string, offerSend: boolean): Promise<boolean>;
  notify(level: 'info' | 'warn', message: string): void;
}

export interface DocReviewServiceDeps {
  ui: DocReviewUi;
  log: Logger;
  hosts: Readonly<Record<Provider, TaskSessionHost>>;
  readSettings(): { ok: true; value: DocReviewSettings } | { ok: false; reason: string };
  /** CLIが見つかるプロバイダー。 */
  usableProviders(): ReadonlySet<Provider>;
  /** Antigravityを担当にするための口（Issue #2636）。無ければ、ほかのCLIへ置き換える。 */
  antigravity?:
    | {
        /** 使えない理由。使えるなら`undefined`。 */
        findProblem(cwd: string): Promise<string | undefined>;
        openSession(input: {
          cwd: string;
          modelId: string;
          title: string;
        }): Promise<ReadOnlySession>;
      }
    | undefined;
  /** 使えないプロバイダーの置き換え先のモデル。 */
  deepModels: Readonly<Record<Provider, string>>;
  isTrusted(): boolean;
  /** CLIへ送る本文と記録の伏せ字。 */
  mask(text: string): string;
  /** 報告を、データであり指示ではないと示して包む。 */
  wrapRecord(record: string): string;
  now?: (() => number) | undefined;
}

interface ReviewPlan {
  id: string;
  target: DocReviewTarget;
  audience: string;
  aspects: readonly DocReviewAspect[];
  assigned: ReadonlyMap<DocReviewAspectId, DocReviewAssignment>;
  replacements: readonly DocReviewReplacement[];
  maxParallel: number;
  timeoutMs: number;
}

type OpenResult =
  { kind: 'opened'; session: ReadOnlySession } | { kind: 'timeout' } | { kind: 'cancelled' };

/**
 * 会話が開くのを、期限と取消つきで待つ。CLIの起動が固まっても、レビュー全体を止めないため。
 * 待つのをやめた後に開いた会話には、何も送らない。
 */
async function openWithin(
  opening: Promise<ReadOnlySession>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<OpenResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const given = new Promise<OpenResult>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
    onAbort = () => resolve({ kind: 'cancelled' });
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([
      opening.then((session): OpenResult => ({ kind: 'opened', session })),
      given,
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }
}

export class DocReviewService {
  private phase: 'idle' | 'choosing' | 'running' = 'idle';
  private running: AbortController | undefined;
  private readonly deliveries = new Map<IdleWait, object>();
  private disposed = false;

  constructor(private readonly deps: DocReviewServiceDeps) {}

  /** ボタンからの開始。対象・観点・読者の確定を承諾とする。 */
  async startFromButton(origin: DocReviewOrigin): Promise<void> {
    const { ui } = this.deps;
    const preflight = this.preflight(origin);
    if (!preflight.ok) {
      ui.notify('warn', preflight.reason);
      return;
    }
    this.phase = 'choosing';
    let plan: ReviewPlan | undefined;
    try {
      plan = await this.choose(origin);
    } catch (error) {
      const reason = this.describeFailure(error instanceof Error ? error.message : String(error));
      this.deps.log.error(`文書レビューの準備に失敗しました: ${reason}`);
      ui.notify('warn', `文書レビューを始められませんでした: ${reason}`);
      return;
    } finally {
      this.phase = 'idle';
    }
    // 選んでいる間に拡張機能が終了していたら、新しい会話を開かない
    if (plan === undefined || this.disposed) return;
    this.begin(origin, plan);
  }

  /** 文書レビューを始めた会話が閉じたときに、ビューが呼ぶ。 */
  originClosed(key: object): void {
    for (const [wait, waitingKey] of [...this.deliveries]) {
      if (waitingKey === key) wait.notifyClosed();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.running?.abort();
    for (const wait of this.deliveries.keys()) wait.cancel();
    this.deliveries.clear();
  }

  private preflight(
    origin: DocReviewOrigin,
  ): { ok: true; settings: DocReviewSettings } | { ok: false; reason: string } {
    const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });
    if (this.disposed) return fail('拡張機能が終了処理中です');
    if (!this.deps.isTrusted()) return fail('文書レビューには信頼済みのワークスペースが必要です');
    if (this.phase !== 'idle') {
      return fail(
        'このウィンドウで別の文書レビューが準備中か進行中です。終わってから始めてください',
      );
    }
    const unavailable = origin.unavailableReason();
    if (unavailable !== undefined) return fail(unavailable);
    const settings = this.deps.readSettings();
    if (!settings.ok) return fail(settings.reason);
    const all = resolveAssignments(
      DOC_REVIEW_ASPECT_IDS,
      settings.value,
      this.deps.usableProviders(),
      this.deps.deepModels,
    );
    if (all === undefined) {
      return fail('Claude CodeとCodexのどちらのCLIも見つからないため、始められません');
    }
    return { ok: true, settings: settings.value };
  }

  /** 対象・観点・読者を聞いて、実行の計画にする。やめたり始められなければ`undefined`。 */
  private async choose(origin: DocReviewOrigin): Promise<ReviewPlan | undefined> {
    const { ui } = this.deps;
    // 応答がまだ無い会話は空文字を返すので、選択肢に出さない
    const lastResponse = origin.lastResponse();
    const input = await ui.pickTarget(
      lastResponse === undefined || lastResponse.trim() === '' ? undefined : lastResponse,
    );
    if (input === undefined) return undefined;
    const target = decideTarget(input, origin.cwd, (text) => this.deps.mask(text));
    if (!target.ok) {
      ui.notify('warn', target.reason);
      return undefined;
    }

    // 選ぶ間に設定やCLIが変わりうるので、聞く直前に読み直す
    const before = this.preflightSettings();
    if (!before.ok) {
      ui.notify('warn', before.reason);
      return undefined;
    }
    const problemBefore = await this.findAntigravityProblem(before.settings, origin.cwd);
    const choices = DOC_REVIEW_ASPECTS.map((aspect): AspectChoice => {
      const one = resolveAssignments(
        [aspect.id],
        before.settings,
        this.deps.usableProviders(),
        this.deps.deepModels,
        problemBefore,
      );
      const assignment = one?.assigned.get(aspect.id) ?? before.settings.assignments[aspect.id];
      return {
        id: aspect.id,
        label: aspect.label,
        focus: aspect.focus,
        assignment: describeAssignment(assignment),
        replacedReason: one?.replacements[0]?.reason,
      };
    });
    const picked = await ui.pickAspects(choices);
    if (picked === undefined) return undefined;
    if (picked.length === 0) {
      ui.notify('warn', '観点が1つも選ばれていないため、始めませんでした');
      return undefined;
    }
    const audienceInput = await ui.askAudience();
    if (audienceInput === undefined) return undefined;
    const audience = audienceInput.trim();
    if (audience.length > DOC_REVIEW_AUDIENCE_MAX_CHARS) {
      ui.notify('warn', `想定する読者は${DOC_REVIEW_AUDIENCE_MAX_CHARS}文字以内にしてください`);
      return undefined;
    }

    const settings = this.preflightSettings();
    if (!settings.ok) {
      ui.notify('warn', settings.reason);
      return undefined;
    }
    const problem = await this.findAntigravityProblem(settings.settings, origin.cwd);
    if (!origin.port.isOpen()) {
      ui.notify('warn', '入力の間に会話が閉じられたため、文書レビューを始めませんでした');
      return undefined;
    }
    const aspects = DOC_REVIEW_ASPECTS.filter((aspect) => picked.includes(aspect.id));
    const resolved = resolveAssignments(
      aspects.map((aspect) => aspect.id),
      settings.settings,
      this.deps.usableProviders(),
      this.deps.deepModels,
      problem,
    );
    if (resolved === undefined) {
      ui.notify('warn', 'Claude CodeとCodexのどちらのCLIも見つからないため、始められません');
      return undefined;
    }
    return {
      id: `docreview-${randomUUID().slice(0, 8)}`,
      target: target.value,
      audience: this.deps.mask(audience),
      aspects,
      assigned: resolved.assigned,
      replacements: resolved.replacements,
      maxParallel: settings.settings.maxParallel,
      timeoutMs: settings.settings.timeoutSeconds * 1000,
    };
  }

  /** Antigravityを使えない理由。使えるか、担当が1つも無ければ`null`。 */
  private async findAntigravityProblem(
    settings: DocReviewSettings,
    cwd: string,
  ): Promise<string | null> {
    if (!Object.values(settings.assignments).some((a) => a.provider === 'antigravity')) return null;
    const { antigravity } = this.deps;
    if (antigravity === undefined) return 'Antigravityの会話を開けない';
    return (await antigravity.findProblem(cwd)) ?? null;
  }

  private preflightSettings():
    { ok: true; settings: DocReviewSettings } | { ok: false; reason: string } {
    const settings = this.deps.readSettings();
    return settings.ok ? { ok: true, settings: settings.value } : settings;
  }

  /** レビューを始める。終わりは待たない。 */
  private begin(origin: DocReviewOrigin, plan: ReviewPlan): void {
    this.phase = 'running';
    void this.run(origin, plan)
      .catch((error: unknown) => {
        // 進行中の会話を動かしたまま残さない
        this.running?.abort();
        const reason = this.describeFailure(error instanceof Error ? error.message : String(error));
        this.deps.log.error(`文書レビュー ${plan.id} が失敗しました: ${reason}`);
        this.deps.ui.notify('warn', `文書レビューを続けられませんでした: ${reason}`);
      })
      .finally(() => {
        this.running = undefined;
        this.phase = 'idle';
      });
  }

  private async run(origin: DocReviewOrigin, plan: ReviewPlan): Promise<void> {
    const abort = new AbortController();
    this.running = abort;
    const now = this.deps.now ?? Date.now;
    const outcomes: AspectOutcome[] = [];
    const queue = [...plan.aspects];
    const replacements = [...plan.replacements];
    const total = plan.aspects.length;
    this.deps.log.info(
      `文書レビュー ${plan.id} を始めます（${total}観点、同時${plan.maxParallel}）`,
    );
    await this.deps.ui.withProgress('文書をレビューしています', async (report, cancelled) => {
      const stop = (): void => abort.abort();
      if (cancelled.aborted) stop();
      cancelled.addEventListener('abort', stop, { once: true });
      const show = (): void => {
        const finished = outcomes.filter((o) => o.status !== 'cancelled').length;
        report(`終わった観点 ${finished}/${total}（取り消しはこの通知のキャンセル）`);
      };
      show();
      const worker = async (): Promise<void> => {
        for (;;) {
          if (abort.signal.aborted) return;
          const aspect = queue.shift();
          if (aspect === undefined) return;
          outcomes.push(
            await this.reviewOne(origin, plan, aspect, abort.signal, now, (r) =>
              replacements.push(r),
            ),
          );
          show();
        }
      };
      try {
        await Promise.all(
          Array.from({ length: Math.min(plan.maxParallel, total) }, () => worker()),
        );
      } finally {
        cancelled.removeEventListener('abort', stop);
      }
    });
    this.deps.log.info(`文書レビュー ${plan.id} が終わりました`);
    if (this.disposed) {
      this.deps.log.warn(`文書レビュー ${plan.id} の報告は、拡張機能の終了により開けませんでした`);
      return;
    }
    const report = renderReport({
      id: plan.id,
      targetLabel: plan.target.label,
      audience: plan.audience,
      outcomes,
      replacements,
      notStarted: queue,
    });
    await this.deps.ui.openDocument(report).catch((error: unknown) => {
      this.deps.log.warn(`文書レビュー ${plan.id} の報告を開けませんでした: ${String(error)}`);
    });
    void this.offerDelivery(origin, plan, report, outcomes);
  }

  private async reviewOne(
    origin: DocReviewOrigin,
    plan: ReviewPlan,
    aspect: DocReviewAspect,
    signal: AbortSignal,
    now: () => number,
    onReplaced: (replacement: DocReviewReplacement) => void,
  ): Promise<AspectOutcome> {
    let assignment = plan.assigned.get(aspect.id);
    const startedAt = now();
    let denied = 0;
    const outcome = (
      status: AspectOutcome['status'],
      rest: Partial<Pick<AspectOutcome, 'text' | 'reason' | 'totalTokens'>>,
    ): AspectOutcome => ({
      aspect,
      assignment: assignment ?? { provider: 'claude', model: '不明', effort: '不明' },
      status,
      elapsedMs: now() - startedAt,
      deniedCount: denied,
      ...rest,
    });
    if (assignment === undefined) return outcome('failed', { reason: '担当が決まっていない' });
    try {
      const startedAt = Date.now();
      const remaining = (): number => Math.max(1, plan.timeoutMs - (Date.now() - startedAt));
      const open = (to: DocReviewAssignment): Promise<OpenResult> =>
        openWithin(this.openSession(to, aspect, origin.cwd), remaining(), signal);
      let opened: OpenResult;
      try {
        opened = await open(assignment);
      } catch (error) {
        // 依頼を送る前に使えないと分かったときだけ、別の担当へ回す（Issue #2636）
        if (!(error instanceof AntigravityUnavailableError)) throw error;
        const to = replaceAssignment(assignment, this.deps.usableProviders(), this.deps.deepModels);
        if (to === undefined) throw error;
        const reason = this.describeFailure(error.message);
        onReplaced({ aspect: aspect.id, from: assignment, to, reason });
        assignment = to;
        opened = await open(to);
      }
      if (opened.kind === 'cancelled') return outcome('cancelled', { reason: '取り消された' });
      if (opened.kind === 'timeout') {
        return outcome('failed', {
          reason: `期限切れ: ${Math.round(plan.timeoutMs / 1000)}秒以内に会話が開かなかった`,
        });
      }
      const { session } = opened;
      const prompt = buildReviewPrompt({
        aspect,
        target: plan.target,
        audience: plan.audience,
      });
      const result = await session.ask(
        assignment.provider === 'antigravity' ? `${prompt}\n\n${NO_COMMAND_NOTE}` : prompt,
        // 会話を開くのに使った分を引き、1観点の合計を設定の秒数に収める
        { timeoutMs: remaining(), signal },
      );
      denied = session.deniedCount();
      if (result.ok) {
        return outcome('done', { text: result.text, totalTokens: result.totalTokens });
      }
      const reason = this.describeFailure(result.reason);
      if (result.kind === 'cancelled') return outcome('cancelled', { reason });
      return outcome('failed', {
        reason: result.kind === 'timeout' ? `期限切れ: ${reason}` : reason,
      });
    } catch (error) {
      const reason = this.describeFailure(error instanceof Error ? error.message : String(error));
      this.deps.log.warn(`文書レビュー ${plan.id} の${aspect.label}が失敗しました: ${reason}`);
      return outcome('failed', { reason });
    }
  }

  private openSession(
    assignment: DocReviewAssignment,
    aspect: DocReviewAspect,
    cwd: string,
  ): Promise<ReadOnlySession> {
    const title = `文書レビュー ${aspect.label} ${DOC_REVIEW_PROVIDER_LABEL[assignment.provider]}`;
    const { provider, model, effort } = assignment;
    if (provider === 'antigravity') {
      const { antigravity } = this.deps;
      if (antigravity === undefined) {
        return Promise.reject(new AntigravityUnavailableError('Antigravityの会話を開けない'));
      }
      return antigravity.openSession({ cwd, modelId: antigravityModelId(assignment), title });
    }
    return openReadOnlySession(
      this.deps.hosts[provider],
      { provider, model, effort, cwd, title, openTab: true },
      this.deps.log,
    );
  }

  /** 終わりを知らせ、利用者が望めば報告を元の会話へ送る。元の会話が閉じていたら申し出ない。 */
  private async offerDelivery(
    origin: DocReviewOrigin,
    plan: ReviewPlan,
    report: string,
    outcomes: readonly AspectOutcome[],
  ): Promise<void> {
    const done = outcomes.filter((o) => o.status === 'done').length;
    const failed = outcomes.filter((o) => o.status === 'failed').length;
    const message = `文書レビューが終わりました（${plan.aspects.length}観点中${done}観点が完了${failed === 0 ? '' : `、${failed}観点が失敗`}）。報告を開きました`;
    try {
      const send = await this.deps.ui.notifyDone(message, origin.port.isOpen());
      if (send) this.deliver(origin, plan.id, report);
    } catch (error) {
      this.deps.log.warn(`文書レビュー ${plan.id} の通知に失敗しました: ${String(error)}`);
    }
  }

  /** 元の会話が待機に戻ったら報告を送る。 */
  private deliver(origin: DocReviewOrigin, id: string, report: string): void {
    if (this.disposed) return;
    if (!origin.port.isOpen()) {
      this.deps.ui.notify('warn', '会話が閉じられたため、報告を送れませんでした');
      return;
    }
    // 復元しただけの会話は、読み込むまで待機に戻らない。押しても何も起きないように見せない
    if (!origin.port.isIdle()) {
      this.deps.ui.notify(
        'info',
        '元の会話の手が空いたら報告を送ります。まだ読み込まれていない会話は、「会話を読み込む」を押すと送ります',
      );
    }
    const wait = whenIdle(origin.port, {
      onClosed: () => {
        this.deliveries.delete(wait);
        this.deps.ui.notify('warn', '会話が閉じられたため、報告を送れませんでした');
      },
      onIdle: () => {
        this.deliveries.delete(wait);
        const text = [
          `この会話から始めた文書レビュー（${id}）が終わりました。報告を読み、重大度の高い指摘から利用者へ短く伝えてください。指摘に基づく文書の修正は、利用者に頼まれるまで始めないでください。`,
          '',
          this.deps.wrapRecord(report),
        ].join('\n');
        Promise.resolve()
          .then(() => origin.send(text))
          .catch((error: unknown) => {
            this.deps.log.warn(
              `文書レビュー ${id} の報告を会話へ送れませんでした: ${String(error)}`,
            );
            this.deps.ui.notify('warn', '報告を会話へ送れませんでした');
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
