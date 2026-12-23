import { beforeEach, describe, expect, it } from 'vitest';
import { readManifestConfigurationProperties } from '../helpers/manifestConfiguration';
import {
  __resetPermissionFlagWarningForTestOnly,
  __resetPseudoWorktreeExcludeWarningForTestOnly,
  readChatComposerButtonsConfig,
  readChatSendOnConfig,
  readChatTurnSummaryConfig,
  setChatTurnSummaryEnabled,
  readChatLoopEngineeringConfig,
  readGoalEvaluatorConfig,
  setChatLoopEngineeringEnabled,
  readChatLimitAutoResumeEnabled,
  setChatLimitAutoResumeEnabled,
  readAutoHandoffEnabled,
  readAutoHandoffThresholdPercent,
  readAutoHandoffClassifierTimeoutMs,
  DEFAULT_AUTO_HANDOFF_THRESHOLD_PERCENT,
  readClaudeConfig,
  readLocalInferenceEndpoints,
  readLocalInferenceServerConfig,
  readNotificationsConfig,
  readSecondOpinionConfig,
  readWorkflowsConfig,
  normalizeSplitSuggestThreshold,
  normalizeOrchestratorUnresponsiveSec,
  normalizeMaxOrchestratorRespawns,
  readTaskRunEndReviewConfig,
  readWebGptAutoStart,
} from '../../src/config';
import { DEFAULT_DIFF_PRESENTATION_THRESHOLDS } from '../../src/secondOpinion/diffIndex';
import {
  DEFAULT_SPLIT_SUGGEST_FILE_COUNT,
  DEFAULT_SPLIT_SUGGEST_LINE_COUNT,
  DEFAULT_SPLIT_SUGGEST_TURN_COUNT,
  MAX_SPLIT_SUGGEST_THRESHOLD,
} from '../../src/orchestrator/taskSplit';
import { DEFAULT_COMPOSER_BUTTONS } from '../../src/view/composerButtons';
import { DEFAULT_TURN_SUMMARY_INSTRUCTION } from '../../src/view/turnSummary';
import {
  DEFAULT_LOOP_ENGINEERING_CONTINUE_INSTRUCTION,
  DEFAULT_LOOP_ENGINEERING_INITIAL_INSTRUCTION,
} from '../../src/loop/loopEngineering';
import { DEFAULT_MAX_INDETERMINATE } from '../../src/loop/goalLoop';
import { __mock } from '../mocks/vscode';
import { clampAutoApprove } from '../../src/orchestrator/workflow';
import { buildEffectiveTaskConfig } from '../../src/orchestrator/taskConfig';

describe('readWorkflowsConfig（Issue #1105: 権限設定はtrueだけを有効にする）', () => {
  beforeEach(() => {
    __mock.reset();
    __resetPermissionFlagWarningForTestOnly();
  });

  it.each([
    ['文字列 "true"', 'true'],
    ['文字列 "false"', 'false'],
    ['数値 1', 1],
    ['数値 0', 0],
    ['null', null],
    ['オブジェクト', {}],
    ['配列', []],
  ])('%s は真偽値でないので、両方の権限設定をfalseとして読み、通知する', (_label, value) => {
    __mock.setConfig('agent', {
      'workflows.allowAutoApprove': value,
      'workflows.allowClaudeBypassPermissions': value,
    });
    const config = readWorkflowsConfig();
    expect(config.allowAutoApprove).toBe(false);
    expect(config.allowClaudeBypassPermissions).toBe(false);
    expect(__mock.messages.warnings).toHaveLength(2);
    expect(__mock.messages.warnings[0]).toContain('agent.workflows.allowAutoApprove');
    expect(__mock.messages.warnings[1]).toContain('agent.workflows.allowClaudeBypassPermissions');
  });

  it('真偽値のtrueだけを有効にし、通知しない', () => {
    __mock.setConfig('agent', {
      'workflows.allowAutoApprove': true,
      'workflows.allowClaudeBypassPermissions': true,
    });
    const config = readWorkflowsConfig();
    expect(config.allowAutoApprove).toBe(true);
    expect(config.allowClaudeBypassPermissions).toBe(true);
    expect(__mock.messages.warnings).toHaveLength(0);
  });

  it('真偽値のfalseと未設定はfalseで、通知しない', () => {
    __mock.setConfig('agent', { 'workflows.allowAutoApprove': false });
    const config = readWorkflowsConfig();
    expect(config.allowAutoApprove).toBe(false);
    expect(config.allowClaudeBypassPermissions).toBe(false);
    expect(__mock.messages.warnings).toHaveLength(0);
  });

  it('同じキーの型不正は繰り返し通知せず、直してから再び壊すと改めて通知する', () => {
    __mock.setConfig('agent', { 'workflows.allowAutoApprove': 'false' });
    readWorkflowsConfig();
    readWorkflowsConfig();
    expect(__mock.messages.warnings).toHaveLength(1);

    __mock.setConfig('agent', { 'workflows.allowAutoApprove': false });
    readWorkflowsConfig();
    expect(__mock.messages.warnings).toHaveLength(1);

    __mock.setConfig('agent', { 'workflows.allowAutoApprove': 'false' });
    readWorkflowsConfig();
    expect(__mock.messages.warnings).toHaveLength(2);
  });

  it('型不正の値でも、YAMLのautoApprove: trueの抑止が働く', () => {
    __mock.setConfig('agent', { 'workflows.allowAutoApprove': 'false' });
    const result = clampAutoApprove(true, readWorkflowsConfig().allowAutoApprove);
    expect(result.value).toBe(false);
    expect(result.warning).toBeDefined();
  });

  it('型不正の値でも、ClaudeのbypassPermissionsは安全なモードへ読み替えられる', () => {
    __mock.setConfig('agent', { 'workflows.allowClaudeBypassPermissions': 'false' });
    const workflows = readWorkflowsConfig();
    const result = buildEffectiveTaskConfig(
      {
        provider: 'claude',
        model: undefined,
        effort: undefined,
        approvalMode: undefined,
        sandbox: undefined,
        autoApprove: false,
      },
      {
        codexSandbox: 'read-only',
        codexApprovalMode: 'on-request',
        claudePermissionMode: 'bypassPermissions',
        allowAutoApprove: workflows.allowAutoApprove,
        allowClaudeBypassPermissions: workflows.allowClaudeBypassPermissions,
      },
    );
    expect(result.config.approvalMode).toBe('acceptEdits');
  });
});

