import { sameRequirement } from './taskRequirements';
import { digestLedger } from '../secondOpinion/ledger';
import { fetchPullRequestStatus } from './forge';
import {
  detectRoadmapForgeHost,
  findRoadmapPullRequest,
  type RoadmapRunForgePorts,
} from './roadmapRunForge';
import { fetchMergeEvidence, type MergeEvidence, type MergeRepository } from './taskMergeEvidence';
import { mergeRetention, RETENTION_APPROVAL_REQUIRED } from './taskMergeRetention';
import type { OrchestratedTask, StageOutput } from './taskRunState';

/**
 * オーケストレータモード（Issue #1505）の工程の完了を、Controllerが観測した事実で確かめる。
 * 工程セッションの報告は「終わった」という申告にすぎないので、forgeのIssue・PRとgitの
 * ブランチを見て完了条件を満たすかを決める。成果（Issue番号・PR）は観測した値を正とする。
 */

export type PullRequestState = 'open' | 'merged' | 'closed' | 'unknown';

/** Issueの状態。Issueが存在しない場合と問い合わせに失敗した場合は、どちらも`unknown`になる。 */
export type IssueState = 'open' | 'closed' | 'unknown';

/** 観測に使う外部の口。`undefined`は「確かめられなかった」を表す。 */
export interface StageObservationPorts {
  fetchIssueTitle(
    repoRoot: string,
    issueNumber: number,
    repository?: MergeRepository,
  ): Promise<string | undefined>;
  fetchIssueState(
    repoRoot: string,
    issueNumber: number,
    repository?: MergeRepository,
  ): Promise<IssueState>;
  fetchMergeEvidence?(repoRoot: string, task: OrchestratedTask): Promise<MergeEvidence>;
  findPullRequest(
    repoRoot: string,
    branch: string,
  ): Promise<{ number: number; url: string } | undefined>;
  fetchPullRequestState(repoRoot: string, pullRequestNumber: number): Promise<PullRequestState>;
  /** リモートのブランチの先頭のcommit。ブランチが無ければ`null`、確かめられなければ`undefined`。 */
  remoteBranchHead(repoRoot: string, branch: string): Promise<string | null | undefined>;
  /** worktreeの`HEAD`のcommit。 */
  localHead(worktreePath: string): Promise<string | undefined>;
}

export type StageObservation = { ok: true; output: StageOutput } | { ok: false; reason: string };

const ACCEPTANCE_HEADING = /^#{1,6}\s*受入基準/mu;

/**
 * review工程の報告で、`reviewPassed`の申告と台帳（`reviewSummary`）の食い違いを調べる（Issue #2247）。
 * 食い違うのは、`reviewPassed`が真なのに、読めた台帳に未実測の本来の場面が残るときだけ。
 * 台帳を読めない報告・`reviewPassed`が偽の報告・review以外の工程は食い違いとしない。
 * 戻り値の`text`は固定の文と件数だけで、台帳の本文（外部由来）は入れない。LLMは呼ばない。
 */
export type ReviewLedgerMismatch =
  { ok: true } | { ok: false; unsettledSceneCount: number; text: string };

export function checkReviewAgainstLedger(reported: StageOutput): ReviewLedgerMismatch {
  if (reported.stage !== 'review' || !reported.review.passed) {
    return { ok: true };
  }
  const digest = digestLedger(reported.review.summary);
  if (digest === undefined || digest.unsettledSceneCount === 0) {
    return { ok: true };
  }
  const count = digest.unsettledSceneCount;
  return {
    ok: false,
    unsettledSceneCount: count,
    text:
      `reviewPassedをtrueで報告しましたが、reviewSummaryの台帳に未実測の本来の場面が${String(count)}件残っています。` +
      '次のどちらかで報告し直す。' +
      '(1) 本来の場面を実測し、reviewSummaryの台帳を実測の結果へ直してから報告し直す。' +
      '(2) 実測できないなら、その理由を台帳の根拠に書き、reviewPassedをfalseにして報告し直す。',
  };
}

/**
 * 報告された成果と観測した事実を突き合わせ、完了条件を満たせば確定する成果を返す。
 * `repoRoot`はメインのworking tree（forgeとリモートの問い合わせに使う）。
 */
