/**
 * 同じ課題の複数案を、別々の作業フォルダーで動かして比べ、選んだ1案を適用する（Issue #2439）。
 *
 * 課題文・基点のcommit・受入の確認コマンドは開始時に固定し、全案で同じにする。会話は普通の会話と
 * して開くので、承認や質問には利用者が答える。案の作業フォルダーと会話は、どの操作でも消さない。
 */

import { randomUUID } from 'node:crypto';
import type { Logger } from '../log';
import type { GitCommandRunner } from '../orchestrator/worktree';
import type { TurnUsageReport } from '../provider/turnUsageReport';
import type { RunVerifyCommandOptions, VerifyCommandResult } from '../verification/commandRunner';
import { maskOutputTail, outcomeForExitCode } from '../verification/record';
import type { SourceIdentity } from '../verification/sourceIdentity';
import {
  MAX_LISTED_FILES,
  type CandidateAntigravitySettings,
  type CandidateChanges,
  type CandidatePreparation,
  type CandidateProvider,
  type CandidateStart,
  type CandidateState,
  type CandidateView,
  type ComparisonView,
} from '../webview/missionControl/candidateProtocol';
import type { McLaunchRequest } from '../webview/missionControl/protocol';
import {
  applyPatch,
  captureCandidate,
  checkPatch,
  readPatchPreview,
  withPatch,
  type CandidateSnapshot,
} from './patch';
import {
  CANDIDATES_KEY,
  loadComparisons,
  MAX_COMPARISONS,
  type CandidateMemento,
  type StoredCandidate,
  type StoredComparison,
  type StoredVerdict,
  type TurnTotal,
} from './store';

/**
 * 会話が動いたところも利用量の記録も見えないまま止まっているときに、終わったとみなすまでの時間。
 * 開いた直後に失敗した会話が、次の案の順番をふさぎ続けないようにする。
 */
export const START_GRACE_MS = 60_000;

/** 開いている会話のうち、案の状態を決めるのに使う分。 */
export interface CandidateSession {
  provider: CandidateProvider;
  threadId: string;
  cwd: string;
  busy: boolean;
  /** 承認か回答を待っている。Antigravityは取れないので`undefined`（分からない）。 */
  needsReply?: boolean | undefined;
  /** 会話の累計の費用（USD）。 */
  costUsd?: number | undefined;
}

/**
 * 共通画面の会話の口から、案の状態を決める分を取り出す。`request`は動いている依頼で、
 * Codex・Claudeは無ければ`undefined`、Antigravityは無ければ空文字になる。
 */
export function candidateSessionOf(endpoint: {
  provider: CandidateProvider;
  threadId: string;
  cwd: string;
  request: string | undefined;
}): CandidateSession {
  const { provider, threadId, cwd, request } = endpoint;
  return {
    provider,
    threadId,
    cwd,
    busy: request !== undefined && request !== '',
    // Antigravityは承認待ちを取れない（実行中として見える）ので、分からないとする
    needsReply: provider === 'antigravity' ? undefined : false,
  };
}

export interface CandidateConfirmation {
  message: string;
  detail: string;
  button: string;
}

export interface CandidateDeps {
  git: GitCommandRunner;
  memento: CandidateMemento;
  sessions(): CandidateSession[];
  createWorktree(
    cwd: string,
    baseCommit: string,
  ): Promise<{ ok: true; cwd: string } | { ok: false; error: string }>;
  launch(
    request: McLaunchRequest,
  ): Promise<{ ok: true; threadId: string } | { ok: false; error: string }>;
  /**
   * Antigravityの案を始める。作った作業フォルダーを記録してから、会話を開く。開いた会話の実パスを
   * `cwd`で返す。
   */
  launchAntigravity(
    request: CandidateAntigravitySettings & { cwd: string; prompt: string },
  ): Promise<{ ok: true; threadId: string; cwd: string } | { ok: false; error: string }>;
  confirm(confirmation: CandidateConfirmation): Promise<boolean>;
  /** 適用先にある、保存していないファイル。 */
  unsaved(root: string): string[];
  capture(cwd: string): Promise<SourceIdentity | undefined>;
  runCommand(options: RunVerifyCommandOptions): Promise<VerifyCommandResult>;
  realpath(target: string): Promise<string>;
  now(): number;
  homeDir?: string | undefined;
  log: Logger;
}