describe('readWorkflowsConfig（レビュー指摘: warning）', () => {
  beforeEach(() => {
    __mock.reset();
    // lastPseudoWorktreeExcludeWarningはモジュールスコープのため__mock.reset()では
    // リセットされない。放置すると同じ不正値を検証するテスト同士が実行順に依存する
    // （レビュー指摘1）。
    __resetPseudoWorktreeExcludeWarningForTestOnly();
  });

  it('既定値は .agents/workflows', () => {
    expect(readWorkflowsConfig().dir).toBe('.agents/workflows');
  });

  it('通常の相対パスはそのまま使う', () => {
    __mock.setConfig('agent', { 'workflows.dir': 'workflows' });
    expect(readWorkflowsConfig().dir).toBe('workflows');
  });

  it('..を含む値はワークスペース外を候補に混ぜられるため既定値へ落とす', () => {
    __mock.setConfig('agent', { 'workflows.dir': '../../outside' });
    expect(readWorkflowsConfig().dir).toBe('.agents/workflows');
  });

  it('絶対パスも既定値へ落とす', () => {
    __mock.setConfig('agent', { 'workflows.dir': '/etc/evil' });
    expect(readWorkflowsConfig().dir).toBe('.agents/workflows');
  });

  it('途中に..を含む値も既定値へ落とす（前方一致だけでなくセグメント単位で見る）', () => {
    __mock.setConfig('agent', { 'workflows.dir': 'a/../../b' });
    expect(readWorkflowsConfig().dir).toBe('.agents/workflows');
  });

  it('allowAutoApproveの既定はfalse', () => {
    expect(readWorkflowsConfig().allowAutoApprove).toBe(false);
  });

  it('roadmapDirの既定は docs/roadmap', () => {
    expect(readWorkflowsConfig().roadmapDir).toBe('docs/roadmap');
  });

  it('roadmapDirは通常の相対パスをそのまま使う', () => {
    __mock.setConfig('agent', { 'workflows.roadmapDir': 'roadmaps' });
    expect(readWorkflowsConfig().roadmapDir).toBe('roadmaps');
  });

  it('roadmapDirの..を含む値・絶対パスは既定値へ落とす', () => {
    __mock.setConfig('agent', { 'workflows.roadmapDir': '../../outside' });
    expect(readWorkflowsConfig().roadmapDir).toBe('docs/roadmap');

    __mock.setConfig('agent', { 'workflows.roadmapDir': '/etc/evil' });
    expect(readWorkflowsConfig().roadmapDir).toBe('docs/roadmap');
  });

  it('pseudoWorktreeExcludeの既定はnode_modules/.venv/dist/out（design.md §16.20）', () => {
    expect(readWorkflowsConfig().pseudoWorktreeExclude).toEqual([
      'node_modules',
      '.venv',
      'dist',
      'out',
    ]);
  });

  it('pseudoWorktreeExcludeは文字列配列をそのまま使う', () => {
    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': ['build', 'coverage'] });
    expect(readWorkflowsConfig().pseudoWorktreeExclude).toEqual(['build', 'coverage']);
  });

  const DEFAULT_EXCLUDE = ['node_modules', '.venv', 'dist', 'out'];

  it('pseudoWorktreeExcludeに.gitを含む値があれば設定全体を既定値へ落とす（Issue #446）', () => {
    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': ['node_modules', '.git'] });
    expect(readWorkflowsConfig().pseudoWorktreeExclude).toEqual(DEFAULT_EXCLUDE);
  });

  it('pseudoWorktreeExcludeの.GIT等の亜種も拒否する（大文字小文字を区別しない）', () => {
    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': ['.GIT'] });
    expect(readWorkflowsConfig().pseudoWorktreeExclude).toEqual(DEFAULT_EXCLUDE);

    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': ['.Git'] });
    expect(readWorkflowsConfig().pseudoWorktreeExclude).toEqual(DEFAULT_EXCLUDE);
  });

  it('pseudoWorktreeExcludeはパス区切りを含む値・絶対パスを拒否する', () => {
    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': ['packages/build'] });
    expect(readWorkflowsConfig().pseudoWorktreeExclude).toEqual(DEFAULT_EXCLUDE);

    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': ['packages\\build'] });
    expect(readWorkflowsConfig().pseudoWorktreeExclude).toEqual(DEFAULT_EXCLUDE);

    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': ['/etc'] });
    expect(readWorkflowsConfig().pseudoWorktreeExclude).toEqual(DEFAULT_EXCLUDE);
  });

  it('pseudoWorktreeExcludeを拒否したことは警告として人に見える形で出す（Issue #380の教訓）', () => {
    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': ['.git'] });
    const config = readWorkflowsConfig();
    expect(config.pseudoWorktreeExcludeWarnings).toHaveLength(1);
    expect(config.pseudoWorktreeExcludeWarnings[0]).toContain('.git');
    expect(config.pseudoWorktreeExcludeWarnings[0]).toContain(
      'agent.workflows.pseudoWorktreeExclude',
    );
    expect(__mock.messages.warnings).toHaveLength(1);
    expect(__mock.messages.warnings[0]).toContain('.git');
  });

  it('pseudoWorktreeExcludeの警告は同じ値を読み直しても重ねて通知しない', () => {
    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': ['dup-check/.git'] });
    readWorkflowsConfig();
    readWorkflowsConfig();
    expect(__mock.messages.warnings).toHaveLength(1);
  });

  it('pseudoWorktreeExcludeの既定値・正当な値は警告なしで通る', () => {
    expect(readWorkflowsConfig().pseudoWorktreeExcludeWarnings).toEqual([]);

    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': DEFAULT_EXCLUDE });
    expect(readWorkflowsConfig().pseudoWorktreeExcludeWarnings).toEqual([]);
    expect(readWorkflowsConfig().pseudoWorktreeExclude).toEqual(DEFAULT_EXCLUDE);

    __mock.setConfig('agent', {
      'workflows.pseudoWorktreeExclude': ['build', 'coverage', '.mypy_cache'],
    });
    expect(readWorkflowsConfig().pseudoWorktreeExclude).toEqual([
      'build',
      'coverage',
      '.mypy_cache',
    ]);
    expect(__mock.messages.warnings).toEqual([]);
  });

  it('pseudoWorktreeExcludeが配列でない・空文字要素を含む・空配列なら既定値へ落とす', () => {
    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': 'not-an-array' });
    expect(readWorkflowsConfig().pseudoWorktreeExclude).toEqual([
      'node_modules',
      '.venv',
      'dist',
      'out',
    ]);

    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': ['ok', ''] });
    expect(readWorkflowsConfig().pseudoWorktreeExclude).toEqual([
      'node_modules',
      '.venv',
      'dist',
      'out',
    ]);

    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': [] });
    expect(readWorkflowsConfig().pseudoWorktreeExclude).toEqual([
      'node_modules',
      '.venv',
      'dist',
      'out',
    ]);
  });

  // レビュー指摘1: 重複除け用のモジュール状態（lastPseudoWorktreeExcludeWarning）が
  // テスト間でリセットされないと、同じ不正値を検証する2つ目のテストで警告が0件になり
  // 落ちる。この2件を連続で並べて実行順に依存しないことを確認する。
  it('pseudoWorktreeExcludeの警告は同じ不正値を検証する別テスト1件目でも出る（レビュー指摘1・順序依存の再現）', () => {
    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': ['.git'] });
    readWorkflowsConfig();
    expect(__mock.messages.warnings).toHaveLength(1);
  });

  it('pseudoWorktreeExcludeの警告は同じ不正値を検証する別テスト2件目でも出る（レビュー指摘1・順序依存の再現）', () => {
    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': ['.git'] });
    readWorkflowsConfig();
    expect(__mock.messages.warnings).toHaveLength(1);
  });

  // レビュー指摘2: 空判定にはtrimを使うのに、配列へ残すのはトリムしない生の値だった。
  // トリムしてから空判定・拒否判定・格納まで一貫させる。
  it('pseudoWorktreeExcludeは前後の空白をトリムしてから格納する（レビュー指摘2）', () => {
    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': [' build ', 'coverage'] });
    expect(readWorkflowsConfig().pseudoWorktreeExclude).toEqual(['build', 'coverage']);
  });

  it('pseudoWorktreeExcludeは前後に空白が付いた.gitも拒否する（レビュー指摘2）', () => {
    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': [' .git '] });
    expect(readWorkflowsConfig().pseudoWorktreeExclude).toEqual(DEFAULT_EXCLUDE);
  });

  // レビュー指摘3: isSafeRelativeDirは`..`セグメントを明示的に拒否するのに、
  // pseudoWorktreeExcludeRejectionには同じガードが無い（姉妹バリデーションの非対称）。
  it('pseudoWorktreeExcludeは..・.を拒否する（レビュー指摘3）', () => {
    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': ['..'] });
    expect(readWorkflowsConfig().pseudoWorktreeExclude).toEqual(DEFAULT_EXCLUDE);

    __mock.setConfig('agent', { 'workflows.pseudoWorktreeExclude': ['.'] });
    expect(readWorkflowsConfig().pseudoWorktreeExclude).toEqual(DEFAULT_EXCLUDE);
  });

  it('replyTimeoutSecの既定は300秒（design.md §16.21・DEFAULT_REPLY_TIMEOUT_SEC）', () => {
    expect(readWorkflowsConfig().replyTimeoutSec).toBe(300);
  });

  it('replyTimeoutSecは指定値をそのまま使う', () => {
    __mock.setConfig('agent', { 'workflows.replyTimeoutSec': 60 });
    expect(readWorkflowsConfig().replyTimeoutSec).toBe(60);
  });

  it('replyTimeoutSecが数値でない・1未満なら既定値へ落とす', () => {
    __mock.setConfig('agent', { 'workflows.replyTimeoutSec': 'たくさん' });
    expect(readWorkflowsConfig().replyTimeoutSec).toBe(300);

    __mock.setConfig('agent', { 'workflows.replyTimeoutSec': 0 });
    expect(readWorkflowsConfig().replyTimeoutSec).toBe(300);

    __mock.setConfig('agent', { 'workflows.replyTimeoutSec': -5 });
    expect(readWorkflowsConfig().replyTimeoutSec).toBe(300);
  });

  it('replyTimeoutSecの小数は切り捨てる', () => {
    __mock.setConfig('agent', { 'workflows.replyTimeoutSec': 60.7 });
    expect(readWorkflowsConfig().replyTimeoutSec).toBe(60);
  });

  it('replyTimeoutSecが上限（2147483秒）を超えたら既定値へ落とす（レビュー・監査指摘: setTimeoutの32bit丸めで即時発火する事故を防ぐ）', () => {
    __mock.setConfig('agent', { 'workflows.replyTimeoutSec': 2147484 });
    expect(readWorkflowsConfig().replyTimeoutSec).toBe(300);

    __mock.setConfig('agent', { 'workflows.replyTimeoutSec': 999999999 });
    expect(readWorkflowsConfig().replyTimeoutSec).toBe(300);
  });

  it('replyTimeoutSecは上限（2147483秒）ちょうどまでは指定値をそのまま使う', () => {
    __mock.setConfig('agent', { 'workflows.replyTimeoutSec': 2147483 });
    expect(readWorkflowsConfig().replyTimeoutSec).toBe(2147483);
  });

  it('mergeApprovalTimeoutSecの既定は3600秒（design.md §16.17・DEFAULT_MERGE_APPROVAL_TIMEOUT_SEC）', () => {
    expect(readWorkflowsConfig().mergeApprovalTimeoutSec).toBe(3600);
  });

  it('mergeApprovalTimeoutSecは指定値をそのまま使う', () => {
    __mock.setConfig('agent', { 'workflows.mergeApprovalTimeoutSec': 60 });
    expect(readWorkflowsConfig().mergeApprovalTimeoutSec).toBe(60);
  });

  it('mergeApprovalTimeoutSecが数値でない・1未満なら既定値へ落とす', () => {
    __mock.setConfig('agent', { 'workflows.mergeApprovalTimeoutSec': 'たくさん' });
    expect(readWorkflowsConfig().mergeApprovalTimeoutSec).toBe(3600);

    __mock.setConfig('agent', { 'workflows.mergeApprovalTimeoutSec': 0 });
    expect(readWorkflowsConfig().mergeApprovalTimeoutSec).toBe(3600);

    __mock.setConfig('agent', { 'workflows.mergeApprovalTimeoutSec': -5 });
    expect(readWorkflowsConfig().mergeApprovalTimeoutSec).toBe(3600);
  });

  it('mergeApprovalTimeoutSecの小数は切り捨てる', () => {
    __mock.setConfig('agent', { 'workflows.mergeApprovalTimeoutSec': 60.7 });
    expect(readWorkflowsConfig().mergeApprovalTimeoutSec).toBe(60);
  });

  it('mergeApprovalTimeoutSecが上限（2147483秒）を超えたら既定値へ落とす（レビュー・監査指摘: setTimeoutの32bit丸めで即時発火する事故を防ぐ）', () => {
    __mock.setConfig('agent', { 'workflows.mergeApprovalTimeoutSec': 2147484 });
    expect(readWorkflowsConfig().mergeApprovalTimeoutSec).toBe(3600);

    __mock.setConfig('agent', { 'workflows.mergeApprovalTimeoutSec': 999999999 });
    expect(readWorkflowsConfig().mergeApprovalTimeoutSec).toBe(3600);
  });

  it('mergeApprovalTimeoutSecは上限（2147483秒）ちょうどまでは指定値をそのまま使う', () => {
    __mock.setConfig('agent', { 'workflows.mergeApprovalTimeoutSec': 2147483 });
    expect(readWorkflowsConfig().mergeApprovalTimeoutSec).toBe(2147483);
  });

  it('taskApprovalTimeoutSecの既定は3600秒（design.md §16.39・DEFAULT_TASK_APPROVAL_TIMEOUT_SEC）', () => {
    expect(readWorkflowsConfig().taskApprovalTimeoutSec).toBe(3600);
  });

  it('taskApprovalTimeoutSecは指定値をそのまま使う', () => {
    __mock.setConfig('agent', { 'workflows.taskApprovalTimeoutSec': 60 });
    expect(readWorkflowsConfig().taskApprovalTimeoutSec).toBe(60);
  });

  it('taskApprovalTimeoutSecが数値でない・1未満・上限超過なら既定値へ落とす', () => {
    __mock.setConfig('agent', { 'workflows.taskApprovalTimeoutSec': 'たくさん' });
    expect(readWorkflowsConfig().taskApprovalTimeoutSec).toBe(3600);

    __mock.setConfig('agent', { 'workflows.taskApprovalTimeoutSec': 0 });
    expect(readWorkflowsConfig().taskApprovalTimeoutSec).toBe(3600);

    __mock.setConfig('agent', { 'workflows.taskApprovalTimeoutSec': 2147484 });
    expect(readWorkflowsConfig().taskApprovalTimeoutSec).toBe(3600);
  });

  it('mergeApprovalTimeoutSecとtaskApprovalTimeoutSecは互いに影響しない（design.md §16.17）', () => {
    __mock.setConfig('agent', {
      'workflows.mergeApprovalTimeoutSec': 60,
      'workflows.taskApprovalTimeoutSec': 120,
    });
    expect(readWorkflowsConfig().mergeApprovalTimeoutSec).toBe(60);
    expect(readWorkflowsConfig().taskApprovalTimeoutSec).toBe(120);
  });

  it('stallRepeatCountの既定は4回（design.md §16.27・DEFAULT_STALL_REPEAT_COUNT、Issue #336）', () => {
    expect(readWorkflowsConfig().stallRepeatCount).toBe(4);
  });

  it('stallRepeatCountは範囲内（2〜50）の指定値をそのまま使う', () => {
    __mock.setConfig('agent', { 'workflows.stallRepeatCount': 6 });
    expect(readWorkflowsConfig().stallRepeatCount).toBe(6);
  });

  it('stallRepeatCountが数値でない・2未満・50超過・非整数なら既定値（4）へ落とす', () => {
    __mock.setConfig('agent', { 'workflows.stallRepeatCount': 'たくさん' });
    expect(readWorkflowsConfig().stallRepeatCount).toBe(4);

    __mock.setConfig('agent', { 'workflows.stallRepeatCount': 1 });
    expect(readWorkflowsConfig().stallRepeatCount).toBe(4);

    __mock.setConfig('agent', { 'workflows.stallRepeatCount': 51 });
    expect(readWorkflowsConfig().stallRepeatCount).toBe(4);

    __mock.setConfig('agent', { 'workflows.stallRepeatCount': 3.5 });
    expect(readWorkflowsConfig().stallRepeatCount).toBe(4);
  });

  it('ciWaitTimeoutSecの既定は1800秒（design.md §16.36・DEFAULT_CI_WAIT_TIMEOUT_SEC）', () => {
    expect(readWorkflowsConfig().ciWaitTimeoutSec).toBe(1800);
  });

  it('ciWaitTimeoutSecは指定値をそのまま使う', () => {
    __mock.setConfig('agent', { 'workflows.ciWaitTimeoutSec': 60 });
    expect(readWorkflowsConfig().ciWaitTimeoutSec).toBe(60);
  });

  it('ciWaitTimeoutSecが数値でない・1未満・上限超過なら既定値へ落とす', () => {
    __mock.setConfig('agent', { 'workflows.ciWaitTimeoutSec': 'たくさん' });
    expect(readWorkflowsConfig().ciWaitTimeoutSec).toBe(1800);

    __mock.setConfig('agent', { 'workflows.ciWaitTimeoutSec': 0 });
    expect(readWorkflowsConfig().ciWaitTimeoutSec).toBe(1800);

    __mock.setConfig('agent', { 'workflows.ciWaitTimeoutSec': 2147484 });
    expect(readWorkflowsConfig().ciWaitTimeoutSec).toBe(1800);
  });

  it('ciUpdateBranchMaxRetriesの既定は2回（design.md §16.36・DEFAULT_CI_UPDATE_BRANCH_MAX_RETRIES）', () => {
    expect(readWorkflowsConfig().ciUpdateBranchMaxRetries).toBe(2);
  });

  it('ciUpdateBranchMaxRetriesは指定値をそのまま使う（0も有効な値として扱う）', () => {
    __mock.setConfig('agent', { 'workflows.ciUpdateBranchMaxRetries': 5 });
    expect(readWorkflowsConfig().ciUpdateBranchMaxRetries).toBe(5);

    __mock.setConfig('agent', { 'workflows.ciUpdateBranchMaxRetries': 0 });
    expect(readWorkflowsConfig().ciUpdateBranchMaxRetries).toBe(0);
  });

  it('ciUpdateBranchMaxRetriesが数値でない・負値・非整数・上限（100）超過なら既定値へ落とす', () => {
    __mock.setConfig('agent', { 'workflows.ciUpdateBranchMaxRetries': 'たくさん' });
    expect(readWorkflowsConfig().ciUpdateBranchMaxRetries).toBe(2);

    __mock.setConfig('agent', { 'workflows.ciUpdateBranchMaxRetries': -1 });
    expect(readWorkflowsConfig().ciUpdateBranchMaxRetries).toBe(2);

    __mock.setConfig('agent', { 'workflows.ciUpdateBranchMaxRetries': 1.5 });
    expect(readWorkflowsConfig().ciUpdateBranchMaxRetries).toBe(2);

    __mock.setConfig('agent', { 'workflows.ciUpdateBranchMaxRetries': 101 });
    expect(readWorkflowsConfig().ciUpdateBranchMaxRetries).toBe(2);
  });

  it('reviewCommentPollIntervalSecの既定は600秒（design.md §16.30・DEFAULT_REVIEW_COMMENT_POLL_INTERVAL_SEC、Issue #339）', () => {
    expect(readWorkflowsConfig().reviewCommentPollIntervalSec).toBe(600);
  });

  it('reviewCommentPollIntervalSecは指定値をそのまま使う（0も有効な値として扱う＝取得しない）', () => {
    __mock.setConfig('agent', { 'workflows.reviewCommentPollIntervalSec': 120 });
    expect(readWorkflowsConfig().reviewCommentPollIntervalSec).toBe(120);

    __mock.setConfig('agent', { 'workflows.reviewCommentPollIntervalSec': 0 });
    expect(readWorkflowsConfig().reviewCommentPollIntervalSec).toBe(0);
  });

  it('reviewCommentPollIntervalSecが数値でない・負値・非整数・上限超過なら既定値へ落とす', () => {
    __mock.setConfig('agent', { 'workflows.reviewCommentPollIntervalSec': 'たくさん' });
    expect(readWorkflowsConfig().reviewCommentPollIntervalSec).toBe(600);

    __mock.setConfig('agent', { 'workflows.reviewCommentPollIntervalSec': -1 });
    expect(readWorkflowsConfig().reviewCommentPollIntervalSec).toBe(600);

    __mock.setConfig('agent', { 'workflows.reviewCommentPollIntervalSec': 1.5 });
    expect(readWorkflowsConfig().reviewCommentPollIntervalSec).toBe(600);

    __mock.setConfig('agent', { 'workflows.reviewCommentPollIntervalSec': 2147484 });
    expect(readWorkflowsConfig().reviewCommentPollIntervalSec).toBe(600);
  });

  it('maxAskUserPerRunの既定は3回（design.md §16.33・DEFAULT_MAX_ASK_USER_PER_RUN、Issue #583）', () => {
    expect(readWorkflowsConfig().maxAskUserPerRun).toBe(3);
  });

  it('maxAskUserPerRunは範囲内（1〜20）の指定値をそのまま使う', () => {
    __mock.setConfig('agent', { 'workflows.maxAskUserPerRun': 1 });
    expect(readWorkflowsConfig().maxAskUserPerRun).toBe(1);

    __mock.setConfig('agent', { 'workflows.maxAskUserPerRun': 20 });
    expect(readWorkflowsConfig().maxAskUserPerRun).toBe(20);
  });

  it('maxAskUserPerRunが数値でない・1未満・20超過・非整数なら既定値（3）へ落とす', () => {
    __mock.setConfig('agent', { 'workflows.maxAskUserPerRun': 'たくさん' });
    expect(readWorkflowsConfig().maxAskUserPerRun).toBe(3);

    __mock.setConfig('agent', { 'workflows.maxAskUserPerRun': 0 });
    expect(readWorkflowsConfig().maxAskUserPerRun).toBe(3);

    __mock.setConfig('agent', { 'workflows.maxAskUserPerRun': 21 });
    expect(readWorkflowsConfig().maxAskUserPerRun).toBe(3);

    __mock.setConfig('agent', { 'workflows.maxAskUserPerRun': 2.5 });
    expect(readWorkflowsConfig().maxAskUserPerRun).toBe(3);
  });

  it('autoResumeの既定はtrue（design.md §16.35、roadmap W10、Issue #584）', () => {
    expect(readWorkflowsConfig().autoResume).toBe(true);
  });

  it('autoResumeはfalseを明示指定するとfalseになる', () => {
    __mock.setConfig('agent', { 'workflows.autoResume': false });
    expect(readWorkflowsConfig().autoResume).toBe(false);
  });

  it('maxAutoResumeAttemptsの既定は3回（design.md §16.35、roadmap W10、Issue #584）', () => {
    expect(readWorkflowsConfig().maxAutoResumeAttempts).toBe(3);
  });

  it('maxAutoResumeAttemptsは範囲内（1〜20）の指定値をそのまま使う', () => {
    __mock.setConfig('agent', { 'workflows.maxAutoResumeAttempts': 1 });
    expect(readWorkflowsConfig().maxAutoResumeAttempts).toBe(1);

    __mock.setConfig('agent', { 'workflows.maxAutoResumeAttempts': 20 });
    expect(readWorkflowsConfig().maxAutoResumeAttempts).toBe(20);
  });

  it('maxAutoResumeAttemptsが数値でない・1未満・20超過・非整数なら既定値（3）へ落とす', () => {
    __mock.setConfig('agent', { 'workflows.maxAutoResumeAttempts': 'たくさん' });
    expect(readWorkflowsConfig().maxAutoResumeAttempts).toBe(3);

    __mock.setConfig('agent', { 'workflows.maxAutoResumeAttempts': 0 });
    expect(readWorkflowsConfig().maxAutoResumeAttempts).toBe(3);

    __mock.setConfig('agent', { 'workflows.maxAutoResumeAttempts': 21 });
    expect(readWorkflowsConfig().maxAutoResumeAttempts).toBe(3);

    __mock.setConfig('agent', { 'workflows.maxAutoResumeAttempts': 2.5 });
    expect(readWorkflowsConfig().maxAutoResumeAttempts).toBe(3);
  });

  it('branchNamingの既定はwf（GitLab運用規約形式は明示指定したときだけ有効になる）', () => {
    expect(readWorkflowsConfig().branchNaming).toBe('wf');
  });

  it('branchNamingはwf/conventionalをそのまま使う', () => {
    __mock.setConfig('agent', { 'workflows.branchNaming': 'conventional' });
    expect(readWorkflowsConfig().branchNaming).toBe('conventional');

    __mock.setConfig('agent', { 'workflows.branchNaming': 'wf' });
    expect(readWorkflowsConfig().branchNaming).toBe('wf');
  });

  it('branchNamingが未知の値なら既定値（wf）へ落とす', () => {
    __mock.setConfig('agent', { 'workflows.branchNaming': 'bogus' });
    expect(readWorkflowsConfig().branchNaming).toBe('wf');
  });

  it('draftPullRequestの既定はfalse（既存の「作成後すぐready」の挙動を変えない）', () => {
    expect(readWorkflowsConfig().draftPullRequest).toBe(false);
  });

  it('draftPullRequestはtrueを指定したとおりに使う', () => {
    __mock.setConfig('agent', { 'workflows.draftPullRequest': true });
    expect(readWorkflowsConfig().draftPullRequest).toBe(true);
  });

  it('draftPullRequestが未設定（undefined）なら既定値（false）へ落とす', () => {
    // 他の真偽値設定（allowAutoApprove等）と同じ `c.get<boolean>() ?? false` の形。
    // 値の型そのものの妥当性はpackage.jsonのJSON Schema（type: boolean）がVSCode側で
    // 担保する前提のため、ここでは「未設定→既定値」だけを見る
    __mock.setConfig('agent', {});
    expect(readWorkflowsConfig().draftPullRequest).toBe(false);
  });

  it('createTaskIssueの既定はfalse（design.md §16.31、roadmap W6、Issue #596）', () => {
    expect(readWorkflowsConfig().createTaskIssue).toBe(false);
  });

  it('createTaskIssueはtrueを指定したとおりに使う', () => {
    __mock.setConfig('agent', { 'workflows.createTaskIssue': true });
    expect(readWorkflowsConfig().createTaskIssue).toBe(true);
  });

  it('createTaskIssueが未設定（undefined）なら既定値（false）へ落とす', () => {
    __mock.setConfig('agent', {});
    expect(readWorkflowsConfig().createTaskIssue).toBe(false);
  });

  it('reviewTaskPullRequestの既定はfalse（design.md §16.31、roadmap W6、Issue #596）', () => {
    expect(readWorkflowsConfig().reviewTaskPullRequest).toBe(false);
  });

  it('reviewTaskPullRequestはtrueを指定したとおりに使う', () => {
    __mock.setConfig('agent', { 'workflows.reviewTaskPullRequest': true });
    expect(readWorkflowsConfig().reviewTaskPullRequest).toBe(true);
  });

  it('reviewTaskPullRequestが未設定（undefined）なら既定値（false）へ落とす', () => {
    __mock.setConfig('agent', {});
    expect(readWorkflowsConfig().reviewTaskPullRequest).toBe(false);
  });
});

