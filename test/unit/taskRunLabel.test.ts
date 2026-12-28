import { describe, expect, it } from 'vitest';
import {
  fitTaskRunTitleInput,
  taskRunLabel,
  validateTaskRunTitleInput,
  type TaskRun,
  type TaskRunRoadmap,
} from '../../src/orchestrator/taskRunState';
import { makeRun } from '../helpers/taskRunFixture';

/** runの表示名と、名前の入力欄の初期値（Issue #2345）。 */

const RUN_ID = '1a2b3c4d-1111-4111-8111-111111111111';
const PREFIX = '#1457 1a2b3c4d';
const ROADMAP_TITLE = '改善のロードマップ';

function proposal(objective: string): NonNullable<TaskRunRoadmap['selection']> {
  return {
    proposal: {
      id: 'p1',
      goal: { objective, completionCriteria: '基準' },
      deferredReason: '理由',
      tasks: [],
    },
  };
}

function roadmapRun(title: string | undefined, roadmap: Partial<TaskRunRoadmap> = {}): TaskRun {
  return {
    ...makeRun([]),
    runId: RUN_ID,
    ...(title === undefined ? {} : { title }),
    roadmap: {
      issueNumber: 1457,
      title: ROADMAP_TITLE,
      snapshot: {
        children: [],
        plan: undefined,
        planSectionHash: undefined,
        readAt: '2026-12-28T00:00:00.000Z',
      },
      ...roadmap,
    },
  };
}

describe('taskRunLabel', () => {
  it('同じロードマップのrunを、題が同じでも短縮IDで区別する', () => {
    const first = roadmapRun(ROADMAP_TITLE);
    const second = { ...first, runId: '9f8e7d6c-2222-4222-8222-222222222222' };

    expect(taskRunLabel(first)).toBe(`${PREFIX} ${ROADMAP_TITLE}`);
    expect(taskRunLabel(second)).toBe(`#1457 9f8e7d6c ${ROADMAP_TITLE}`);
  });

  it('承認した成果を、ロードマップの題より優先する', () => {
    const run = roadmapRun(ROADMAP_TITLE, { scope: [11], selection: proposal('起動を速くする') });

    expect(taskRunLabel(run)).toBe(`${PREFIX} 起動を速くする`);
  });

  it('承認前の提案は出さない', () => {
    const selection = { ...proposal('起動を速くする'), limit: [11] };

    expect(taskRunLabel(roadmapRun(ROADMAP_TITLE, { selection }))).toBe(
      `${PREFIX} ${ROADMAP_TITLE}`,
    );
  });

  it('人が付けた題を、承認した成果より優先する', () => {
    const run = roadmapRun('計測用', { scope: [11], selection: proposal('起動を速くする') });

    expect(taskRunLabel(run)).toBe(`${PREFIX} 計測用`);
  });

  it('名前を空にしたrunは、承認した成果で表示する', () => {
    const run = roadmapRun(undefined, { scope: [11], selection: proposal('起動を速くする') });

    expect(taskRunLabel(run)).toBe(`${PREFIX} 起動を速くする`);
  });

  it('上限を超えて切り詰めた自動の題を、人が付けた題と取り違えない', () => {
    const long = '長'.repeat(100);
    const run = roadmapRun(`${'長'.repeat(80)}…`, {
      title: long,
      scope: [11],
      selection: proposal('起動を速くする'),
    });

    expect(taskRunLabel(run)).toBe(`${PREFIX} 起動を速くする`);
  });

  it('入力欄の初期値のまま確定した上限超えの題を、人が付けた題と取り違えない', () => {
    // 入力欄の初期値は、省略記号を含めて80文字に収まる
    const run = roadmapRun(`${'長'.repeat(79)}…`, {
      title: '長'.repeat(100),
      scope: [11],
      selection: proposal('起動を速くする'),
    });

    expect(taskRunLabel(run)).toBe(`${PREFIX} 起動を速くする`);
  });

  it('名前が何も無ければ、番号と短縮IDだけにする', () => {
    expect(taskRunLabel(roadmapRun(undefined, { title: ' ' }))).toBe(PREFIX);
  });

  it('提案の無い古いrunと、goalの壊れたrunは、ロードマップの題で表示する', () => {
    const broken = { proposal: { id: 'p1', deferredReason: '理由', tasks: [] } };

    expect(taskRunLabel(roadmapRun(ROADMAP_TITLE, { scope: [11] }))).toBe(
      `${PREFIX} ${ROADMAP_TITLE}`,
    );
    expect(
      taskRunLabel(
        roadmapRun(ROADMAP_TITLE, {
          scope: [11],
          selection: broken as unknown as NonNullable<TaskRunRoadmap['selection']>,
        }),
      ),
    ).toBe(`${PREFIX} ${ROADMAP_TITLE}`);
  });

  it('外部由来の文の認証情報は、切り詰める前に伏せる', () => {
    const credential = `ghp_${'a1B2'.repeat(9)}`;
    const text = `${'長'.repeat(60)} ${credential}`;

    const approved = taskRunLabel(
      roadmapRun(ROADMAP_TITLE, { scope: [11], selection: proposal(text) }),
    );
    const titled = taskRunLabel(roadmapRun(undefined, { title: text }));

    // 開始時は、ロードマップの題がrunの題にも入る
    const automatic = taskRunLabel(roadmapRun(text, { title: text }));

    for (const label of [approved, titled, automatic]) {
      expect(label).toContain('<MASKED>');
      expect(label).not.toContain('ghp_');
    }
  });

  it('通知でリンクになる書き方を切る', () => {
    const run = roadmapRun(ROADMAP_TITLE, {
      scope: [11],
      selection: proposal('[確認](command:workbench.action.quit)'),
    });

    expect(taskRunLabel(run)).not.toContain('](');
    expect(taskRunLabel(run)).toContain('[確認]');
  });

  it('自由な指示のrunは、題か開始時刻とCLIで表示する', () => {
    const run: TaskRun = {
      ...makeRun([]),
      engine: 'claude',
      startedAt: '2026-12-28T01:23:45.000Z',
    };

    expect(taskRunLabel({ ...run, title: '自由な作業' })).toBe('自由な作業');
    expect(taskRunLabel(run)).toBe('2026-12-28 01:23 Claude');
  });
});

describe('fitTaskRunTitleInput', () => {
  it('上限を超える文を、省略記号を含めて入力欄が受け付ける長さに収める', () => {
    const fitted = fitTaskRunTitleInput('長'.repeat(81));

    expect(fitted).toBe(`${'長'.repeat(79)}…`);
    expect(validateTaskRunTitleInput(fitted)).toBeUndefined();
  });

  it('上限ちょうどの文は切らない', () => {
    const text = '長'.repeat(80);

    expect(fitTaskRunTitleInput(text)).toBe(text);
  });
});
