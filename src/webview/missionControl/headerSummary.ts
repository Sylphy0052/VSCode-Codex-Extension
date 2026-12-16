import type { McPendingItem, McPendingKind, McRepo, McRun, McSession } from './protocol';

/**
 * ヘッダーの要約（Issue #2518）。新しい取得経路を作らず、既存のsnapshotだけから、全プロジェクトの
 * 要対応・実行中のRun・Gitの未commit数を集める。取得できない区画は空にせず理由を持たせる。
 */

/** 要対応の区分。承認・質問・送信待ち（引き継ぎ）。 */
export type McAttentionKind = 'approval' | 'question' | 'handoff';

export const ATTENTION_LABELS: Record<McAttentionKind, string> = {
  approval: '承認待ち',
  question: '質問待ち',
  handoff: '送信待ち',
};

const ATTENTION_OF: Record<McPendingKind, McAttentionKind> = {
  unclassified: 'approval',
  toolApproval: 'approval',
  workflowApproval: 'approval',
  askUserQuestion: 'question',
  codexPrompt: 'question',
  taskRunQuestion: 'question',
  handoff: 'handoff',
};

export interface McAttentionGroup {
  repoKey: string;
  repoLabel: string;
  items: { kind: McAttentionKind; item: McPendingItem }[];
}

export interface McRunsSummary {
  /** Runの状態を取得できないときの理由。 */
  unavailable?: string | undefined;
  /** 実行中・人の対応待ちのRun。 */
  active: McRun[];
}

export interface McGitGroup {
  repoKey: string;
  repoLabel: string;
  /** 取得できた作業フォルダーの未commitファイル数の合計。 */
  changed: number;
  /** 未commitの変更がある作業フォルダーのうち、最初の会話。選ぶとそこへ移る。 */
  first: McSession | undefined;
  /** 取得できなかった作業フォルダーの数。 */
  unavailable: number;
}

export interface McGitSummary {
  groups: McGitGroup[];
  changed: number;
  /** 取得できなかった作業フォルダーの数（全プロジェクト）。 */
  unavailable: number;
}

export interface McHeaderSummary {
  attention: McAttentionGroup[];
  attentionTotal: number;
  runs: McRunsSummary;
  git: McGitSummary;
}

/** 取得できない作業フォルダーの理由。配信担当ウィンドウのフォルダー外の会話は取れない。 */
export const GIT_UNAVAILABLE_REASON =
  'このウィンドウで開いていないフォルダーの会話は、未commit数を取得できません';

export const RUNS_UNAVAILABLE_REASON = 'Runの状態を取得できません';

function repoLabelOf(repos: readonly McRepo[], key: string): string {
  return repos.find((repo) => repo.key === key)?.label ?? key;
}

export function buildHeaderSummary(input: {
  sessions: readonly McSession[];
  pending: readonly McPendingItem[];
  runs: readonly McRun[] | undefined;
  repos: readonly McRepo[];
}): McHeaderSummary {
  const attentionByRepo = new Map<string, McAttentionGroup>();
  for (const item of input.pending) {
    const group = attentionByRepo.get(item.repoKey) ?? {
      repoKey: item.repoKey,
      repoLabel: repoLabelOf(input.repos, item.repoKey),
      items: [],
    };
    group.items.push({ kind: ATTENTION_OF[item.kind], item });
    attentionByRepo.set(item.repoKey, group);
  }
  // 古くから待っている項目を先に出す
  const attention = [...attentionByRepo.values()]
    .map((group) => ({
      ...group,
      items: [...group.items].sort((a, b) => a.item.createdAt - b.item.createdAt),
    }))
    .sort((a, b) => a.repoLabel.localeCompare(b.repoLabel));

  const runs: McRunsSummary =
    input.runs === undefined
      ? { unavailable: RUNS_UNAVAILABLE_REASON, active: [] }
      : { active: input.runs.filter((run) => run.state === 'running' || run.state === 'waiting') };

  return {
    attention,
    attentionTotal: input.pending.length,
    runs,
    git: summarizeGit(input.sessions, input.repos),
  };
}

/** 同じ作業フォルダーの会話は同じ数を持つので、作業フォルダーごとに1回だけ数える。 */
function summarizeGit(sessions: readonly McSession[], repos: readonly McRepo[]): McGitSummary {
  const byFolder = new Map<string, McSession[]>();
  for (const session of sessions) {
    const list = byFolder.get(session.cwdFull) ?? [];
    list.push(session);
    byFolder.set(session.cwdFull, list);
  }
  const groups = new Map<string, McGitGroup>();
  for (const list of byFolder.values()) {
    const head = list[0];
    if (head === undefined) continue;
    const group = groups.get(head.repoKey) ?? {
      repoKey: head.repoKey,
      repoLabel: repoLabelOf(repos, head.repoKey),
      changed: 0,
      first: undefined,
      unavailable: 0,
    };
    const counted = list.find((s) => s.gitCounts?.changedCount !== undefined);
    const changed = counted?.gitCounts?.changedCount;
    if (changed === undefined) {
      group.unavailable += 1;
    } else {
      group.changed += changed;
      if (changed > 0 && group.first === undefined) group.first = counted;
    }
    groups.set(head.repoKey, group);
  }
  const list = [...groups.values()].sort((a, b) => a.repoLabel.localeCompare(b.repoLabel));
  return {
    groups: list,
    changed: list.reduce((sum, group) => sum + group.changed, 0),
    unavailable: list.reduce((sum, group) => sum + group.unavailable, 0),
  };
}