describe('readClaudeConfig', () => {
  beforeEach(() => {
    __mock.reset();
  });

  it('agentの既定は空文字（--agentを渡さない）', () => {
    expect(readClaudeConfig().claude.agent).toBe('');
  });

  it('claude.agentを読む', () => {
    __mock.setConfig('claude', { agent: 'code-reviewer' });
    expect(readClaudeConfig().claude.agent).toBe('code-reviewer');
  });
});

describe('readChatSendOnConfig（issue #288）', () => {
  beforeEach(() => {
    __mock.reset();
  });

  it('既定はctrlEnter', () => {
    expect(readChatSendOnConfig()).toBe('ctrlEnter');
  });

  it('enterを読む', () => {
    __mock.setConfig('agent', { 'chat.sendOn': 'enter' });
    expect(readChatSendOnConfig()).toBe('enter');
  });

  it('未知の値は既定（ctrlEnter）へ丸める', () => {
    __mock.setConfig('agent', { 'chat.sendOn': 'always' });
    expect(readChatSendOnConfig()).toBe('ctrlEnter');
  });
});

describe('readChatComposerButtonsConfig（issue #296）', () => {
  beforeEach(() => {
    __mock.reset();
  });

  it('既定はDEFAULT_COMPOSER_BUTTONS（Issue #900で見直した7つ）で、警告は無い', () => {
    const result = readChatComposerButtonsConfig();
    expect(result.buttons).toEqual(DEFAULT_COMPOSER_BUTTONS);
    expect(result.warning).toBeUndefined();
  });

  it('agent.chat.composerButtonsに既知のIDの配列を指定するとその順のまま使う', () => {
    __mock.setConfig('agent', { 'chat.composerButtons': ['review', 'workflowMenu'] });
    const result = readChatComposerButtonsConfig();
    expect(result.buttons).toEqual(['review', 'workflowMenu']);
    expect(result.warning).toBeUndefined();
  });

  it('未知のIDを含む場合は既定へ丸め、呼び出し側がログへ出せる警告を返す', () => {
    __mock.setConfig('agent', { 'chat.composerButtons': ['attach', 'nope'] });
    const result = readChatComposerButtonsConfig();
    expect(result.buttons).toEqual(DEFAULT_COMPOSER_BUTTONS);
    expect(result.warning).toContain('nope');
  });
});