interface Pending {
  token: string;
  comparisonId: string;
  candidateId: string;
  tree: string;
  target: SourceIdentity;
}

const sum = (values: readonly (number | undefined)[]): number | undefined => {
  const known = values.filter((value) => value !== undefined);
  return known.length === 0 ? undefined : known.reduce((total, value) => total + value, 0);
};

const tokensOf = (candidate: StoredCandidate): number | undefined =>
  sum(Object.values(candidate.turns).map((turn) => turn.tokens));

/** 会話の最初のターンは、ターンごとの費用が不明になる。会話の累計があれば、そちらを使う。 */
function costOf({ turns, costs = {} }: StoredCandidate): number | undefined {
  const covered = Object.keys(costs);
  return sum([
    ...Object.values(costs),
    ...Object.entries(turns)
      .filter(([key]) => !covered.some((threadId) => key.startsWith(`${threadId}:`)))
      .map(([, turn]) => turn.costUsd),
  ]);
}

function turnTotal(report: TurnUsageReport): TurnTotal {
  return {
    tokens: sum(
      report.models.map(
        (model) =>
          model.totalTokens ??
          sum([
            model.inputTokens,
            model.cachedInputTokens,
            model.cacheWriteInputTokens,
            model.outputTokens,
          ]),
      ),
    ),
    costUsd: sum(report.models.map((model) => model.costUsd)),
  };
}

const summarize = ({ files }: CandidateSnapshot): CandidateChanges => ({
  count: files.length,
  added: sum(files.map((file) => file.added)) ?? 0,
  deleted: sum(files.map((file) => file.deleted)) ?? 0,
  files: files.slice(0, MAX_LISTED_FILES),
});