export async function observeStageCompletion(
  ports: StageObservationPorts,
  repoRoot: string,
  task: OrchestratedTask,
  reported: StageOutput,
  runId: string,
): Promise<StageObservation> {
  const fail = (reason: string): StageObservation => ({ ok: false, reason });
  if (reported.stage === 'implement' || reported.stage === 'review') {
    const refs = task.stages[reported.stage].attempts.at(-1)?.requirementRefs ?? [];
    if (
      reported.requirementResults?.some((row) => !refs.some((ref) => sameRequirement(ref, row)))
    ) {
      return fail('要件IDまたは版がこの工程の開始時点の受入基準と一致しない');
    }
  }
  switch (reported.stage) {
    case 'issuePlan': {
      const { title, body } = reported.issueDraft;
      if (title.trim() === '' || body.trim() === '') {
        return fail('Issueのタイトルか本文が空');
      }
      if (!ACCEPTANCE_HEADING.test(body)) {
        return fail('Issueの本文に「受入基準」の節が無い');
      }
      return { ok: true, output: reported };
    }
    case 'issueCreate': {
      const title = await ports.fetchIssueTitle(
        repoRoot,
        reported.issueNumber,
        task.issueDraft?.repository,
      );
      if (title === undefined) {
        return fail(`Issue #${String(reported.issueNumber)}がforgeに見つからない`);
      }
      const expected = task.issueDraft?.title.trim();
      if (expected !== undefined && title.trim() !== expected) {
        return fail(
          `Issue #${String(reported.issueNumber)}のタイトルが前の工程の下書きと一致しない`,
        );
      }
      return { ok: true, output: reported };
    }
    case 'implement': {
      if (task.branch === undefined) {
        return fail('タスクのブランチが記録されていない');
      }
      const pr = await ports.findPullRequest(repoRoot, task.branch);
      if (pr === undefined) {
        return fail(`ブランチ ${task.branch} のPRが見つからない`);
      }
      const state = await ports.fetchPullRequestState(repoRoot, pr.number);
      if (state !== 'open') {
        return fail(`PR #${String(pr.number)}がopenでない（${state}）`);
      }
      if (reported.changeRef !== undefined) {
        if (reported.pullRequest.number !== pr.number) {
          return fail('検証対象のPR番号とブランチのPR番号が一致しない');
        }
        if (!task.worktreePath) return fail('タスクのworktreeが記録されていない');
        const [remote, local] = await Promise.all([
          ports.remoteBranchHead(repoRoot, task.branch),
          ports.localHead(task.worktreePath),
        ]);
        if (reported.changeRef !== remote || reported.changeRef !== local) {
          return fail('検証対象のchangeRefとローカル・push済みのブランチの先頭が一致しない');
        }
      }
      return { ok: true, output: { ...reported, pullRequest: pr } };
    }
    case 'review': {
      if (
        task.pullRequest === undefined ||
        task.branch === undefined ||
        task.worktreePath === undefined
      ) {
        return fail('タスクのPRかブランチが記録されていない');
      }
      const state = await ports.fetchPullRequestState(repoRoot, task.pullRequest.number);
      if (state !== 'open') {
        return fail(`PR #${String(task.pullRequest.number)}がopenでない（${state}）`);
      }
      const [remote, local] = await Promise.all([
        ports.remoteBranchHead(repoRoot, task.branch),
        ports.localHead(task.worktreePath),
      ]);
      if (remote === undefined || remote === null || local === undefined || remote !== local) {
        return fail(`ブランチ ${task.branch} の先頭がpushされていない`);
      }
      if (reported.changeRef !== undefined && reported.changeRef !== remote) {
        return fail('検証対象のchangeRefとpush済みのブランチの先頭が一致しない');
      }
      // レビューで同じSHAの実装結果を引き継ぐ場合も、PRの対応を確かめる。
      if (
        reported.changeRef !== undefined ||
        task.stages.implement.attempts.at(-1)?.requirementReport !== undefined
      ) {
        const pr = await ports.findPullRequest(repoRoot, task.branch);
        if (pr?.number !== task.pullRequest.number) {
          return fail('検証対象のPR番号とブランチのPR番号が一致しない');
        }
      }
      return { ok: true, output: { ...reported, changeRef: remote } };
    }
    case 'mergeCleanup': {
      if (mergeRetention(runId, task) !== 'default') {
        const problem = await retainedMergeProblem(ports, repoRoot, runId, task);
        return problem === undefined ? { ok: true, output: reported } : fail(problem);
      }
      if (task.pullRequest === undefined || task.branch === undefined) {
        return fail('タスクのPRかブランチが記録されていない');
      }
      const state = await ports.fetchPullRequestState(repoRoot, task.pullRequest.number);
      if (state !== 'merged') {
        return fail(`PR #${String(task.pullRequest.number)}がmergeされていない（${state}）`);
      }
      const remote = await ports.remoteBranchHead(repoRoot, task.branch);
      if (remote !== null) {
        return fail(
          remote === undefined
            ? `リモートブランチ ${task.branch} の有無を確かめられない`
            : `リモートブランチ ${task.branch} が残っている`,
        );
      }
      return { ok: true, output: reported };
    }
  }
}