describe('readChatTurnSummaryConfig（issue #709）', () => {
  beforeEach(() => {
    __mock.reset();
  });

  it('既定は無効で、指示文はDEFAULT_TURN_SUMMARY_INSTRUCTION', () => {
    expect(readChatTurnSummaryConfig()).toEqual({
      enabled: false,
      instruction: DEFAULT_TURN_SUMMARY_INSTRUCTION,
    });
  });

  it('agent.chat.turnSummary.enabledをtrueにできる', () => {
    __mock.setConfig('agent', { 'chat.turnSummary.enabled': true });
    expect(readChatTurnSummaryConfig().enabled).toBe(true);
  });

  it('ターン要約の有効無効をユーザー設定へ保存できる', async () => {
    await setChatTurnSummaryEnabled(true);
    expect(readChatTurnSummaryConfig().enabled).toBe(true);
    await setChatTurnSummaryEnabled(false);
    expect(readChatTurnSummaryConfig().enabled).toBe(false);
  });

  it('agent.chat.turnSummary.instructionを差し替えられる', () => {
    __mock.setConfig('agent', { 'chat.turnSummary.instruction': '要約も出して' });
    expect(readChatTurnSummaryConfig().instruction).toBe('要約も出して');
  });

  it('空文字の指示文はそのまま返す（連結側が無効化として扱う）', () => {
    __mock.setConfig('agent', { 'chat.turnSummary.instruction': '' });
    expect(readChatTurnSummaryConfig().instruction).toBe('');
  });

  it('文字列でない指示文は既定へ倒す', () => {
    __mock.setConfig('agent', { 'chat.turnSummary.instruction': 42 });
    expect(readChatTurnSummaryConfig().instruction).toBe(DEFAULT_TURN_SUMMARY_INSTRUCTION);
  });
});