const sameTarget = (a: SourceIdentity, b: SourceIdentity): boolean =>
  a.worktreeId === b.worktreeId && a.head === b.head && a.dirtyStateId === b.dirtyStateId;

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class CandidateComparisons {
  private readonly items: StoredComparison[];
  private readonly pumping = new Set<string>();
  private readonly verifying = new Map<string, AbortController>();
  private pending: Pending | undefined;
  private applying = false;
  private disposed = false;

  constructor(private readonly deps: CandidateDeps) {
    this.items = loadComparisons(deps.memento);
  }

  dispose(): void {
    this.disposed = true;
    for (const controller of this.verifying.values()) controller.abort();
  }

  list(): ComparisonView[] {
    const sessions = this.deps.sessions();
    return this.items.map((item) => this.view(item, sessions));
  }

  async start(input: CandidateStart): Promise<string | undefined> {
    if (this.items.length >= MAX_COMPARISONS) {
      throw new Error(`比較は${MAX_COMPARISONS}件までです。終わった比較を一覧から外してください。`);
    }
    const { git } = this.deps;
    const top = await git.run(['rev-parse', '--show-toplevel'], input.cwd);
    const head = await git.run(['rev-parse', '--verify', 'HEAD'], input.cwd);
    if (top.code !== 0 || head.code !== 0) {
      throw new Error('commitのあるgitのリポジトリを選んでください。');
    }
    const root = await this.deps.realpath(top.stdout.trim());
    const base = head.stdout.trim();
    const target = await this.deps.capture(root);
    if (target === undefined) throw new Error('フォルダーの変更状態を確認できませんでした。');
    const confirmed = await this.deps.confirm({
      message: `${input.candidates.length}個の案を作りますか？`,
      detail: [
        `フォルダー: ${root}`,
        `基点: ${base.slice(0, 12)}`,
        `案ごとに作業フォルダーを作り、同じ指示を送ります。同時に動かすのは${input.parallel}個までです。`,
        target.dirtyStateId === 'clean'
          ? ''
          : '未コミットの変更があります。どの案にも含まれません。含めるには、先にcommitしてください。',
      ]
        .filter((line) => line !== '')
        .join('\n'),
      button: '案を作る',
    });
    if (!confirmed) return undefined;
    const comparison: StoredComparison = {
      id: randomUUID(),
      prompt: input.prompt,
      root,
      base,
      createdAt: this.deps.now(),
      parallel: input.parallel,
      tokenLimit: input.tokenLimit,
      command: input.command,
      paused: false,
      candidates: input.candidates.map((spec, index) => ({
        id: String(index + 1),
        spec,
        phase: 'waiting',
        threads: [],
        sawRunning: false,
        turns: {},
      })),
    };
    this.items.unshift(comparison);
    this.save();
    void this.pump(comparison);
    return comparison.id;
  }

  /** 再読み込みで止めていた、待っている案の開始を続ける。 */
  resume(id: string): void {
    const comparison = this.find(id);
    comparison.paused = false;
    this.save();
    void this.pump(comparison);
  }

  /** 会話の状態が変わった。止まった案を記録し、空いた枠で次の案を始める。 */
  observe(): void {
    if (this.disposed || this.items.length === 0) return;
    const sessions = this.deps.sessions();
    let dirty = false;
    for (const comparison of this.items) {
      for (const candidate of comparison.candidates) {
        if (this.observeCandidate(candidate, sessions)) dirty = true;
      }
      void this.pump(comparison);
    }
    if (dirty) this.save();
  }

  recordUsage(report: TurnUsageReport): void {
    const { conversation } = report;
    const sessions = this.deps.sessions();
    const cwd = sessions.find((session) => session.threadId === conversation)?.cwd;
    const candidate = this.items
      .flatMap((item) => item.candidates)
      .find(
        (entry) => entry.threads.includes(conversation) || (cwd !== undefined && entry.cwd === cwd),
      );
    if (candidate === undefined) return;
    candidate.turns = {
      ...candidate.turns,
      [`${conversation}:${report.turnId}`]: turnTotal(report),
    };
    candidate.sawRunning = true;
    this.save();
    this.observe();
  }

  /** 止まっている案の差分を読み直す。読めない案は、前の差分を消して理由を残す。 */
  async inspect(id: string): Promise<void> {
    const comparison = this.find(id);
    const sessions = this.deps.sessions();
    for (const candidate of comparison.candidates) {
      if (candidate.cwd === undefined || this.stateOf(candidate, sessions) !== 'stopped') continue;
      try {
        this.remember(candidate, await this.snapshot(comparison, candidate));
      } catch (error: unknown) {
        candidate.snapshot = undefined;
        this.deps.log.warn(`複数案の比較: 差分を読めませんでした: ${errorText(error)}`);
      }
    }
    this.save();
  }

  /**
   * 止まっている案を1つずつ、共通のコマンドで確かめる。確認が取れたところで返り、実行は`done`で
   * 待つ。案の数だけ時間がかかり、画面の応答待ちに収まらないことがあるため。
   */
  async verify(id: string): Promise<{ started: boolean; done: Promise<void> }> {
    const comparison = this.find(id);
    const { command } = comparison;
    if (command === undefined) throw new Error('受入の確認コマンドが決まっていません。');
    if (this.verifying.has(id)) throw new Error('受入を確認しています。終わるまでお待ちください。');
    const sessions = this.deps.sessions();
    const targets = comparison.candidates.filter(
      (candidate) => this.stateOf(candidate, sessions) === 'stopped',
    );
    if (targets.length === 0) throw new Error('止まっている案がありません。');
    const confirmed = await this.deps.confirm({
      message: `${targets.length}個の案で、受入の確認コマンドを実行しますか？`,
      detail: `${command}\n\n各案の作業フォルダーで、1つずつ実行します。コマンドから呼ばれるスクリプトは、案が書き換えていることがあります。`,
      button: '実行する',
    });
    if (!confirmed) return { started: false, done: Promise.resolve() };
    if (this.verifying.has(id)) throw new Error('受入を確認しています。終わるまでお待ちください。');
    const controller = new AbortController();
    this.verifying.set(id, controller);
    const work = async (): Promise<void> => {
      try {
        for (const candidate of targets) {
          if (controller.signal.aborted) return;
          // 先の案を確かめている間に、会話が再び動いた案は確かめない
          if (this.stateOf(candidate, this.deps.sessions()) !== 'stopped') continue;
          try {
            candidate.verdict = await this.judge(comparison, candidate, command, controller.signal);
          } catch (error: unknown) {
            // 1つの案を確かめられなくても、残りの案は続ける
            const reason = `確認できませんでした: ${errorText(error)}`;
            candidate.verdict = { tree: '', outcome: 'unknown', reason, durationMs: 0, output: '' };
          }
          this.save();
        }
      } finally {
        this.verifying.delete(id);
      }
    };
    return { started: true, done: work() };
  }

  /** 受入の確認を途中で止める。実行中のコマンドも終わらせる。 */
  stopVerify(id: string): void {
    this.verifying.get(id)?.abort();
  }

  /** 適用する内容と、適用先の今の状態を見せる。ここでは何も書かない。 */
  async prepare(id: string, candidateId: string): Promise<CandidatePreparation> {
    const comparison = this.find(id);
    const candidate = this.findCandidate(comparison, candidateId);
    this.pending = undefined;
    const snapshot = await this.readyToApply(comparison, candidate);
    const target = await this.deps.capture(comparison.root);
    if (target === undefined) throw new Error('適用先の状態を確認できませんでした。');
    const { base, root } = comparison;
    const preview = await withPatch(
      { root, base, tree: snapshot.tree },
      this.deps.git,
      async (file) => ({
        ...(await readPatchPreview(file)),
        conflict: await checkPatch(root, file, this.deps.git),
      }),
    );
    const blocked = this.blockReason(comparison, snapshot, preview.conflict);
    const token = randomUUID();
    if (blocked === undefined) {
      this.pending = { token, comparisonId: id, candidateId, tree: snapshot.tree, target };
    }
    return {
      candidateId,
      token,
      diff: preview.diff,
      truncated: preview.truncated,
      changes: summarize(snapshot),
      blocked,
      warnings: this.warnings(comparison, candidate, target),
    };
  }

  /** 見せた内容のまま変わっていなければ、適用先へ当てる。違えば何も書かずに止める。 */
  async apply(id: string, candidateId: string, token: string): Promise<string> {
    const comparison = this.find(id);
    const candidate = this.findCandidate(comparison, candidateId);
    const pending = this.pending;
    if (
      pending === undefined ||
      pending.token !== token ||
      pending.comparisonId !== id ||
      pending.candidateId !== candidateId
    ) {
      throw new Error('適用の準備からやり直してください。');
    }
    if (this.applying) throw new Error('ほかの案を適用しています。');
    this.applying = true;
    // 印は1回だけ使える。失敗したら、もう一度内容を見てからにする
    this.pending = undefined;
    try {
      const warnings = this.warnings(comparison, candidate, pending.target);
      const confirmed = await this.deps.confirm({
        message: `案${candidate.id}を適用しますか？`,
        detail: [
          `適用先: ${comparison.root}`,
          '変更は未コミットのまま入ります。ほかの案の作業フォルダーは残ります。',
          ...warnings,
        ].join('\n'),
        button: '適用する',
      });
      if (!confirmed) return '適用を取りやめました。';
      return await this.applyPending(comparison, candidate, pending);
    } finally {
      this.applying = false;
    }
  }

  /** 一覧から外す。作業フォルダーと会話は残る。 */
  async forget(id: string): Promise<boolean> {
    const comparison = this.find(id);
    if (this.verifying.has(id)) throw new Error('受入を確認しています。終わるまでお待ちください。');
    if (
      comparison.candidates.some((c) => c.phase === 'starting') ||
      (!comparison.paused && comparison.candidates.some((c) => c.phase === 'waiting'))
    ) {
      throw new Error('まだ始まっていない案があります。すべて始まってから外してください。');
    }
    const folders = comparison.candidates.flatMap((candidate) => candidate.cwd ?? []);
    const confirmed = await this.deps.confirm({
      message: 'この比較を一覧から外しますか？',
      detail: ['作業フォルダーと会話は残ります。不要なら自分で消してください。', ...folders].join(
        '\n',
      ),
      button: '一覧から外す',
    });
    const index = this.items.indexOf(comparison);
    if (!confirmed || index === -1) return false;
    this.items.splice(index, 1);
    this.save();
    return true;
  }

  private async applyPending(
    comparison: StoredComparison,
    candidate: StoredCandidate,
    pending: Pending,
  ): Promise<string> {
    const { root, base } = comparison;
    const snapshot = await this.readyToApply(comparison, candidate);
    if (snapshot.tree !== pending.tree) {
      throw new Error('準備の後に、案の内容が変わりました。適用していません。');
    }
    return withPatch({ root, base, tree: snapshot.tree }, this.deps.git, async (file) => {
      const unsaved = this.deps.unsaved(root);
      if (unsaved.length > 0) {
        throw new Error(
          `保存していないファイルがあります。適用していません: ${unsaved.join('、')}`,
        );
      }
      const current = await this.deps.capture(root);
      if (current === undefined || !sameTarget(current, pending.target)) {
        throw new Error('準備の後に、適用先が変わりました。適用していません。');
      }
      const failure = await applyPatch(root, file, this.deps.git);
      if (failure !== undefined) {
        const after = await this.deps.capture(root);
        throw new Error(
          after !== undefined && sameTarget(after, current)
            ? `適用できませんでした。適用先は変わっていません: ${failure}`
            : `適用に失敗しました。一部だけ書かれている可能性があります。適用先の差分を確認してください: ${failure}`,
        );
      }
      candidate.appliedAt = this.deps.now();
      this.save();
      return `案${candidate.id}を適用しました。変更は未コミットです。`;
    });
  }

  private async readyToApply(
    comparison: StoredComparison,
    candidate: StoredCandidate,
  ): Promise<CandidateSnapshot> {
    if (this.stateOf(candidate, this.deps.sessions()) !== 'stopped') {
      throw new Error('この案の会話が止まってから適用してください。');
    }
    if (this.verifying.has(comparison.id)) {
      throw new Error('受入を確認しています。終わってから適用してください。');
    }
    const snapshot = await this.snapshot(comparison, candidate);
    this.remember(candidate, snapshot);
    this.save();
    return snapshot;
  }

  private blockReason(
    comparison: StoredComparison,
    snapshot: CandidateSnapshot,
    conflict: string | undefined,
  ): string | undefined {
    if (snapshot.files.length === 0) return 'この案には変更がありません。';
    if (snapshot.hasSubmodule) {
      return 'サブモジュールか入れ子のリポジトリの変更を含むため、適用できません。';
    }
    const unsaved = this.deps.unsaved(comparison.root);
    if (unsaved.length > 0) {
      return `適用先に保存していないファイルがあります: ${unsaved.join('、')}`;
    }
    return conflict === undefined ? undefined : `適用先の今の内容と合いません。\n${conflict}`;
  }

  private warnings(
    comparison: StoredComparison,
    candidate: StoredCandidate,
    target: SourceIdentity,
  ): string[] {
    const applied = comparison.candidates.filter(
      (other) => other !== candidate && other.appliedAt !== undefined,
    );
    const verdict = this.verdictOf(candidate);
    return [
      target.head === comparison.base
        ? undefined
        : `適用先のHEADが、案を作り始めたとき（${comparison.base.slice(0, 12)}）から変わっています。`,
      target.dirtyStateId === 'clean' ? undefined : '適用先に未コミットの変更があります。',
      this.deps.sessions().some((session) => session.busy && session.cwd === comparison.root)
        ? '適用先のフォルダーで、ほかの会話が動いています。'
        : undefined,
      ...applied.map((other) => `この比較の案${other.id}を、すでに適用しています。`),
      candidate.appliedAt === undefined ? undefined : 'この案は、すでに1度適用しています。',
      verdict === undefined || verdict.stale || verdict.outcome === 'unknown'
        ? '今の内容での受入は確認していません。'
        : verdict.outcome === 'fail'
          ? '受入の確認は不合格です。'
          : undefined,
    ].filter((line) => line !== undefined);
  }

  private async judge(
    comparison: StoredComparison,
    candidate: StoredCandidate,
    command: string,
    signal: AbortSignal,
  ): Promise<StoredVerdict> {
    const before = await this.snapshot(comparison, candidate);
    const result = await this.deps.runCommand({ command, cwd: candidate.cwd ?? '', signal });
    // コマンドが追跡対象を書き換えることもあるので、終わった後の内容で比べ直す
    try {
      this.remember(candidate, await this.snapshot(comparison, candidate));
    } catch (error: unknown) {
      candidate.snapshot = undefined;
      this.deps.log.warn(`複数案の比較: 差分を読めませんでした: ${errorText(error)}`);
    }
    const reason = result.timedOut
      ? '時間切れ'
      : result.aborted
        ? '中断'
        : result.exitCode === undefined
          ? (result.error ?? '実行できませんでした')
          : undefined;
    return {
      tree: before.tree,
      outcome: outcomeForExitCode(result.exitCode),
      reason,
      exitCode: result.exitCode,
      durationMs: result.endedAt.getTime() - result.startedAt.getTime(),
      output: maskOutputTail(result.output, this.deps.homeDir),
    };
  }

  private snapshot(
    comparison: StoredComparison,
    candidate: StoredCandidate,
  ): Promise<CandidateSnapshot> {
    if (candidate.cwd === undefined) throw new Error('案の作業フォルダーがありません。');
    const { root, base } = comparison;
    return captureCandidate({ root, cwd: candidate.cwd, base }, this.deps.git);
  }

  private remember(candidate: StoredCandidate, snapshot: CandidateSnapshot): void {
    candidate.snapshot = { tree: snapshot.tree, changes: summarize(snapshot) };
  }

  private async pump(comparison: StoredComparison): Promise<void> {
    if (this.pumping.has(comparison.id)) return;
    this.pumping.add(comparison.id);
    try {
      for (;;) {
        if (this.disposed || comparison.paused || !this.items.includes(comparison)) return;
        const waiting = comparison.candidates.find((c) => c.phase === 'waiting');
        if (waiting === undefined) return;
        if (this.limitReached(comparison)) {
          for (const candidate of comparison.candidates) {
            if (candidate.phase === 'waiting') candidate.phase = 'skipped';
          }
          this.save();
          return;
        }
        const active = comparison.candidates.filter(
          (c) => c.phase === 'starting' || (c.phase === 'started' && c.settledAt === undefined),
        ).length;
        if (active >= comparison.parallel) return;
        await this.launch(comparison, waiting);
      }
    } finally {
      this.pumping.delete(comparison.id);
    }
  }

  private limitReached({ tokenLimit, candidates }: StoredComparison): boolean {
    return tokenLimit !== undefined && (sum(candidates.map(tokensOf)) ?? 0) >= tokenLimit;
  }

  private async launch(comparison: StoredComparison, candidate: StoredCandidate): Promise<void> {
    candidate.phase = 'starting';
    this.save();
    try {
      const created = await this.deps.createWorktree(comparison.root, comparison.base);
      if (!created.ok) throw new Error(created.error);
      // 会話が開く前に覚える。開いた直後の状態の変化と利用量を、この案のものとして受け取る。
      // Antigravityの会話は実パスで作業フォルダーを報告するので、起動中や起動に失敗したときも
      // 照らし合わせられるよう先に実パスにする（実パスを取れなくても作業フォルダーは覚えておく）
      candidate.cwd = created.cwd;
      if (candidate.spec.provider === 'antigravity') {
        candidate.cwd = await this.deps.realpath(created.cwd);
      }
      candidate.startedAt = this.deps.now();
      this.save();
      if (this.disposed) return;
      const { spec } = candidate;
      let opened: { ok: true; threadId: string } | { ok: false; error: string };
      if (spec.provider === 'antigravity') {
        const result = await this.deps.launchAntigravity({
          ...spec.settings,
          cwd: created.cwd,
          prompt: comparison.prompt,
        });
        // Antigravityは実パスで開くので、会話の作業フォルダーと照らし合わせられるよう合わせる
        if (result.ok) candidate.cwd = result.cwd;
        opened = result;
      } else {
        opened = await this.deps.launch({
          ...spec.settings,
          provider: spec.provider,
          cwd: created.cwd,
          prompt: comparison.prompt,
          worktree: false,
        });
      }
      if (!opened.ok) throw new Error(opened.error);
      if (!candidate.threads.includes(opened.threadId)) {
        candidate.threads = [...candidate.threads, opened.threadId];
      }
      candidate.phase = 'started';
      // 開く処理の間に始まった（すでに終わった）ターンは、次の状態の変化を待つと見落とす
      this.observeCandidate(candidate, this.deps.sessions());
    } catch (error: unknown) {
      // 会話が開いた後の失敗なら、会話は動き続ける。結果を比べて適用できるようにしておく
      this.observeCandidate(candidate, this.deps.sessions());
      candidate.phase = candidate.threads.length > 0 ? 'started' : 'failed';
      candidate.error = errorText(error);
      this.deps.log.warn(`複数案の比較: 案を始められませんでした: ${candidate.error}`);
    }
    this.save();
  }

  /** 変わったら`true`。 */
  private observeCandidate(
    candidate: StoredCandidate,
    sessions: readonly CandidateSession[],
  ): boolean {
    if (candidate.phase !== 'started' && candidate.phase !== 'starting') return false;
    const own = sessions.filter((session) => session.cwd === candidate.cwd);
    const added = own
      .map((session) => session.threadId)
      .filter((threadId) => !candidate.threads.includes(threadId));
    if (added.length > 0) candidate.threads = [...candidate.threads, ...added];
    let changed = added.length > 0;
    for (const { threadId, costUsd } of own) {
      if (costUsd === undefined || candidate.costs?.[threadId] === costUsd) continue;
      candidate.costs = { ...candidate.costs, [threadId]: costUsd };
      changed = true;
    }
    if (own.some((session) => session.busy)) {
      changed ||= !candidate.sawRunning || candidate.settledAt !== undefined;
      candidate.sawRunning = true;
      candidate.settledAt = undefined;
      return changed;
    }
    const elapsed = this.deps.now() - (candidate.startedAt ?? 0);
    if (
      candidate.phase === 'started' &&
      candidate.settledAt === undefined &&
      (candidate.sawRunning || elapsed >= START_GRACE_MS)
    ) {
      candidate.settledAt = this.deps.now();
      return true;
    }
    return changed;
  }

  private stateOf(
    candidate: StoredCandidate,
    sessions: readonly CandidateSession[],
  ): CandidateState {
    if (candidate.phase !== 'started') return candidate.phase;
    const busy = sessions.some((session) => session.cwd === candidate.cwd && session.busy);
    return busy || candidate.settledAt === undefined ? 'running' : 'stopped';
  }

  private verdictOf(candidate: StoredCandidate) {
    const { verdict, snapshot } = candidate;
    if (verdict === undefined) return undefined;
    const { tree, ...rest } = verdict;
    return { ...rest, stale: snapshot?.tree !== tree };
  }

  private view(
    comparison: StoredComparison,
    sessions: readonly CandidateSession[],
  ): ComparisonView {
    const { candidates, ...rest } = comparison;
    return {
      ...rest,
      candidates: candidates.map((candidate): CandidateView => {
        const { spec } = candidate;
        return {
          id: candidate.id,
          label: `案${candidate.id}`,
          provider: spec.provider,
          model: (spec.provider === 'antigravity'
            ? [spec.settings.model, spec.settings.mode]
            : [spec.settings.model, spec.settings.effort]
          )
            .filter(Boolean)
            .join(' / '),
          state: this.stateOf(candidate, sessions),
          // Antigravityは承認待ちを取れない。false（待っていない）と区別して「分からない」にする
          needsReply:
            spec.provider === 'antigravity'
              ? undefined
              : sessions.some((s) => s.cwd === candidate.cwd && s.needsReply === true),
          error: candidate.error,
          cwd: candidate.cwd,
          threadId: candidate.threads.at(-1),
          startedAt: candidate.startedAt,
          stoppedAt: candidate.settledAt,
          tokens: tokensOf(candidate),
          costUsd: costOf(candidate),
          changes: candidate.snapshot?.changes,
          verdict: this.verdictOf(candidate),
          verifying: this.verifying.has(comparison.id),
          appliedAt: candidate.appliedAt,
        };
      }),
    };
  }

  private find(id: string): StoredComparison {
    const found = this.items.find((item) => item.id === id);
    if (found === undefined) throw new Error('この比較は一覧にありません。');
    return found;
  }

  private findCandidate(comparison: StoredComparison, id: string): StoredCandidate {
    const found = comparison.candidates.find((candidate) => candidate.id === id);
    if (found === undefined) throw new Error('この案は比較にありません。');
    return found;
  }

  private save(): void {
    if (this.disposed) return;
    // 保存した値が後の書き換えに引きずられないよう、写しを渡す
    void Promise.resolve(
      this.deps.memento.update(CANDIDATES_KEY, structuredClone(this.items)),
    ).catch((error: unknown) => {
      this.deps.log.warn(`複数案の比較を保存できませんでした: ${errorText(error)}`);
    });
  }
}