export async function retainedMergeProblem(
  ports: Pick<StageObservationPorts, 'fetchIssueState' | 'fetchMergeEvidence'>,
  root: string,
  runId: string,
  task: OrchestratedTask,
): Promise<string | undefined> {
  if (mergeRetention(runId, task) !== 'retain') {
    return RETENTION_APPROVAL_REQUIRED;
  }
  try {
    const evidence = await ports.fetchMergeEvidence?.(root, task);
    if (evidence === undefined || task.issueNumber === undefined) {
      return 'PRと関連Issueのマージ完了を観測できない';
    }
    if (!evidence.ok) {
      return evidence.reason;
    }
    const issue = await ports.fetchIssueState(root, task.issueNumber, evidence.repository);
    return issue === 'closed'
      ? undefined
      : `Issue #${String(task.issueNumber)}のクローズを確認できない（${issue}）`;
  } catch {
    return 'PRまたはIssueの状態を取得できない';
  }
}

/**
 * `gh issue view --json title,state`と`glab api projects/:id/issues/<n>`の出力を読む。
 * どちらも`title`と`state`を持つ（ghは`OPEN`／`CLOSED`、glabは`opened`／`closed`）。
 */
function parseIssueView(stdout: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function toIssueState(value: unknown): IssueState {
  if (typeof value !== 'string') {
    return 'unknown';
  }
  const state = value.toLowerCase();
  if (state === 'open' || state === 'opened') {
    return 'open';
  }
  return state === 'closed' ? 'closed' : 'unknown';
}

/** forgeからIssueを1件取る。取れなければ`undefined`。 */
async function viewIssue(
  ports: RoadmapRunForgePorts,
  repoRoot: string,
  issueNumber: number,
  repository?: MergeRepository,
): Promise<Record<string, unknown> | undefined> {
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
    return undefined;
  }
  const host = repository?.forge ?? (await detectRoadmapForgeHost(ports, repoRoot));
  if (host === undefined) {
    return undefined;
  }
  const result =
    host === 'github'
      ? await ports.cli.run(
          'gh',
          [
            'issue',
            'view',
            String(issueNumber),
            '--json',
            'title,state',
            ...(repository === undefined
              ? []
              : ['--repo', `${repository.host}/${repository.path}`]),
          ],
          repoRoot,
        )
      : await ports.cli.run(
          'glab',
          [
            'api',
            ...(repository === undefined ? [] : ['--hostname', repository.host]),
            `projects/${repository === undefined ? ':id' : encodeURIComponent(repository.path)}/issues/${String(issueNumber)}`,
          ],
          repoRoot,
        );
  return result.code === 0 ? parseIssueView(result.stdout) : undefined;
}

/** `git`と`gh`／`glab`で観測の口を作る。 */
export function createStageObservationPorts(ports: RoadmapRunForgePorts): StageObservationPorts {
  return {
    async fetchIssueTitle(repoRoot, issueNumber, repository) {
      const title = (await viewIssue(ports, repoRoot, issueNumber, repository))?.title;
      return typeof title === 'string' ? title : undefined;
    },
    async fetchIssueState(repoRoot, issueNumber, repository) {
      return toIssueState((await viewIssue(ports, repoRoot, issueNumber, repository))?.state);
    },
    fetchMergeEvidence: (repoRoot, task) => fetchMergeEvidence(ports, repoRoot, task),
    findPullRequest: (repoRoot, branch) => findRoadmapPullRequest(ports, repoRoot, branch),
    async fetchPullRequestState(repoRoot, pullRequestNumber) {
      const host = await detectRoadmapForgeHost(ports, repoRoot);
      if (host === undefined) {
        return 'unknown';
      }
      return (await fetchPullRequestStatus(ports.cli, host, repoRoot, pullRequestNumber)).state;
    },
    async remoteBranchHead(repoRoot, branch) {
      const result = await ports.git.run(
        ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`],
        repoRoot,
      );
      if (result.code !== 0) {
        return undefined;
      }
      const sha = result.stdout.trim().split(/\s+/u)[0];
      return sha === undefined || sha === '' ? null : sha;
    },
    async localHead(worktreePath) {
      const result = await ports.git.run(['rev-parse', 'HEAD'], worktreePath);
      const sha = result.stdout.trim();
      return result.code === 0 && /^[0-9a-f]{7,64}$/u.test(sha) ? sha : undefined;
    },
  };
}