describe('readChatLoopEngineeringConfig（issue #891）', () => {
  beforeEach(() => {
    __mock.reset();
  });

  it('既定は無効で、指示文は両方ともモジュールの既定値', () => {
    expect(readChatLoopEngineeringConfig()).toEqual({
      enabled: false,
      initialInstruction: DEFAULT_LOOP_ENGINEERING_INITIAL_INSTRUCTION,
      continueInstruction: DEFAULT_LOOP_ENGINEERING_CONTINUE_INSTRUCTION,
    });
  });

  it('有効無効をユーザー設定へ保存できる', async () => {
    await setChatLoopEngineeringEnabled(true);
    expect(readChatLoopEngineeringConfig().enabled).toBe(true);
    await setChatLoopEngineeringEnabled(false);
    expect(readChatLoopEngineeringConfig().enabled).toBe(false);
  });

  it('1回目と2回目以降の指示文をそれぞれ差し替えられる', () => {
    __mock.setConfig('agent', {
      'chat.loopEngineering.initialInstruction': '方針を守れ',
      'chat.loopEngineering.continueInstruction': '継続',
    });
    const config = readChatLoopEngineeringConfig();
    expect(config.initialInstruction).toBe('方針を守れ');
    expect(config.continueInstruction).toBe('継続');
  });

  it('空文字の指示文はそのまま返す（連結側が無効化として扱う）', () => {
    __mock.setConfig('agent', { 'chat.loopEngineering.initialInstruction': '' });
    expect(readChatLoopEngineeringConfig().initialInstruction).toBe('');
  });

  it('文字列でない指示文は既定へ倒す', () => {
    __mock.setConfig('agent', { 'chat.loopEngineering.continueInstruction': 42 });
    expect(readChatLoopEngineeringConfig().continueInstruction).toBe(
      DEFAULT_LOOP_ENGINEERING_CONTINUE_INSTRUCTION,
    );
  });
});

describe('readChatLimitAutoResumeEnabled（issue #1069）', () => {
  beforeEach(() => {
    __mock.reset();
  });

  it('既定は有効で、ユーザー設定へ有効無効を保存できる', async () => {
    expect(readChatLimitAutoResumeEnabled()).toBe(true);
    await setChatLimitAutoResumeEnabled(false);
    expect(readChatLimitAutoResumeEnabled()).toBe(false);
    await setChatLimitAutoResumeEnabled(true);
    expect(readChatLimitAutoResumeEnabled()).toBe(true);
  });
});

describe('readGoalEvaluatorConfig（issue #892）', () => {
  beforeEach(() => {
    __mock.reset();
  });

  it('既定は会話と同じCLI・軽量モデル', () => {
    expect(readGoalEvaluatorConfig()).toEqual({
      provider: 'inherit',
      model: 'auto',
      timeoutSeconds: 120,
      maxIndeterminate: DEFAULT_MAX_INDETERMINATE,
    });
  });

  it('評価するCLIとモデルを指定できる', () => {
    __mock.setConfig('agent', {
      'chat.goalEvaluator.provider': 'codex',
      'chat.goalEvaluator.model': 'gpt-5-codex',
    });
    const config = readGoalEvaluatorConfig();
    expect(config.provider).toBe('codex');
    expect(config.model).toBe('gpt-5-codex');
  });

  it('未知のproviderは inherit へ倒す', () => {
    __mock.setConfig('agent', { 'chat.goalEvaluator.provider': 'gemini' });
    expect(readGoalEvaluatorConfig().provider).toBe('inherit');
    __mock.setConfig('agent', { 'chat.goalEvaluator.provider': 42 });
    expect(readGoalEvaluatorConfig().provider).toBe('inherit');
  });

  it('タイムアウトと判定不能の上限を差し替えられる', () => {
    __mock.setConfig('agent', {
      'chat.goalEvaluator.timeoutSeconds': 30,
      'chat.goalEvaluator.maxIndeterminate': 5,
    });
    const config = readGoalEvaluatorConfig();
    expect(config.timeoutSeconds).toBe(30);
    expect(config.maxIndeterminate).toBe(5);
  });

  it('数値でない値は既定へ倒す', () => {
    __mock.setConfig('agent', { 'chat.goalEvaluator.timeoutSeconds': 'すぐ' });
    expect(readGoalEvaluatorConfig().timeoutSeconds).toBe(120);
  });
});

describe('readNotificationsConfig（issue #286）', () => {
  beforeEach(() => {
    __mock.reset();
  });

  it('既定はapprovalPending: true・turnComplete: false', () => {
    expect(readNotificationsConfig()).toEqual({ approvalPending: true, turnComplete: false });
  });

  it('agent.notifications.approvalPendingをfalseにできる', () => {
    __mock.setConfig('agent', { 'notifications.approvalPending': false });
    expect(readNotificationsConfig().approvalPending).toBe(false);
  });

  it('agent.notifications.turnCompleteをtrueにできる', () => {
    __mock.setConfig('agent', { 'notifications.turnComplete': true });
    expect(readNotificationsConfig().turnComplete).toBe(true);
  });
});

describe('readAutoHandoffClassifierTimeoutMs（Issue #1097）', () => {
  beforeEach(() => {
    __mock.reset();
  });

  it('未設定なら120秒（package.jsonのdefaultとも一致する）', () => {
    const declared = readManifestConfigurationProperties()['agent.autoHandoff.classifierTimeoutMs'];

    expect(declared?.default).toBe(120_000);
    expect(readAutoHandoffClassifierTimeoutMs()).toBe(120_000);
  });

  it('設定された値をそのまま使う', () => {
    __mock.setConfig('agent', { 'autoHandoff.classifierTimeoutMs': 45_000 });
    expect(readAutoHandoffClassifierTimeoutMs()).toBe(45_000);
  });

  it('範囲外・数値でない値は既定へ丸める', () => {
    for (const value of [4_999, 600_001, -1, Number.NaN, 'あ']) {
      __mock.setConfig('agent', { 'autoHandoff.classifierTimeoutMs': value });
      expect(readAutoHandoffClassifierTimeoutMs()).toBe(120_000);
    }
  });
});

describe('readTaskRunEndReviewConfig（Issue #2194）', () => {
  beforeEach(() => {
    __mock.reset();
  });

  it('未設定ならpackage.jsonのdefaultと同じ（有効・600秒・2回）', () => {
    const props = readManifestConfigurationProperties();
    const expected = {
      enabled: props['agent.taskRun.endReview.enabled']?.default,
      replanWindowSeconds: props['agent.taskRun.endReview.replanWindowSeconds']?.default,
      maxReopens: props['agent.taskRun.endReview.maxReopens']?.default,
    };
    expect(expected).toEqual({ enabled: true, replanWindowSeconds: 600, maxReopens: 2 });
    expect(readTaskRunEndReviewConfig()).toEqual(expected);
  });

  it('設定された値を使い、0回の上限も受け付ける', () => {
    __mock.setConfig('agent', {
      'taskRun.endReview.enabled': false,
      'taskRun.endReview.replanWindowSeconds': 60,
      'taskRun.endReview.maxReopens': 0,
    });
    expect(readTaskRunEndReviewConfig()).toEqual({
      enabled: false,
      replanWindowSeconds: 60,
      maxReopens: 0,
    });
  });

  it('範囲外・型違いの値は既定へ戻す', () => {
    for (const [window, reopens] of [
      [59, -1],
      [86_401, 11],
      [Number.NaN, 1.5],
      ['あ', '2'],
    ] as const) {
      __mock.setConfig('agent', {
        'taskRun.endReview.enabled': 'yes',
        'taskRun.endReview.replanWindowSeconds': window,
        'taskRun.endReview.maxReopens': reopens,
      });
      expect(readTaskRunEndReviewConfig()).toEqual({
        enabled: true,
        replanWindowSeconds: 600,
        maxReopens: 2,
      });
    }
  });
});

describe('readAutoHandoffThresholdPercent（Issue #1079）', () => {
  beforeEach(() => {
    __mock.reset();
  });

  it('既定はpackage.jsonのdefaultと一致する', () => {
    // package.jsonは`resolveJsonModule`を有効にしていないため実ファイルを読む
    const declared = readManifestConfigurationProperties()['agent.autoHandoff.thresholdPercent'];

    expect(declared?.default).toBe(DEFAULT_AUTO_HANDOFF_THRESHOLD_PERCENT);
    expect(readAutoHandoffThresholdPercent()).toBe(DEFAULT_AUTO_HANDOFF_THRESHOLD_PERCENT);
  });

  it('設定された割合をそのまま使う', () => {
    __mock.setConfig('agent', { 'autoHandoff.thresholdPercent': 35 });
    expect(readAutoHandoffThresholdPercent()).toBe(35);
  });

  it('小数は丸める', () => {
    __mock.setConfig('agent', { 'autoHandoff.thresholdPercent': 12.4 });
    expect(readAutoHandoffThresholdPercent()).toBe(12);
  });

  it('範囲外・数値でない値は既定へ倒す', () => {
    for (const bad of [0, 100, -5, Number.NaN, '20', null]) {
      __mock.setConfig('agent', { 'autoHandoff.thresholdPercent': bad });
      expect(readAutoHandoffThresholdPercent()).toBe(DEFAULT_AUTO_HANDOFF_THRESHOLD_PERCENT);
    }
  });
});

describe('readAutoHandoffEnabled（Issue #1091）', () => {
  beforeEach(() => {
    __mock.reset();
  });

  it('未指定ならONで、package.jsonのdefaultも同じ', () => {
    const declared = readManifestConfigurationProperties()['agent.autoHandoff.enabled'];

    expect(declared?.type).toBe('boolean');
    expect(declared?.default).toBe(true);
    expect(readAutoHandoffEnabled()).toBe(true);
  });

  it('OFFにするとその値を使う', () => {
    __mock.setConfig('agent', { 'autoHandoff.enabled': false });
    expect(readAutoHandoffEnabled()).toBe(false);
  });

  it('真偽値でない値はONへ倒す', () => {
    for (const bad of ['false', 0, null]) {
      __mock.setConfig('agent', { 'autoHandoff.enabled': bad });
      expect(readAutoHandoffEnabled()).toBe(true);
    }
  });
});

describe('readSecondOpinionConfig: 差分の目次の閾値（Issue #1322）', () => {
  beforeEach(() => {
    __mock.reset();
  });

  it('既定では3段階の既定値を返す', () => {
    expect(readSecondOpinionConfig().diffPresentation).toEqual(
      DEFAULT_DIFF_PRESENTATION_THRESHOLDS,
    );
  });

  it('無効化すると undefined（＝従来どおり差分を本文へ全文貼る）', () => {
    __mock.setConfig('agent', { 'secondOpinion.diffIndex.enabled': false });
    expect(readSecondOpinionConfig().diffPresentation).toBeUndefined();
  });

  it.each([
    ['非数値', 'many'],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('%s は既定値へ丸める', (_label, value) => {
    __mock.setConfig('agent', { 'secondOpinion.diffIndex.inlineMaxTokens': value });
    expect(readSecondOpinionConfig().diffPresentation?.inlineMaxTokens).toBe(
      DEFAULT_DIFF_PRESENTATION_THRESHOLDS.inlineMaxTokens,
    );
  });

  it('負値は0まで、小数は整数へ丸める', () => {
    __mock.setConfig('agent', {
      'secondOpinion.diffIndex.inlineMaxTokens': -100,
      'secondOpinion.diffIndex.hunkMaxTokens': 1234.6,
    });
    expect(readSecondOpinionConfig().diffPresentation).toEqual({
      inlineMaxTokens: 0,
      hunkMaxTokens: 1235,
    });
  });

  it('inline側がhunk側より大きい逆転は、hunk側を引き上げて吸収する', () => {
    __mock.setConfig('agent', {
      'secondOpinion.diffIndex.inlineMaxTokens': 30_000,
      'secondOpinion.diffIndex.hunkMaxTokens': 1_000,
    });
    expect(readSecondOpinionConfig().diffPresentation).toEqual({
      inlineMaxTokens: 30_000,
      hunkMaxTokens: 30_000,
    });
  });
});

describe('normalizeSplitSuggestThreshold（Issue #1508）', () => {
  it('0は判定に使わない指標として許容する', () => {
    expect(normalizeSplitSuggestThreshold(0, 15)).toBe(0);
  });

  it.each([
    ['負値', -1],
    ['非整数', 1.5],
    ['非数値', 'many'],
    ['NaN', Number.NaN],
    ['上限超過', MAX_SPLIT_SUGGEST_THRESHOLD + 1],
  ])('%s は既定値へ丸める', (_label, value) => {
    expect(normalizeSplitSuggestThreshold(value, 15)).toBe(15);
  });

  it('上限ちょうどは許容する', () => {
    expect(normalizeSplitSuggestThreshold(MAX_SPLIT_SUGGEST_THRESHOLD, 15)).toBe(
      MAX_SPLIT_SUGGEST_THRESHOLD,
    );
  });
});

describe('normalizeOrchestratorUnresponsiveSec（Issue #1513）', () => {
  it('0は判定しない値として許容し、小数は切り捨てる', () => {
    expect(normalizeOrchestratorUnresponsiveSec(0)).toBe(0);
    expect(normalizeOrchestratorUnresponsiveSec(120.9)).toBe(120);
    expect(normalizeOrchestratorUnresponsiveSec(2147483)).toBe(2147483);
  });

  it.each([
    ['負値', -1],
    ['非数値', '900'],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['上限超過', 2147484],
  ])('%s は既定値（900秒）へ丸める', (_label, value) => {
    expect(normalizeOrchestratorUnresponsiveSec(value)).toBe(900);
  });
});

describe('normalizeMaxOrchestratorRespawns（Issue #1513）', () => {
  it('0から20までの整数は通す', () => {
    expect(normalizeMaxOrchestratorRespawns(0)).toBe(0);
    expect(normalizeMaxOrchestratorRespawns(20)).toBe(20);
  });

  it.each([
    ['負値', -1],
    ['非整数', 1.5],
    ['非数値', 'three'],
    ['上限超過', 21],
  ])('%s は既定値（3回）へ丸める', (_label, value) => {
    expect(normalizeMaxOrchestratorRespawns(value)).toBe(3);
  });
});

describe('readWorkflowsConfig()のオーケストレーター生存確認（Issue #1513）', () => {
  beforeEach(() => {
    __mock.reset();
  });

  it('未設定は既定値', () => {
    const config = readWorkflowsConfig();
    expect(config.orchestratorUnresponsiveSec).toBe(900);
    expect(config.maxOrchestratorRespawns).toBe(3);
  });

  it('設定値を読み、範囲外は既定値へ戻す', () => {
    __mock.setConfig('agent', {
      'workflows.orchestratorUnresponsiveSec': 0,
      'workflows.maxOrchestratorRespawns': 99,
    });
    const config = readWorkflowsConfig();
    expect(config.orchestratorUnresponsiveSec).toBe(0);
    expect(config.maxOrchestratorRespawns).toBe(3);
  });
});

describe('readWorkflowsConfig().splitSuggestThresholds（Issue #1508）', () => {
  beforeEach(() => {
    __mock.reset();
  });

  it('未設定は既定値', () => {
    expect(readWorkflowsConfig().splitSuggestThresholds).toEqual({
      fileCount: DEFAULT_SPLIT_SUGGEST_FILE_COUNT,
      lineCount: DEFAULT_SPLIT_SUGGEST_LINE_COUNT,
      turnCount: DEFAULT_SPLIT_SUGGEST_TURN_COUNT,
    });
  });

  it('3つの設定値をそれぞれ読む', () => {
    __mock.setConfig('agent', {
      'workflows.splitSuggestFileCount': 5,
      'workflows.splitSuggestLineCount': 200,
      'workflows.splitSuggestTurnCount': 3,
    });
    expect(readWorkflowsConfig().splitSuggestThresholds).toEqual({
      fileCount: 5,
      lineCount: 200,
      turnCount: 3,
    });
  });

  it('不正な値は個別に既定値へ丸める（他の指標には波及しない）', () => {
    __mock.setConfig('agent', {
      'workflows.splitSuggestFileCount': -1,
      'workflows.splitSuggestLineCount': 200,
    });
    expect(readWorkflowsConfig().splitSuggestThresholds).toEqual({
      fileCount: DEFAULT_SPLIT_SUGGEST_FILE_COUNT,
      lineCount: 200,
      turnCount: DEFAULT_SPLIT_SUGGEST_TURN_COUNT,
    });
  });
});

describe('readLocalInferenceServerConfig（Issue #2435）', () => {
  it('未設定ならPATHから探し、文脈の上限はOllamaの既定に任せる', () => {
    expect(readLocalInferenceServerConfig()).toEqual({ ollamaPath: '', contextLength: undefined });
  });

  it.each([
    [32768, 32768],
    [0, undefined],
    [-1, undefined],
    [10_000_001, undefined],
    ['32768', undefined],
  ])('文脈の上限 %j は %j として扱う', (value, expected) => {
    __mock.setConfig('agent', { 'localInference.contextLength': value });
    expect(readLocalInferenceServerConfig().contextLength).toBe(expected);
  });

  it('リポジトリの設定から実行ファイルを差し替えられないよう、端末の設定に限る', () => {
    const properties = readManifestConfigurationProperties();
    expect(properties['agent.localInference.ollamaPath']).toMatchObject({ scope: 'machine' });
    expect(properties['agent.localInference.contextLength']).toMatchObject({
      scope: 'machine',
      maximum: 10_000_000,
    });
  });
});

describe('readLocalInferenceEndpoints（Issue #2422）', () => {
  it('この端末のURLだけを受け、捨てた要素は理由を返す', () => {
    __mock.setConfig('agent', {
      'localInference.endpoints': [
        { id: 'gpu', label: 'GPUサーバー', baseUrl: 'http://127.0.0.1:11434/' },
        { id: 'remote', baseUrl: 'http://192.0.2.1:11434' },
      ],
    });
    const { endpoints, warnings } = readLocalInferenceEndpoints();
    expect(endpoints).toEqual([
      { id: 'gpu', label: 'GPUサーバー', baseUrl: 'http://127.0.0.1:11434' },
    ]);
    expect(warnings).toHaveLength(1);
  });

  it('リポジトリの設定から接続先を差し替えられないよう、端末の設定に限る', () => {
    expect(readManifestConfigurationProperties()['agent.localInference.endpoints']).toMatchObject({
      scope: 'machine',
      default: [],
    });
  });
});

describe('readWebGptAutoStart（Issue #2732）', () => {
  it('既定はオンで、falseのときだけオフにする', () => {
    expect(readWebGptAutoStart()).toBe(true);
    __mock.setConfig('agent.webGpt', { autoStart: false });
    expect(readWebGptAutoStart()).toBe(false);
    __mock.setConfig('agent.webGpt', { autoStart: true });
    expect(readWebGptAutoStart()).toBe(true);
  });
});
