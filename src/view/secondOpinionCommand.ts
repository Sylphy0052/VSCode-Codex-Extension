/**
 * セカンドオピニオン（Issue #894 / #926）の起動導線。
 *
 * 依頼先・追加資料・依頼文を人に選ばせ、起動時点の成果物を固定してから、独立した
 * セッションへ1ターンだけ送り、結果を元の会話へ差し込む。セッションは**会話しているのと
 * 同じCLI**で開く（Claude CodeならSonnet、CodexならLunaが既定。Issue #2923）。
 * 独立した意見かどうかは、別の会話として開くことで保つ（Issue #894 の決定3）。
 *
 * 画面ごとに違うのは「どの会話へ差し込むか」「直近の応答は何か」だけで、それらは
 * {@link SecondOpinionPanelPort} として呼び出し側（`chatView.ts` / `claudeChatView.ts`）が
 * 渡す。ここは `vscode` のUI（QuickPick / InputBox）と進行の面倒だけを見る。
 */

import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import {
  currentWorkspaceFolder,
  readSecondOpinionConfig,
  type SecondOpinionConfig,
} from '../config';
import { FALLBACK_EFFORTS } from '../codex/modelCatalog';
import { isCodexModelFamily, resolveCodexModel } from '../codex/modelFamily';
import type { Logger } from '../log';
import type { TaskSessionHost } from '../orchestrator/taskSession';
import { nodeGitCommandRunner, type GitCommandRunner } from '../orchestrator/worktree';
import {
  secondOpinionCandidatesFor,
  secondOpinionSummaryFor,
  type SecondOpinionCandidate,
  type SecondOpinionProvider,
} from '../secondOpinion/candidates';
import {
  AdvisorSession,
  AdvisorSessionStore,
  type AdvisorCloseReason,
  type AdvisorMaterialWriter,
} from '../secondOpinion/advisorSession';
import { parseHandoffDraft, type HandoffDraft } from '../secondOpinion/handoff';
import {
  buildLedgerInstruction,
  buildLedgerRequest,
  formatLedger,
  isLedgerFilled,
  parseLedger,
  unsettledScenes,
  type LedgerStore,
} from '../secondOpinion/ledger';
import {
  cancelledFollowUpDisplay,
  cancelledHandoffDisplay,
  cancelledMaterialUpdateDisplay,
  cancelledPartialSecondOpinionDisplay,
  cancelledSecondOpinionDisplay,
  describeNotSentFiles,
  draftedHandoffDisplay,
  failedFollowUpDisplay,
  failedHandoffDisplay,
  failedMaterialUpdateDisplay,
  failedSecondOpinionDisplay,
  finishedFollowUpDisplay,
  finishedMaterialUpdateDisplay,
  finishedSecondOpinionDisplay,
  partialSecondOpinionDisplay,
  pendingFollowUpDisplay,
  pendingHandoffDisplay,
  pendingMaterialUpdateDisplay,
  pendingSecondOpinionDisplay,
  queuedSecondOpinionDisplay,
  type SecondOpinionDisplay,
  type SecondOpinionSummaryStatus,
} from '../secondOpinion/display';
import {
  ARTIFACT_KIND_LABELS,
  buildAdvisorFollowUpPrompt,
  buildHandoffDraftPrompt,
  SECOND_OPINION_ARTIFACT_KINDS,
  type ConversationBackgroundKind,
  type SecondOpinionArtifact,
  type SecondOpinionArtifactKind,
} from '../secondOpinion/prompt';
import {
  runSecondOpinion,
  SecondOpinionRegistry,
  type SecondOpinionResult,
} from '../secondOpinion/run';
import {
  buildCombinedAutoSendText,
  otherSecondOpinionProvider,
  PEER_CLI_EFFORTS,
  peerDestinationNote,
  PEER_ITEM_SUFFIX,
  pickSecondOpinionCandidates,
} from './secondOpinionTargets';
import {
  appendReviewBundleRevision,
  createEmptyReviewBundle,
  createReviewBundle,
  defaultReviewBundleRoot,
  REVIEW_BUNDLE_AFTER_DIR,
  type ReviewBundle,
} from '../secondOpinion/reviewBundle';
import {
  captureWorkspaceSnapshot,
  listSnapshotTargets,
  type ReviewMaterial,
} from '../secondOpinion/snapshot';
import { summarizeConversation } from '../secondOpinion/summary';
import type { SummaryRolloutDeps } from '../secondOpinion/summaryRollout';
import { waitForParentIdle, type SecondOpinionParentPort } from '../secondOpinion/wait';
import { buildCompletionEvidenceView, sourceMatchOf } from '../verification/completionEvidence';
import { isSameSource } from '../verification/record';
import { captureSourceIdentity, type SourceIdentity } from '../verification/sourceIdentity';
import type { VerificationStore } from '../verification/store';

/**
 * 画面1つ分の差し込み口。`ChatPanel` / `ClaudePanel` の違いをここへ閉じ込める。
 *
 * **契約: `note()` / `setRunning()` は例外を投げてはならない。** パネルが破棄済みの場合は
 * no-opで返すこと。選択UI（QuickPick 2回 + InputBox）を人が触っている最中にタブを閉じられる
 * ため、破棄済みpanelへ書き込む経路は現実に踏む。ここで投げられると実行中フラグが
 * `SecondOpinionRegistry` に残り、以後その会話ではセカンドオピニオンを起動できなくなる
 * （Issue #926 B）。呼び出し側でも try/finally で守っているが、二重の保険とする。
 */
export interface SecondOpinionPanelPort extends SecondOpinionParentPort {
  /** この会話のCLI。相談と要約も同じCLIで開く（Issue #2923）。 */
  provider: SecondOpinionProvider;
  /**
   * もう一方のCLIのセッションを開く口（Issue #2925）。省略すると依頼先の選択に
   * もう一方のCLIと「両方に聞く」が出ない。
   */
  peerHost?: TaskSessionHost | undefined;
  /** この会話のClaudeプロファイル。既定のアカウントなら未指定。 */
  claudeProfileId?: string | undefined;
  /** 重複起動の判定キー（親セッションのid）。 */
  parentSessionId: string;
  /** 親セッションの作業ディレクトリ。未設定ならワークスペースを使う。 */
  cwd: string | undefined;
  reviewEvidenceStore?: Pick<VerificationStore, 'list'> | undefined;
  /** 直近のエージェント応答（`lastAssistantResponse` を選んだときだけ使う）。 */
  lastAssistantResponse(): string;
  /**
   * 会話の記録（Issue #903）。要約セッションへの入力になる。
   *
   * 親セッションへ問い合わせるのではなく、画面が持っている `ChatState.items` から
   * 組み立てたものを読むだけ（親のターンを1つも使わない。受入基準3）。
   */
  conversationTranscript(): string;
  /**
   * 会話の記録から抜いた実行記録（コマンド・終了状態・出力の末尾。Issue #2065）。
   * 場面の台帳で再考するときだけ使う。省略した呼び出し側は実行記録なしとして扱う。
   */
  executionRecords?(): string;
  /**
   * 要約セッションのrolloutを消すための口（Issue #942）。
   *
   * 要約セッションは親会話の複製をディスクへ残すが、その複製は一時ディレクトリのcwdを
   * 持つため拡張の履歴一覧に出ない。渡されたときだけ後始末する（未設定なら何もしない）。
   */
  /** Claudeの要約セッションの会話記録を消す口。 */
  discardClaudeRecord?: ((sessionId: string) => Promise<boolean>) | undefined;
  summaryRollout?: SummaryRolloutDeps | undefined;
  /** 会話へ1項目として残す/更新する。 */
  note(id: string, display: SecondOpinionDisplay): void;
  /** webviewのボタンの押下可否を切り替える。 */
  setRunning(running: boolean): void;
  /**
   * 親の会話が既に破棄されているか（Issue #929）。
   *
   * 相談を続けるためにAdvisorセッションを保持する経路で要る。実行中にタブを閉じられると、
   * 保持する相手（会話）が無いのにセッションだけが残る。破棄は `note()` / `setRunning()`
   * が no-op になるだけなので、結果からは判別できない。
   *
   * 省略した呼び出し側は「破棄されていない」として扱う（保持しない設定・テスト用）。
   */
  isParentDisposed?(): boolean;
  /**
   * 相談を続けられる状態になったことを画面へ伝える（Issue #929）。
   *
   * 会話のどの項目に「追加で相談」「メインAIへの指示を作る」を出すかを、拡張機能側から
   * webviewへ知らせるための口。`itemId` が `undefined` のときは、どの項目にもボタンを
   * 出さない（相談が終わった・保持しない設定）。
   *
   * `options.canUpdateMaterial` は「材料を最新にする」を出してよいか（Issue #975）。
   * 資料に作業ツリーの変更を選ばなかった相談では更新できないため、押せば断られるだけの
   * ボタンを出さない。
   */
  setAdvisorItem?(itemId: string | undefined, options?: { canUpdateMaterial: boolean }): void;
  /**
   * 下書きが1件できたことを画面へ伝える（Issue #929 Handoff）。
   *
   * ここで渡すのは**承認の対象そのもの**である。承認と送信の経路が、表示に使った文字列では
   * なくこの値を見るようにするために、画面側が保持する。`undefined` は下書きが無い状態
   * （相談へ戻った・送った・閉じた）を表す。
   */
  setHandoffDraft?(draft: HandoffDraft | undefined): void;
  /**
   * 承認された指示を作業中のAIへ送る（Issue #929）。**この機能で唯一の送信経路。**
   *
   * 任意の文字列を送れる汎用の口（`sendToMain(text)` のようなもの）を置かないのは、置いた
   * 時点で「承認を通っていない文を送る」経路がAPIとして生えるためである。ここは
   * `approveSecondOpinionHandoff` からしか呼ばれず、その関数は `markApproved()` が
   * 通ったときにしか呼ばない。
   *
   * 戻り値は送信できたか待機列へ入ったか。親がターン中なら待たせる（既存の指示と同じ扱い）。
   */
  sendApprovedInstruction?(text: string): Promise<'sent' | 'queued'>;
}

/**
 * これ未満の長さの会話は、要約せずに記録そのものを背景として渡す（Issue #944）。
 *
 * 要約セッションの目標長（`summary.ts` の `SUMMARY_TARGET_CHARS`、2,000文字）と同じ桁に
 * 置く。これより短い会話を要約しても、縮む量より、本体の前に1往復ぶん待たされる損の方が大きい。
 */
const SUMMARY_SKIP_THRESHOLD_CHARS = 4_000;

const ARTIFACT_KIND_DETAILS: Record<SecondOpinionArtifactKind, string> = {
  workspaceChanges: '押した時点の変更を固定して渡します（実行中の変更は含みません）',
  lastAssistantResponse: 'この会話の直近の応答を渡します（そのAIのフレーミングが混じります）',
  none: '資料は渡しません（設計の相談・方針の判断などに使います）',
};

/**
 * 今回だけのeffortを選ばせる（Issue #944）。
 *
 * 候補（設定）が持つeffortが既定で、その場だけ軽い設定へ落とせるようにする。速さと
 * 判断の質はここで直接効くうえ、どちらを取るかは「急いで一言ほしい」「腰を据えて見てほしい」
 * という**その場の事情**で決まるため、設定ではなく実行時に選ばせる。
 *
 * 選択肢はモデルが受け付ける値の一覧（`listEfforts`）から作る。既定値がその一覧に無い場合も
 * 必ず先頭へ出す（設定した値を選べないUIにしない）。
 */
async function pickEffort(
  candidate: SecondOpinionCandidate,
  listEfforts: (model: string) => readonly string[],
): Promise<string | undefined> {
  const available = listEfforts(candidate.model);
  const ordered = [candidate.effort, ...available.filter((e) => e !== candidate.effort)];
  if (ordered.length === 1) {
    // 選べる値が1つしか無い（effortを持たないモデルなど）なら選ばせない。
    // 依頼先が1件のときにQuickPickを出さないのと同じ扱い（受入基準2）
    return candidate.effort;
  }
  const picked = await vscode.window.showQuickPick(
    ordered.map((effort) =>
      effort === candidate.effort
        ? { label: effort, description: '既定（設定の候補が持つ値）', effort }
        : {
            label: effort,
            detail: '軽くするほど速く返るが、指摘の深さは落ちる（重くするほどその逆）',
            effort,
          },
    ),
    {
      title: `セカンドオピニオンの思考の深さ（${candidate.model}）`,
      placeHolder: '今回だけの指定。設定の候補は変わらない',
    },
  );
  return picked?.effort;
}

/** 追加資料として選んだもの。 */
interface ArtifactChoice {
  artifactKind: SecondOpinionArtifactKind;
  directReview: boolean;
  /** 送るファイルを選ぶ手順へ進む（Issue #2341）。 */
  chooseFiles?: boolean;
}

/** 追加資料の選択肢の1行。 */
interface ArtifactChoiceItem extends ArtifactChoice {
  label: string;
  detail: string;
}

async function pickArtifactKind(
  summaryEnabled: boolean,
  canUseReviewEvidence: boolean,
): Promise<ArtifactChoice | undefined> {
  const choices: ArtifactChoiceItem[] = SECOND_OPINION_ARTIFACT_KINDS.flatMap((kind) => {
    const choice = {
      label: ARTIFACT_KIND_LABELS[kind],
      detail: ARTIFACT_KIND_DETAILS[kind],
      artifactKind: kind,
      directReview: false,
    };
    // 送るファイルを選ぶ手順は別の項目にし、そのまま送る手順は変えない（Issue #2341）
    return kind === 'workspaceChanges'
      ? [
          choice,
          {
            ...choice,
            label: `${choice.label}（送るファイルを選ぶ）`,
            detail: '外したファイルがあるときは、会話の要約・記録と作業ツリーの写しを渡しません',
            chooseFiles: true,
          },
        ]
      : [choice];
  });
  if (canUseReviewEvidence) {
    choices.push({
      label: '差分・受入基準・検証記録でレビュー',
      detail: '差分と検証記録が一致する場合は会話の要約を省きます',
      artifactKind: 'workspaceChanges',
      directReview: true,
    });
  }
  const picked = await vscode.window.showQuickPick(choices, {
    title: '今回とくに見てほしい資料',
    placeHolder: canUseReviewEvidence
      ? '資料を直接渡すレビューには、差分と一致する検証記録が必要です'
      : summaryEnabled
        ? 'この会話そのものは、どれを選んでも渡りません（背景は別セッションが作った要約で届きます）'
        : 'この会話の内容は、どれを選んでも渡りません',
  });
  return picked;
}

/**
 * 追加資料を、押下時の状態で固定する。
 *
 * `read-only` サンドボックスは相手側の書き込みしか止められないため、実行中に親セッションが
 * 作業ツリーを書き換えると、どの時点にも存在しなかった状態を見せることになる。
 * ここで内容を確定させることが受入基準5の実体。
 */
interface CapturedArtifact {
  artifact: SecondOpinionArtifact;
  /**
   * bundleへ書き出す材料（Issue #926 E）。`workspaceChanges` のときだけ入る。
   * それ以外の資料は本文の中で完結しており、作業ディレクトリへ置くものが無い。
   */
  material?: ReviewMaterial | undefined;
}

async function collectDirectReviewEvidence(
  store: Pick<VerificationStore, 'list'>,
  cwd: string,
  before: SourceIdentity,
  captured: CapturedArtifact,
): Promise<string | undefined> {
  const artifact = captured.artifact;
  if (
    artifact.kind !== 'workspaceChanges' ||
    artifact.snapshot.baseCommit !== before.head ||
    captured.material?.incomplete === true ||
    artifact.snapshot.truncated ||
    artifact.snapshot.diffIndex?.hasBinary === true ||
    artifact.snapshot.untrackedOmissions.length > 0 ||
    (artifact.snapshot.diff.trim() === '' && artifact.snapshot.untrackedFiles.length === 0)
  ) {
    return undefined;
  }
  const after = await captureSourceIdentity(cwd);
  if (after === undefined || !isSameSource(before, after)) {
    return undefined;
  }
  const records = (await store.list()).filter(
    (record) =>
      record.acquisition === 'observed' &&
      (record.link.stage ?? 'task') === 'task' &&
      sourceMatchOf(record, after) === 'match',
  );
  const evidence = buildCompletionEvidenceView(records, after);
  if (!evidence.entries.some((record) => record.exitCode !== null)) {
    return undefined;
  }
  return JSON.stringify({ entries: evidence.entries, omitted: evidence.omitted });
}

/** 送るファイルの選択の結果（Issue #2341）。 */
interface FileSelection {
  /** 一覧を出した時点のコミット。選ぶ間にcommitされても、比べる相手を変えない。 */
  baseCommit: string;
  /**
   * 送るファイル（リポジトリの最上位からのパス）。1件も外さなかったときは`undefined`で、
   * 絞らずに送る（「作業ツリーの変更」をそのまま選んだときと同じ）。
   */
  include: readonly string[] | undefined;
}

/**
 * 送るファイルを選ばせる（Issue #2341）。初めは全部を選んだ状態にし、残したものを返す。
 * 取りやめた・一覧を取れない・1件も残らないときは`undefined`（相談を始めない）。
 *
 * 外したものではなく残したものを返すのは、選んだ後に増えたファイルや改名した先を、
 * 選んでいないものとして扱うため。
 */
async function pickFilesToSend(
  cwd: string,
  git: GitCommandRunner,
): Promise<FileSelection | undefined> {
  const targets = await listSnapshotTargets(cwd, git);
  if (!targets.ok) {
    void vscode.window.showErrorMessage(`セカンドオピニオン: ${targets.reason}`);
    return undefined;
  }
  // 追跡から外しただけのファイル（`git rm --cached`）は、追跡の変更と未追跡の両方に出る。
  // 送るかどうかはパスで決まるので、1行にまとめる。2行に分けると、片方のチェックを外しても
  // もう片方の行から中身が渡る
  const tracked = new Set(targets.tracked);
  const untracked = new Set(targets.untracked);
  const items = [
    ...targets.tracked.map((path) => ({
      label: path,
      ...(untracked.has(path) ? { description: '未追跡（追跡から外した）' } : {}),
      path,
      picked: true,
    })),
    ...targets.untracked
      .filter((path) => !tracked.has(path))
      .map((path) => ({ label: path, description: '未追跡', path, picked: true })),
  ];
  if (items.length === 0) {
    void vscode.window.showErrorMessage(
      'セカンドオピニオン: 作業ツリーに未コミットの変更がありません',
    );
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    ignoreFocusOut: true,
    title: '送るファイルを選ぶ',
    // 入力欄に収まる長さにする（全角で33字ほどから先は、選んだ件数の表示に隠れる）。
    // 全部を残したときは絞らずに送るので、後から増えたファイルの扱いには条件を付ける
    placeHolder: '1件でも外すと、後から増えたファイルも中身を渡しません',
  });
  if (picked === undefined) {
    return undefined;
  }
  if (picked.length === 0) {
    void vscode.window.showInformationMessage('送るファイルが選ばれていないため、相談を始めません');
    return undefined;
  }
  return {
    baseCommit: targets.baseCommit,
    include: picked.length === items.length ? undefined : picked.map((item) => item.path),
  };
}

async function captureArtifact(
  kind: SecondOpinionArtifactKind,
  cwd: string,
  port: SecondOpinionPanelPort,
  git: GitCommandRunner,
  directReview: boolean,
  fileSelection?: FileSelection,
): Promise<CapturedArtifact | undefined> {
  if (kind === 'none') {
    return { artifact: { kind: 'none' } };
  }
  if (kind === 'lastAssistantResponse') {
    const response = port.lastAssistantResponse().trim();
    if (response === '') {
      void vscode.window.showErrorMessage(
        'この会話にはまだエージェントの応答がないため、資料として渡せません',
      );
      return undefined;
    }
    return { artifact: { kind: 'lastAssistantResponse', response } };
  }
  const captured = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: '変更のスナップショットを取得しています…' },
    () =>
      captureWorkspaceSnapshot(cwd, git, {
        reportIncomplete: directReview,
        // 一覧を出した時点のコミットと比べる（選ぶ間にcommitされても対象がずれない）
        ...(fileSelection === undefined ? {} : { baseCommit: fileSelection.baseCommit }),
        ...(fileSelection?.include === undefined ? {} : { include: fileSelection.include }),
      }),
  );
  if (!captured.ok) {
    void vscode.window.showErrorMessage(`セカンドオピニオン: ${captured.reason}`);
    return undefined;
  }
  return {
    artifact: { kind: 'workspaceChanges', snapshot: captured.snapshot },
    material: captured.material,
  };
}

/**
 * 会話の要約（Issue #903）を作る。
 *
 * 要約は**別セッション**が作る（作業した本人に要約させると、その解釈が圧縮されて渡り、
 * 独立した意見としての値打ちが落ちるため。`summary.ts` 参照）。設定で切っている場合と、
 * 要約に失敗した場合は本文を返さない。どちらでもセカンドオピニオン本体は続行し、
 * 背景の区画が無いプロンプトで走る。
 *
 * 会話が {@link SUMMARY_SKIP_THRESHOLD_CHARS} 未満なら要約セッションを開かず、記録を
 * そのまま背景として渡す（Issue #944）。要約セッションは本体の**前に直列で**走るため、
 * 圧縮する必要が無い長さの会話にまでその1往復を払うと、待ち時間だけが増える。
 */
/** Codexの系統名を最新の版へ置き換える。一覧に無ければそのまま返し、起動時に扱う。 */
async function concreteModel(provider: SecondOpinionProvider, model: string): Promise<string> {
  return provider === 'codex' && isCodexModelFamily(model)
    ? (await resolveCodexModel(model)) || model
    : model;
}

async function buildConversationSummary(
  port: SecondOpinionPanelPort,
  host: TaskSessionHost,
  config: SecondOpinionConfig,
  log: Logger,
  signal: AbortSignal,
): Promise<{
  text: string | undefined;
  kind: ConversationBackgroundKind;
  failure: string | undefined;
  /** 利用者が止めた結果か（Issue #940）。真なら呼び出し側は本体を開始しない。 */
  cancelledByUser: boolean;
}> {
  const summary = secondOpinionSummaryFor(port.provider, config.summary);
  if (!summary.enabled) {
    return { text: undefined, kind: 'summary', failure: undefined, cancelledByUser: false };
  }
  const conversation = port.conversationTranscript();
  if (conversation.trim() === '') {
    return { text: undefined, kind: 'summary', failure: undefined, cancelledByUser: false };
  }
  if (conversation.length < SUMMARY_SKIP_THRESHOLD_CHARS) {
    log.info(
      `[secondOpinion] 会話が短いため要約セッションを開きません（${conversation.length}文字）`,
    );
    return { text: conversation, kind: 'transcript', failure: undefined, cancelledByUser: false };
  }
  const summaryModel = await concreteModel(port.provider, summary.model);
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: '会話の要約を作成しています…' },
    () =>
      summarizeConversation(
        host,
        {
          provider: port.provider,
          model: summaryModel,
          effort: summary.effort,
          discardClaudeRecord: port.discardClaudeRecord,
          claudeProfileId: port.claudeProfileId,
          conversation,
          // 要約中に止められることがある（Issue #940）。本体より前の直列区間なので、
          // 待ち時間としてはここが一番長くなることもある
          signal,
          rollout: port.summaryRollout,
        },
        log,
      ),
  );
  if (result.ok) {
    return { text: result.summary, kind: 'summary', failure: undefined, cancelledByUser: false };
  }
  return {
    text: undefined,
    kind: 'summary',
    failure: result.reason,
    cancelledByUser: result.cancelledByUser === true,
  };
}

/**
 * セカンドオピニオンを起動する。
 *
 * 途中で人が取り消した場合は何も起こさずに戻る（会話にも残さない）。起動した後は、
 * 成功・失敗・打ち切りのいずれでも必ず会話へ1項目を残す（タブを開かない設定でも、
 * 結果がどこにも出ないという状態を作らない。受入基準10）。
 */
export async function startSecondOpinion(
  port: SecondOpinionPanelPort,
  host: TaskSessionHost,
  registry: SecondOpinionRegistry,
  log: Logger,
  git: GitCommandRunner = nodeGitCommandRunner,
  /**
   * モデルが受け付けるeffortの一覧（Issue #944）。既定はカタログを読めないときの
   * フォールバック（`modelCatalog.ts`）。Codexのカタログを持っている呼び出し側
   * （`ChatViewManager`）はそれを渡す。
   */
  listEfforts: (model: string) => readonly string[] = () => FALLBACK_EFFORTS,
  /**
   * 相談を続けるためにAdvisorセッションを保持する置き場（Issue #929）。
   *
   * 渡さない呼び出しは Issue #894 時点の挙動（1ターンで閉じる）になる。
   */
  advisorStore?: AdvisorSessionStore,
  /**
   * 渡すと「場面の台帳で再考する」になる（Issue #2065）。依頼先・思考の深さ・資料・依頼文を
   * 選ばせず（先頭の候補・その候補のeffort・作業ツリーの変更・台帳の依頼文）、実行記録を足して
   * 走らせ、返った台帳を保存して作業中のAIへ差し込む。
   */
  reconsider?: { ledgers: LedgerStore },
): Promise<void> {
  if (registry.isRunning(port.parentSessionId)) {
    void vscode.window.showInformationMessage(
      'この会話のセカンドオピニオンは既に実行中です（終わるまで待つか、結果の項目を確認してください）',
    );
    return;
  }
  const cwd = port.cwd ?? currentWorkspaceFolder()?.uri.fsPath;
  if (cwd === undefined) {
    void vscode.window.showErrorMessage(
      'セカンドオピニオンを走らせる作業ディレクトリが分かりません（ワークスペースを開いてください）',
    );
    return;
  }

  const config = readSecondOpinionConfig();
  for (const warning of config.candidateWarnings) {
    log.warn(`[secondOpinion] ${warning}`);
  }

  const previousLedger = reconsider?.ledgers.get(port.parentSessionId);
  // 既定の相談先は会話しているのと同じCLI（Issue #2923）。もう一方のCLIと両方は
  // 利用者が選んだときだけ使う（Issue #2925）。台帳の再考は同じCLIのままにする
  const own = secondOpinionCandidatesFor(port.provider, config.candidates);
  const peer =
    port.peerHost === undefined
      ? []
      : secondOpinionCandidatesFor(otherSecondOpinionProvider(port.provider), config.candidates);
  const chosen =
    reconsider === undefined ? await pickSecondOpinionCandidates(own, peer) : own.slice(0, 1);
  if (chosen === undefined) {
    return;
  }
  // 画面とeffortの選択肢には、系統名を解決した後の名前を使う
  let candidates: SecondOpinionCandidate[] = await Promise.all(
    chosen.map(async (c) => ({ ...c, model: await concreteModel(c.provider, c.model) })),
  );
  const single = candidates.length === 1 ? candidates[0] : undefined;
  // 両方に聞くときは思考の深さを聞かず、各候補の設定値を使う
  if (single !== undefined && reconsider === undefined) {
    const effort = await pickEffort(
      single,
      single.provider === port.provider ? listEfforts : () => PEER_CLI_EFFORTS,
    );
    if (effort === undefined) {
      return;
    }
    // 今回だけの上書き。設定の候補（`candidates.ts`）は変えない（Issue #944）
    candidates = [{ ...single, effort }];
  }
  const selection =
    reconsider === undefined
      ? await pickArtifactKind(config.summary.enabled, port.reviewEvidenceStore !== undefined)
      : { artifactKind: 'workspaceChanges' as const, directReview: false };
  if (selection === undefined) {
    return;
  }
  const { artifactKind, directReview } = selection;
  // 画面へ出す依頼の文。台帳で再考するときは、長い依頼文ではなく操作の名前を出す
  const reconsiderLabel =
    previousLedger === undefined ? '場面の台帳で再考する' : '場面の台帳で再考する（2回目以降）';
  const request =
    reconsider !== undefined
      ? buildLedgerRequest(
          previousLedger,
          previousLedger !== undefined && isLedgerFilled(previousLedger),
        )
      : await vscode.window.showInputBox({
          title: directReview ? '独立して確認したい未解決点' : 'セカンドオピニオンへの依頼',
          // 要約を添える設定では「会話の内容は渡らない」は事実と食い違う。何が渡るかを正しく出す。
          // 用途はレビューに限らないため、聞けることの幅も文面に出す（Issue #926 P0）
          prompt:
            peerDestinationNote(port.provider, candidates) +
            (directReview
              ? '判断が残っている点を入力してください'
              : config.summary.enabled
                ? 'chooseFiles' in selection && selection.chooseFiles === true
                  ? 'レビュー・設計判断・案の比較・次の一手など、聞きたいことを書いてください（背景として会話の要約を添えます。短い会話は記録そのものを添えます。この後でファイルを外したときは、どちらも添えません）'
                  : 'レビュー・設計判断・案の比較・次の一手など、聞きたいことを書いてください（背景として会話の要約を添えます。短い会話は記録そのものを添えます）'
                : 'レビュー・設計判断・案の比較・次の一手など、聞きたいことを書いてください（この会話の内容は渡りません）'),
          ...(directReview ? {} : { value: config.template }),
        });
  if (request === undefined || request.trim() === '') {
    return;
  }
  let displayRequest = reconsider === undefined ? request : reconsiderLabel;
  let reviewCriteria: string | undefined;
  if (directReview) {
    reviewCriteria = await vscode.window.showInputBox({
      title: 'レビューの受入基準',
      prompt: '未解決点に関係する受入基準を入力してください。空欄の場合は通常の依頼として続けます',
    });
    if (reviewCriteria === undefined) {
      return;
    }
  }
  const before = reviewCriteria?.trim()
    ? await captureSourceIdentity(cwd).catch(() => undefined)
    : undefined;
  let fileSelection: FileSelection | undefined;
  if ('chooseFiles' in selection && selection.chooseFiles === true) {
    fileSelection = await pickFilesToSend(cwd, git);
    if (fileSelection === undefined) {
      return;
    }
  }
  // 送るファイルを絞ったときは、差分以外の経路（写し・会話の要約と記録）でも中身を渡さない
  const include = fileSelection?.include;
  const captured = await captureArtifact(artifactKind, cwd, port, git, directReview, fileSelection);
  if (captured === undefined) {
    return;
  }
  const artifact = captured.artifact;
  // 会話に残る項目にも、何を送らなかったかを出す。取得した時点の一覧を使うので、選ぶ間に
  // 増えたファイルも入る
  const notSent = artifact.kind === 'workspaceChanges' ? artifact.snapshot.notSentPaths : undefined;
  if (notSent !== undefined && notSent.length > 0) {
    displayRequest += `\n\n${describeNotSentFiles(notSent)}`;
  }

  // 会話へ残す項目のidを、この実行の識別子（`runId`）としても使う（Issue #940）。停止操作は
  // 項目から押されるので、押された項目のidがそのまま「どの実行を止めるか」になる
  const id = `secondOpinion:${randomUUID()}`;
  // 依頼先ごとに会話の項目を1つ持つ。先頭の項目のidが実行の識別子になる
  const targets = candidates.map((candidate, index) => ({
    id: index === 0 ? id : `${id}${PEER_ITEM_SUFFIX}`,
    candidate,
  }));
  const noteAll = (display: (candidate: SecondOpinionCandidate) => SecondOpinionDisplay): void => {
    for (const target of targets) {
      port.note(target.id, display(target.candidate));
    }
  };
  // 止める単位は個々の `TaskSession` ではなく、この実行1回（会話の要約＋本体）である。
  // 要約中はまだ本体のセッションが無いため、セッションを登録する形では止められない
  const controller = new AbortController();
  if (!registry.begin(port.parentSessionId, id, () => controller.abort())) {
    // 選択している間に別経路から起動された場合。二重に走らせない
    void vscode.window.showInformationMessage('この会話のセカンドオピニオンは既に実行中です');
    return;
  }
  // 材料の一時ディレクトリ（Issue #926 E）。相談を続ける場合は `AdvisorSession` へ渡し、
  // 渡せなかった場合はこの関数の `finally` で必ず消す
  let bundle: ReviewBundle | undefined;
  let bundleHandedOver = false;
  // `begin()` の成功直後から `try` を始める。`setRunning()` / `note()` が投げると
  // `finally` へ入らず、`registry` にidが残って以後その会話では二度と起動できなくなる
  // （選択UIを触っている最中にタブを閉じられる経路で実際に踏みうる。Issue #926 B）
  try {
    port.setRunning(true);
    const verification =
      before !== undefined && port.reviewEvidenceStore !== undefined
        ? await collectDirectReviewEvidence(port.reviewEvidenceStore, cwd, before, captured).catch(
            () => undefined,
          )
        : undefined;
    const reviewMaterials =
      reviewCriteria && reviewCriteria.trim() !== ''
        ? { criteria: reviewCriteria, verification }
        : undefined;
    if (directReview && verification === undefined) {
      void vscode.window.showInformationMessage(
        '受入基準または差分に対応する検証記録を確認できないため、通常の依頼として続けます',
      );
    }
    // Advisorの作業ディレクトリを、押下時点の材料だけを置いた一時ディレクトリにする
    // （Issue #926 E）。作れなかったときは実行しない。親セッションの作業ツリーで開く形へ
    // 戻すのは、この変更で無くしたかった状態そのものである
    const created = await createBundleFor(
      cwd,
      git,
      captured,
      config.afterTree && include === undefined,
      config.diffPresentation !== undefined,
      log,
    );
    bundle = created?.bundle;
    if (created === undefined || bundle === undefined) {
      void vscode.window.showErrorMessage(
        'セカンドオピニオン: レビュー材料を書き出せなかったため実行しません',
      );
      // 止めたわけではないので「停止しました」とは出さない。押した人に理由が届く形で残す
      noteAll((candidate) =>
        failedSecondOpinionDisplay(
          candidate,
          artifactKind,
          displayRequest,
          'レビュー材料を書き出せませんでした',
        ),
      );
      return;
    }
    // 親のターンが走っている間は、依頼の内容を固めたところで一旦止まる（Issue #949）。
    // ここまでの選択・入力・スナップショットは待たせずに済ませてあり、待たせるのは
    // この後に開く2つのセッション（会話の要約と本体）だけである
    if (!port.isParentIdle()) {
      noteAll((candidate) => queuedSecondOpinionDisplay(candidate, artifactKind, displayRequest));
      log.info('[secondOpinion] 親セッションのターンが終わるまで待機します');
    }
    const waited = await waitForParentIdle(port, controller.signal);
    if (waited === 'cancelled') {
      // 待機中に止められた場合。セッションは1つも開いていない
      log.info('[secondOpinion] 待機中に利用者の操作で停止しました（セッションは開いていません）');
      noteAll((candidate) =>
        cancelledSecondOpinionDisplay(candidate, artifactKind, displayRequest),
      );
      return;
    }
    noteAll((candidate) => pendingSecondOpinionDisplay(candidate, artifactKind, displayRequest));
    // 要約は本体より先に作る（本体のプロンプトへ載せるため）。失敗しても本体は続ける。
    // 要約の元になる会話の記録には、AIが編集したファイルの差分の本文が入る。送るファイルを
    // 絞ったときは、選んでいないファイルの中身が要約や記録から渡らないように、どちらも
    // 作らず、渡さない（Issue #2341）
    const summary =
      verification === undefined && include === undefined
        ? await buildConversationSummary(port, host, config, log, controller.signal)
        : undefined;
    if (summary?.failure !== undefined) {
      log.warn(`[secondOpinion] 会話の要約を作れませんでした: ${summary.failure}`);
    }
    // 要約中に止められた場合と、要約が終わってから本体を始めるまでの間に止められた場合
    // （Issue #940）。ここで返さないと「止めたのに本体が走り出す」——要約の失敗は本来
    // 本体を続ける理由になるため、利用者停止をその経路へ流してはならない
    if (summary?.cancelledByUser || controller.signal.aborted) {
      log.info('[secondOpinion] 利用者の操作で停止しました（本体は開始していません）');
      noteAll((candidate) =>
        cancelledSecondOpinionDisplay(candidate, artifactKind, displayRequest),
      );
      return;
    }
    // 相談を続ける設定なら、回答の後もセッションを残す（Issue #929）。残ったセッションは
    // この後 `handOverAdvisorSession` が引き取る。検証記録を渡したときは、材料更新後に
    // 古い検証記録を再利用しないよう、固定した差分の確認を1ターンで終える。
    const keepSession =
      reconsider === undefined &&
      verification === undefined &&
      config.advisor.enabled &&
      advisorStore !== undefined;
    const summaryStatus: SecondOpinionSummaryStatus =
      summary?.text !== undefined
        ? summary.kind === 'transcript'
          ? 'transcript'
          : 'attached'
        : summary?.failure === undefined
          ? 'off'
          : 'failed';
    const runDir = bundle.dir;
    // 2件は並行して走らせ、返った順に各項目を埋める
    const runs = await Promise.all(
      targets.map(async (target, index) => {
        const isOwn = target.candidate.provider === port.provider;
        const targetHost = isOwn ? host : port.peerHost;
        const result: SecondOpinionResult =
          targetHost === undefined
            ? { ok: false, reason: 'もう一方のCLIを利用できません' }
            : await runSecondOpinion(
                targetHost,
                {
                  // 実workspaceではなく材料だけを置いた一時ディレクトリで開く（Issue #926 E）
                  cwd: runDir,
                  candidate: target.candidate,
                  request,
                  artifact,
                  headless: config.headless,
                  timeoutMs: config.timeoutMs,
                  // もう一方のCLIは既定のアカウントを使う
                  claudeProfileId: isOwn ? port.claudeProfileId : undefined,
                  conversationSummary: summary?.text,
                  conversationBackgroundKind: summary?.kind,
                  reviewMaterials,
                  // 台帳で再考するときだけ、要約とは別に実行記録を渡す（Issue #2065）
                  executionRecords:
                    reconsider === undefined ? undefined : port.executionRecords?.(),
                  signal: controller.signal,
                  // 相談を続けられるのは先頭の依頼先だけ（置き場は会話ごとに1つ）
                  keepSession: keepSession && index === 0,
                  // 写しを実体化できたときだけ渡す。渡すと固定指示が「外を読むな」から
                  // 「この写しの中でなら追加で読んでよい」へ変わる（Issue #1062）
                  afterTreeDir: created.afterTreeDir,
                  afterTreeNoticeFile: created.afterTreeNoticeFile,
                  // 差分が大きいときに本文を目次へ置き換える（Issue #1322）。設定で切っていれば
                  // `undefined` で、本文は従来どおり差分の全文になる
                  diffPresentation: config.diffPresentation,
                },
                log,
              );
        port.note(
          target.id,
          resultDisplay(target.candidate, artifactKind, displayRequest, result, summaryStatus),
        );
        if (!result.ok && result.cancelledByUser !== true) {
          log.warn(`[secondOpinion] 失敗しました: ${result.reason}`);
        }
        return { id: target.id, candidate: target.candidate, result };
      }),
    );
    const primary = runs[0];
    if (primary === undefined) {
      return;
    }
    // 回答が返ったら、その全文をそのまま作業中のAIへ渡す（Issue #1003）。表示より後に
    // 置くのは、送信で失敗しても回答が会話に残るようにするため
    if (reconsider !== undefined) {
      // 台帳で再考したときは、台帳を保存して作業中のAIへ差し込む。台帳が次の再考へ状態を
      // 運ぶので、advisorのセッションは残さない（`handOverAdvisorSession` も通さない）
      await applyLedgerResult(port, reconsider.ledgers, id, primary.result, log);
    } else if (config.autoSend) {
      await autoSendResults(port, runs, log);
    }
    bundleHandedOver =
      reconsider === undefined &&
      handOverAdvisorSession(
        port,
        advisorStore,
        config,
        primary.candidate,
        primary.result,
        primary.id,
        log,
        bundle,
        // 相談の途中で材料を最新へ更新する手段（Issue #975）。作業ツリーの変更を資料に
        // 選んだときだけ渡す（それ以外の資料には、更新すべき材料が無い）
        materialWriterFor(cwd, git, captured, config.diffPresentation !== undefined, log, include),
        created.afterTreeDir,
      );
  } finally {
    registry.end(port.parentSessionId, id);
    // 相談が続かないなら材料は用済み。`AdvisorSession` が引き取った場合は、その `close()` が消す
    if (!bundleHandedOver && bundle !== undefined) {
      try {
        await bundle.dispose();
      } catch (e) {
        log.warn(`[secondOpinion] レビュー材料を消せませんでした: ${errorMessage(e)}`);
      }
    }
    // `setRunning()` は契約上no-opのはずだが、投げても `registry.end()` を巻き添えに
    // しない順（end → setRunning）と、個別のtry/catchの両方で守る
    try {
      port.setRunning(false);
    } catch (e) {
      log.warn(
        `[secondOpinion] 実行中表示の解除に失敗しました: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}

/**
 * 残ったセッションを `AdvisorSession` へ引き取らせる（Issue #929）。
 *
 * `runSecondOpinion` は `keepSession` を指定したときだけセッションを返し、返した時点で
 * **閉じる責任はこちらへ移る**。引き取れない条件をここで一箇所に集め、そのすべてで
 * `dispose()` する。取りこぼすと、常駐app-server側のスレッドが誰にも閉じられないまま残る。
 *
 * 引き取れないのは次の場合である。
 *
 * - 保持しない設定・置き場を渡していない呼び出し（`runSecondOpinion` が返してくること自体
 *   は無いが、条件を二重に持たない）
 * - 実行中にタブを閉じられた。相談を続ける相手（会話）がもう無い。破棄は `note()` が
 *   no-opになるだけで結果からは判らないため、`isParentDisposed()` で明示的に確かめる
 */
function handOverAdvisorSession(
  port: SecondOpinionPanelPort,
  store: AdvisorSessionStore | undefined,
  config: SecondOpinionConfig,
  candidate: SecondOpinionCandidate,
  result: SecondOpinionResult,
  itemId: string,
  log: Logger,
  bundle: ReviewBundle | undefined,
  writeMaterial: AdvisorMaterialWriter | undefined,
  afterTreeDir: string | undefined,
): boolean {
  if (!result.ok || result.session === undefined) {
    return false;
  }
  const session = result.session;
  if (store === undefined || !config.advisor.enabled || port.isParentDisposed?.() === true) {
    log.info('[secondOpinion] 相談を続けないため、Advisorセッションを閉じます');
    try {
      session.dispose();
    } catch (e) {
      log.warn(`[secondOpinion] Advisorセッションを閉じられませんでした: ${errorMessage(e)}`);
    }
    return false;
  }
  const advisor = new AdvisorSession({
    session,
    parentSessionId: port.parentSessionId,
    candidate,
    timeoutMs: config.timeoutMs,
    idleTimeoutMs: config.advisor.idleTimeoutMs,
    // 相談が続く間は材料も残す。追加の質問で `base/` を読み直しうる（Issue #926 E）
    bundle,
    // 材料を更新したときに、写しが追随していないことを伝えるために要る（Issue #1062）
    afterTreeDir,
    // 相談の途中で材料を最新へ更新する手段（Issue #975）
    writeMaterial,
    log,
    onClosed: (closed) => {
      store.remove(closed);
      // 閉じた相談の項目に「追加で相談」を残さない
      port.setAdvisorItem?.(undefined);
      // 承認の対象も一緒に捨てる。相談相手がいなくなった後の下書きは送れない
      port.setHandoffDraft?.(undefined);
    },
  });
  // 登録してからボタンを出す。逆にすると、押せる見た目なのに置き場に無い区間ができる
  store.set(advisor);
  port.setAdvisorItem?.(itemId, { canUpdateMaterial: advisor.canUpdateMaterial() });
  return true;
}

/**
 * 相談の途中で材料を最新へ更新する手段を作る（Issue #975）。
 *
 * 更新のたびに**現在の作業ツリーからスナップショットを取り直す**。1ターン目と同じ
 * `captureWorkspaceSnapshot` を使うので、`baseCommit` と差分の組み合わせが食い違わない
 * ことも同じ理屈で守られる（Issue #926 A）。
 *
 * 資料が作業ツリーの変更でない相談には `undefined` を返す。渡す材料が本文の中で完結して
 * おり、作業ディレクトリに更新すべきものが無い。
 *
 * 失敗は投げて呼び出し側（`AdvisorSession.updateMaterial`）へ伝える。半端に成功した
 * 世代をAdvisorへ知らせないため、ここで握り潰さない。
 */
function materialWriterFor(
  cwd: string,
  git: GitCommandRunner,
  captured: CapturedArtifact,
  /**
   * 未追跡ファイルを `untracked/` へ書き出すか（Issue #1322）。1世代目と同じ条件にする。
   * 世代ごとに構造が変わると、Advisorは前の世代で見た場所を次の世代で探して空振りする。
   */
  wantUntracked: boolean,
  log: Logger,
  /** 1世代目で選んだ、送るファイル（Issue #2341）。更新でも同じものだけを送る。 */
  include: readonly string[] | undefined,
): AdvisorMaterialWriter | undefined {
  if (captured.artifact.kind !== 'workspaceChanges' || captured.material === undefined) {
    return undefined;
  }
  // 相談を始めた時点のコミットを固定する（Issue #975）。更新のたびにHEADを取り直すと、
  // 利用者が修正をコミットした時点で `git diff <新HEAD>` が空になり、いちばん見てほしい
  // 修正が材料から丸ごと消える
  const baseCommit = captured.artifact.snapshot.baseCommit;
  return async (bundleDir, revision) => {
    const next = await captureWorkspaceSnapshot(cwd, git, {
      baseCommit,
      ...(include === undefined ? {} : { include }),
    });
    if (!next.ok) {
      throw new Error(next.reason);
    }
    if (next.material === undefined) {
      throw new Error('現在の作業ツリーから材料を取得できませんでした');
    }
    const path = await appendReviewBundleRevision(bundleDir, revision, {
      cwd,
      git,
      // 固定したコミットから読む。`base/` の内容は全世代で同じになるが、Advisorが
      // その世代のディレクトリだけで完結して読めることを優先する
      baseCommit: next.snapshot.baseCommit,
      fullDiff: next.material.fullDiff,
      changedPaths: next.material.changedPaths,
      ...(wantUntracked ? { untrackedFiles: next.snapshot.untrackedFiles } : {}),
      log,
    });
    // 送っていないファイルは更新のたびに数え直し、相談先と会話の項目の両方へ伝える
    return { path, notSentPaths: next.snapshot.notSentPaths };
  };
}

/** {@link createBundleFor} の結果。写しを実体化できたかどうかを一緒に返す（Issue #1062）。 */
interface CreatedBundle {
  bundle: ReviewBundle;
  /**
   * 押下時点の写しを置いた場所（bundleのルートからの相対パス）。作れなかったときは `undefined`。
   *
   * プロンプトの固定指示はこの値の有無で変わる（`prompt.ts`）。**実体があるときだけ渡す。**
   * 写しが無いのに名前だけ渡すと、Advisorは無いディレクトリを探しに行って空振りする。
   */
  afterTreeDir?: string | undefined;
  /**
   * 写しの説明ファイルの、写しのルートからの相対名（Issue #1103）。写しが無いときは
   * `undefined`。
   */
  afterTreeNoticeFile?: string | undefined;
}

/**
 * Advisorのセッションを開く作業ディレクトリを用意する（Issue #926 E）。
 *
 * 追加資料が作業ツリーの変更なら材料を書き出し、それ以外なら空のディレクトリを作る。
 * 空でも意味がある——親セッションの作業ツリーを `cwd` にしないための場所である。
 *
 * 失敗したら `undefined` を返す。呼び出し側は実行を取りやめる。
 */
async function createBundleFor(
  cwd: string,
  git: GitCommandRunner,
  captured: CapturedArtifact,
  wantAfterTree: boolean,
  /**
   * 未追跡ファイルを `untracked/` へ書き出すか（Issue #1322）。差分を目次へ置き換える
   * 設定のときだけ真になる。本文へ全文を貼る設定では参照先が要らない。
   *
   * その回に選ばれる段階（`resolveDiffPresentationTier`）では切り替えない。段階は世代ごとの
   * 差分の量で変わるため、それに合わせると材料の構造が世代ごとに現れたり消えたりする。
   * 設定が有効な間は常に置き、`inline` の世代では本文が参照しないだけにする。
   */
  wantUntracked: boolean,
  log: Logger,
): Promise<CreatedBundle | undefined> {
  const root = defaultReviewBundleRoot();
  try {
    if (captured.artifact.kind !== 'workspaceChanges' || captured.material === undefined) {
      return { bundle: await createEmptyReviewBundle(root) };
    }
    const material = captured.material;
    const snapshot = captured.artifact.snapshot;
    const base = {
      root,
      cwd,
      git,
      baseCommit: snapshot.baseCommit,
      fullDiff: material.fullDiff,
      changedPaths: material.changedPaths,
      ...(wantUntracked ? { untrackedFiles: snapshot.untrackedFiles } : {}),
      log,
    };
    // 写しを作れる材料が揃っているときだけ試す。`applyDiff` が `undefined` なのは押下時の
    // `git diff --binary` が失敗した場合で、空文字列（未追跡ファイルだけが変わった場合に
    // 実際に起こる）とは区別する。空文字列まで失敗として扱うと、差分が無いだけの状態が
    // 「baseがそのまま after」ではなく「作れなかった」になる
    if (wantAfterTree && material.applyDiff !== undefined) {
      try {
        const bundle = await createReviewBundle({
          ...base,
          afterTree: {
            applyDiff: material.applyDiff,
            untrackedFiles: snapshot.untrackedFiles,
            untrackedOmissions: snapshot.untrackedOmissions,
          },
        });
        if (bundle.afterTreeOmitted !== undefined) {
          // 写しを作らなかった（資格情報。Issue #1171）。名前を渡さなければ固定指示は
          // 「外を読むな」のまま。理由は `reviewBundle.ts` がログへ残している
          return { bundle };
        }
        return {
          bundle,
          afterTreeDir: REVIEW_BUNDLE_AFTER_DIR,
          afterTreeNoticeFile: bundle.afterTreeNoticeFile,
        };
      } catch (e) {
        // 写しの構築に失敗すると bundle ごと作られない（`reviewBundle.ts` は半端な木を
        // 残さない）。写しは recall を上げる追加材料であって相談の成立条件ではないため、
        // 条件A相当の材料だけで作り直して続ける（Issue #1062）
        log.warn(
          `[secondOpinion] 押下時点の写しを作れなかったため、差分とベース側だけで続けます: ${errorMessage(e)}`,
        );
      }
    } else if (wantAfterTree) {
      log.warn(
        '[secondOpinion] 押下時点の差分を取れていないため、写しを作らず差分とベース側だけで続けます',
      );
    }
    return { bundle: await createReviewBundle(base) };
  } catch (e) {
    log.warn(`[secondOpinion] レビュー材料を書き出せませんでした: ${errorMessage(e)}`);
    return undefined;
  }
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 実行中のセカンドオピニオンを止める（Issue #940）。
 *
 * 会話に出ている実行中の項目から押される。`headless` の値に関わらずこの経路で止まる
 * （既定ではタブが開かないため、タブ側の操作だけでは足りない）。
 *
 * 止めるのは、押された項目に対応する実行だけ。`runId`（＝項目のid）が今走っている実行と
 * 一致しなければ何もしない。会話には終わった実行の項目も残るため、古い項目から遅れて
 * 届いた停止操作が、後から始めた別の実行を止めてはならない。
 *
 * ここでは会話の項目を更新しない。停止後の表示は、実行側（`startSecondOpinion`）が
 * キャンセルとして決着したときに1回だけ書く。両方が書くと、どちらが最後に走るかで
 * 表示が変わる。
 */
export function stopSecondOpinion(
  parentSessionId: string,
  registry: SecondOpinionRegistry,
  runId: string,
  log: Logger,
): void {
  // 両方に聞いたときの2件目の項目も、同じ実行を指す
  const target = runId.endsWith(PEER_ITEM_SUFFIX)
    ? runId.slice(0, -PEER_ITEM_SUFFIX.length)
    : runId;
  if (!registry.cancel(parentSessionId, target)) {
    // 既に終わっている・別の実行が走っている場合。押した側には何も起きない
    log.info(`[secondOpinion] 停止の対象が見つかりませんでした（runId=${runId}）`);
    return;
  }
  log.info(`[secondOpinion] 停止を要求しました（runId=${runId}）`);
}

/**
 * 保持しているAdvisorへ追加の質問を送る（Issue #929 Consult）。
 *
 * **メインセッションへは何も送らない。** 送るのはこの相談相手のセッションだけで、結果は
 * 会話へ新しい項目として残す（何を相談したのかを後から追えるようにする。受入基準3）。
 *
 * 実行中の管理は1ターン目と同じ `SecondOpinionRegistry` を通す。同じ会話から2本の
 * 問い合わせが走らないことと、会話の項目から停止できることを、既存の仕組みのまま効かせる。
 */
export async function continueSecondOpinion(
  port: SecondOpinionPanelPort,
  registry: SecondOpinionRegistry,
  store: AdvisorSessionStore,
  log: Logger,
): Promise<void> {
  const advisor = store.get(port.parentSessionId);
  if (advisor === undefined) {
    void vscode.window.showInformationMessage(
      'この会話で続けられる相談はありません（もう一度セカンドオピニオンを実行してください）',
    );
    port.setAdvisorItem?.(undefined);
    return;
  }
  if (registry.isRunning(port.parentSessionId)) {
    void vscode.window.showInformationMessage('この会話のセカンドオピニオンは既に実行中です');
    return;
  }
  const question = await vscode.window.showInputBox({
    title: 'セカンドオピニオンへの追加の相談',
    prompt:
      '前回までのやり取りを踏まえて聞き直せます（作業中のAIには送りません。回答も自動では反映されません）',
  });
  if (question === undefined || question.trim() === '') {
    return;
  }
  const id = `secondOpinion:${randomUUID()}`;
  const controller = new AbortController();
  if (!registry.begin(port.parentSessionId, id, () => controller.abort())) {
    void vscode.window.showInformationMessage('この会話のセカンドオピニオンは既に実行中です');
    return;
  }
  try {
    port.setRunning(true);
    // 追加の相談は下書きを無効にする（`AdvisorSession.ask` が `consulting` へ戻すのと対）。
    // 古い下書きを承認できる状態のまま残すと、相談の結論と送る文がずれる
    port.setHandoffDraft?.(undefined);
    port.note(id, pendingFollowUpDisplay(advisor.candidate, question));
    const result = await advisor.ask(buildAdvisorFollowUpPrompt(question), controller.signal);
    if (result.ok) {
      port.note(
        id,
        finishedFollowUpDisplay(advisor.candidate, question, result.response, result.partialReason),
      );
      return;
    }
    if (result.kind === 'cancelled') {
      port.note(id, cancelledFollowUpDisplay(advisor.candidate, question));
      return;
    }
    log.warn(`[secondOpinion] 追加の相談に失敗しました: ${result.reason}`);
    port.note(id, failedFollowUpDisplay(advisor.candidate, question, result.reason));
  } finally {
    registry.end(port.parentSessionId, id);
    try {
      port.setRunning(false);
    } catch (e) {
      log.warn(`[secondOpinion] 実行中表示の解除に失敗しました: ${errorMessage(e)}`);
    }
  }
}

/**
 * 相談の途中で、Advisorの見る材料を最新へ更新する（Issue #975）。
 *
 * **利用者が押したときにだけ動く。** 自動更新にしないのは、押していないのにAdvisorの前提が
 * 入れ替わると、同じ問いに同じ答えが返らなくなるためである。何を根拠に答えたのかを利用者が
 * 辿れる状態を保つ。
 *
 * 更新は1ターン使う。書き出した材料の場所をAdvisorへ伝え、そこを正本として扱わせるまでが
 * この操作であり、伝わっていない材料を置いただけでは「更新した」とは言えない。
 *
 * 失敗しても相談は続く。前の世代の材料はそのまま残っており、次の質問はそれを根拠に答えられる。
 */
export async function updateSecondOpinionMaterial(
  port: SecondOpinionPanelPort,
  registry: SecondOpinionRegistry,
  store: AdvisorSessionStore,
  log: Logger,
): Promise<void> {
  const advisor = store.get(port.parentSessionId);
  if (advisor === undefined) {
    void vscode.window.showInformationMessage(
      'この会話で続けられる相談はありません（もう一度セカンドオピニオンを実行してください）',
    );
    port.setAdvisorItem?.(undefined);
    return;
  }
  if (!advisor.canUpdateMaterial()) {
    void vscode.window.showInformationMessage(
      'この相談では材料を更新できません（「作業ツリーの変更」を資料に選んだ相談でのみ使えます）',
    );
    return;
  }
  const id = `secondOpinion:${randomUUID()}`;
  const controller = new AbortController();
  if (!registry.begin(port.parentSessionId, id, () => controller.abort())) {
    void vscode.window.showInformationMessage('この会話のセカンドオピニオンは既に実行中です');
    return;
  }
  try {
    port.setRunning(true);
    // 材料が変われば、それ以前の相談から作った下書きは前提が違う。追加の相談と同じく、
    // 承認できる状態のまま残さない
    port.setHandoffDraft?.(undefined);
    port.note(id, pendingMaterialUpdateDisplay(advisor.candidate));
    const result = await advisor.updateMaterial(controller.signal);
    if (result.ok) {
      port.note(
        id,
        finishedMaterialUpdateDisplay(
          advisor.candidate,
          result.revision,
          result.response,
          result.partialReason,
          result.notSentPaths,
        ),
      );
      return;
    }
    if (result.kind === 'cancelled') {
      port.note(id, cancelledMaterialUpdateDisplay(advisor.candidate));
      return;
    }
    log.warn(`[secondOpinion] レビュー材料を更新できませんでした: ${result.reason}`);
    port.note(id, failedMaterialUpdateDisplay(advisor.candidate, result.reason));
  } finally {
    registry.end(port.parentSessionId, id);
    try {
      port.setRunning(false);
    } catch (e) {
      log.warn(`[secondOpinion] 実行中表示の解除に失敗しました: ${errorMessage(e)}`);
    }
  }
}

/**
 * メインAIへの指示の下書きを作らせる（Issue #929 Handoff）。
 *
 * **ここでは何も送らない。** 作るのは下書きだけで、作業中のAIへ渡るのは利用者が読み、直し、
 * 承認したときに限る（Human Gate）。押し直せば作り直せる——`draftHandoff` は毎回同じ相談の
 * 続きとして走るので、直前の下書きは新しいもので置き換わる。
 *
 * 形式どおりに読めなかった応答は下書きとして扱わず、失敗として理由を出す（`parseHandoffDraft`）。
 * 読めた場合にだけ `markHandoffDrafted()` で状態を進める。承認できるのは読めた下書きだけ、
 * という不変条件をここで守る。
 */
export async function draftSecondOpinionHandoff(
  port: SecondOpinionPanelPort,
  registry: SecondOpinionRegistry,
  store: AdvisorSessionStore,
  log: Logger,
): Promise<void> {
  const advisor = store.get(port.parentSessionId);
  if (advisor === undefined) {
    void vscode.window.showInformationMessage(
      'この会話で続けられる相談はありません（もう一度セカンドオピニオンを実行してください）',
    );
    port.setAdvisorItem?.(undefined);
    return;
  }
  const id = `secondOpinion:${randomUUID()}`;
  const controller = new AbortController();
  if (!registry.begin(port.parentSessionId, id, () => controller.abort())) {
    void vscode.window.showInformationMessage('この会話のセカンドオピニオンは既に実行中です');
    return;
  }
  try {
    port.setRunning(true);
    port.note(id, pendingHandoffDisplay(advisor.candidate));
    const result = await advisor.draftHandoff(buildHandoffDraftPrompt(), controller.signal);
    if (!result.ok) {
      if (result.kind === 'cancelled') {
        port.note(id, cancelledHandoffDisplay(advisor.candidate));
        return;
      }
      log.warn(`[secondOpinion] 指示の下書きに失敗しました: ${result.reason}`);
      port.note(id, failedHandoffDisplay(advisor.candidate, result.reason));
      return;
    }
    const parsed = parseHandoffDraft(result.response);
    if (!parsed.ok) {
      // 読めない応答は下書きにしない。作り直せるよう、何が読めなかったのかを出す
      log.warn(`[secondOpinion] 指示の下書きを解釈できませんでした: ${parsed.reason}`);
      port.note(
        id,
        failedHandoffDisplay(
          advisor.candidate,
          `下書きの形式を読み取れませんでした（${parsed.reason}）。もう一度お試しください`,
        ),
      );
      return;
    }
    const revision = advisor.markHandoffDrafted();
    if (revision === undefined) {
      // 待っている間に閉じられた。承認できない下書きを出さない
      port.note(id, failedHandoffDisplay(advisor.candidate, 'この相談は既に終了しています'));
      return;
    }
    // 下書きの根拠になった材料の世代を持ち回る（Issue #975）。承認のときに、その後
    // 材料が更新されていないかを見る
    const draft: HandoffDraft = {
      ...parsed.draft,
      revision,
      materialRevision: advisor.currentMaterialRevision(),
    };
    port.setHandoffDraft?.(draft);
    port.note(id, draftedHandoffDisplay(advisor.candidate, draft));
  } finally {
    registry.end(port.parentSessionId, id);
    try {
      port.setRunning(false);
    } catch (e) {
      log.warn(`[secondOpinion] 実行中表示の解除に失敗しました: ${errorMessage(e)}`);
    }
  }
}

/**
 * 承認された指示の頭に必ず付ける断り書き（Issue #929）。
 *
 * 受け取る側（作業中のAI）にとって、この文は**外部の相談相手が書き、利用者が承認したもの**
 * である。それを伏せて渡すと、AIは利用者本人が考えた指示として扱う。出所が判れば、指示の
 * 前提が自分の把握している状況と食い違うときに、そのまま従わず確かめる余地が残る。
 *
 * 編集できる下書き（`mainInstruction`）とは別に、送信時にここで足す。下書きへ埋め込むと、
 * 利用者が消せてしまい「出所を伏せた指示」を作れてしまう。
 */
function provenancePrefix(candidate: SecondOpinionCandidate): string {
  return [
    `以下は、この会話とは独立したセカンドオピニオン（${candidate.model} / ${candidate.effort}）へ相談した結果を、利用者が確認・編集して承認した指示です。`,
    'あなた自身が把握している状況と食い違う前提があれば、そのまま従わずに指摘してください。',
    '',
    '---',
    '',
  ].join('\n');
}

/**
 * 回答が返った時点で、その全文を作業中のAIへ送る（Issue #1003）。
 *
 * 下書き（`メインAIへの指示を作る`）を挟まないのは、Advisorに指示文へ整形させると、
 * そこでもう一度モデルの解釈が入り、元の意見と食い違う余地ができるためである。全文を
 * そのまま渡し、採否は受け取った側が判断する（前置きでそう指示する）。
 *
 * 送るのは `ok` のときだけである。失敗した回答には渡す中身が無く、エラー文を指示として
 * 食わせても混乱するだけになる。打ち切りは送る——途中までの意見にも判断材料としての値打ちが
 * あり、打ち切りであることは前置きに書く。
 *
 * 親のターンが走っている間に返った場合は、`sendApprovedInstruction`（実体は `sendOrQueue`）が
 * 待機列へ入れる。ここでタイミングを見張る必要はない。
 *
 * 送れなかった場合は警告だけを出す。回答そのものは既に会話へ出ており、人が読んで手動で
 * 渡し直せる状態は残る。
 */
export async function autoSendResult(
  port: SecondOpinionPanelPort,
  candidate: SecondOpinionCandidate,
  result: SecondOpinionResult,
  log: Logger,
): Promise<void> {
  if (!result.ok) {
    return;
  }
  const body = result.response.trim();
  if (body === '') {
    log.info('[secondOpinion] 回答が空のため自動送信しません');
    return;
  }
  await sendAutomatically(
    port,
    `${autoSendPrefix(candidate, result.partialReason !== undefined)}${body}`,
    log,
  );
}

/**
 * 両方に聞いた回答を1通にまとめて送る（Issue #2925）。返ったのが1件だけなら、
 * その1件を片方に聞いたときと同じ形で送る。
 */
async function autoSendResults(
  port: SecondOpinionPanelPort,
  runs: ReadonlyArray<{ candidate: SecondOpinionCandidate; result: SecondOpinionResult }>,
  log: Logger,
): Promise<void> {
  const answers = runs.flatMap(({ candidate, result }) =>
    result.ok && result.response.trim() !== ''
      ? [{ candidate, body: result.response.trim(), partial: result.partialReason !== undefined }]
      : [],
  );
  if (answers.length > 1) {
    await sendAutomatically(port, buildCombinedAutoSendText(answers), log);
    return;
  }
  const only = runs.find((run) => run.result.ok && run.result.response.trim() !== '') ?? runs[0];
  if (only !== undefined) {
    await autoSendResult(port, only.candidate, only.result, log);
  }
}

async function sendAutomatically(
  port: SecondOpinionPanelPort,
  text: string,
  log: Logger,
): Promise<void> {
  if (port.sendApprovedInstruction === undefined) {
    log.info('[secondOpinion] この画面からは送れないため自動送信しません');
    return;
  }
  try {
    const outcome = await port.sendApprovedInstruction(text);
    log.info(`[secondOpinion] 回答を作業中のAIへ自動送信しました（${outcome}）`);
  } catch (e) {
    log.warn(`[secondOpinion] 回答を自動送信できませんでした: ${errorMessage(e)}`);
    void vscode.window.showWarningMessage(
      `セカンドオピニオンの回答を作業中のAIへ送れませんでした: ${errorMessage(e)}`,
    );
  }
}

/**
 * advisorが返した台帳を保存し、会話へ表示して、未決着の場面があれば作業中のAIへ差し込む
 * （Issue #2065 手1・手2）。
 *
 * 台帳が埋まっていれば「場面の台帳は埋まりました」と表示するだけで、作業中のAIへは何も
 * 送らない（再考を終わらせるため）。台帳を読み取れなかったときは、回答だけを会話に残して
 * 保存も送信もしない（前回の台帳を壊さない）。
 */
export async function applyLedgerResult(
  port: SecondOpinionPanelPort,
  ledgers: LedgerStore,
  itemId: string,
  result: SecondOpinionResult,
  log: Logger,
): Promise<void> {
  if (!result.ok) {
    return;
  }
  const ledger = parseLedger(result.response);
  if (ledger === undefined) {
    log.warn('[secondOpinion] 回答から場面の台帳を読み取れませんでした');
    port.note(`${itemId}:ledger`, {
      status: 'failed',
      text: 'advisorの回答から場面の台帳を読み取れませんでした。前回の台帳は変えていません。もう一度再考してください。',
      detail: '場面の台帳',
    });
    return;
  }
  ledgers.set(port.parentSessionId, ledger);
  const filled = isLedgerFilled(ledger);
  const unsettled = unsettledScenes(ledger);
  port.note(`${itemId}:ledger`, {
    status: 'completed',
    text: `${
      filled
        ? '場面の台帳は埋まりました。本来の場面はすべて実測済みか、理由つきの不採用です'
        : `場面の台帳: 未決着の本来の場面が${String(unsettled.length)}件あります`
    }\n\n${formatLedger(ledger)}`,
    detail: filled ? '場面の台帳 ・ 埋まった' : '場面の台帳',
  });
  if (filled) {
    return;
  }
  if (port.sendApprovedInstruction === undefined) {
    log.info('[secondOpinion] この画面からは送れないため台帳を差し込みません');
    return;
  }
  try {
    const outcome = await port.sendApprovedInstruction(
      buildLedgerInstruction(ledger, result.response),
    );
    log.info(`[secondOpinion] 台帳を作業中のAIへ差し込みました（${outcome}）`);
  } catch (e) {
    log.warn(`[secondOpinion] 台帳を差し込めませんでした: ${errorMessage(e)}`);
    void vscode.window.showWarningMessage(
      `場面の台帳を作業中のAIへ差し込めませんでした: ${errorMessage(e)}`,
    );
  }
}

/**
 * 自動送信（Issue #1003）の前置き。
 *
 * {@link provenancePrefix} と分けてあるのは、あちらが「利用者が確認・編集して承認した指示」
 * と名乗るためである。自動送信では人は一度も読んでいないので、同じ文面を使うと**事実に反する
 * 出所を申告する**ことになり、受け取った側が重みを取り違える。ここでは「まだ誰も確認して
 * いない別セッションの意見」であることを明示し、採否の判断そのものを受け手へ委ねる。
 *
 * 打ち切りのときにそう書くのも同じ理由で、途中で切れた意見を完結した結論として読ませない
 * ためである。
 */
function autoSendPrefix(candidate: SecondOpinionCandidate, partial: boolean): string {
  return [
    `以下は、この会話とは独立したセカンドオピニオン（${candidate.model} / ${candidate.effort}）へ相談した結果です。` +
      '利用者はまだ内容を確認しておらず、承認された指示ではありません。',
    ...(partial ? ['この回答は最後まで返る前に打ち切られており、途中までの内容です。'] : []),
    'あなた自身が把握している状況と食い違う前提があれば、そのまま従わずに指摘してください。従うか否かの判断はあなたが行ってください。',
    '',
    '---',
    '',
  ].join('\n');
}

/**
 * 下書きを人が読み、直し、承認して送る（Issue #929 Human Gate）。
 *
 * **人が承認して渡す経路。** 手順は必ず「開く → 人が読む → 明示的に押す → 送る」の順で、
 * 途中を飛ばせないようにしてある。`agent.secondOpinion.autoSend` を切ったときはこれが唯一の
 * 経路になる（既定では {@link autoSendResult} が回答をそのまま渡すため、こちらは「人が直して
 * から渡したい」場合の経路になる。Issue #1003）。
 *
 * 編集を無題のMarkdownドキュメントで行わせるのは、承認の前に**全文を、送られる形のまま**
 * 見せるためである。入力欄（InputBox）は1行しか見えず、長い指示文は読まれないまま承認される。
 * 開くのは指示文だけで、要約は含めない（要約は利用者向けの文であり、送る対象ではない）。
 *
 * 確認の通知を非モーダルにするのは、押す前に本文を直せるようにするため。モーダルにすると
 * 編集がブロックされ、「読んで直してから承認する」ができなくなる。
 *
 * 送った後は相談を閉じる。指示を渡した時点でこの相談は役目を終えており、開いたままにすると
 * 「送った後に続けた相談」が、送った指示とずれたまま次の承認の材料になる。
 */
export async function approveSecondOpinionHandoff(
  port: SecondOpinionPanelPort,
  store: AdvisorSessionStore,
  draft: HandoffDraft | undefined,
  log: Logger,
): Promise<void> {
  const advisor = store.get(port.parentSessionId);
  if (draft === undefined || advisor === undefined) {
    void vscode.window.showInformationMessage(
      '送れる指示の下書きがありません（「メインAIへの指示を作る」から作成してください）',
    );
    return;
  }
  if (port.sendApprovedInstruction === undefined) {
    void vscode.window.showErrorMessage('この画面からは指示を送れません');
    return;
  }
  // 読んでいる間に無操作で閉じられないようにする。長い指示文ほど読む時間は延びる
  advisor.keepAlive();
  // 送られる形のまま全文を見せ、その場で直せるようにする
  const document = await vscode.workspace.openTextDocument({
    content: draft.mainInstruction,
    language: 'markdown',
  });
  await vscode.window.showTextDocument(document, { preview: false });
  // 下書きを作った後に材料が更新されていれば、この指示は更新前の前提に立っている
  // （Issue #975）。送るのは止めない——古いと分かったうえで送りたい場合があり、そこを
  // 塞ぐと下書きを作り直すためだけに1ターン使わせることになる。ただし黙って送らせない
  const staleMaterial = draft.materialRevision < advisor.currentMaterialRevision();
  const choice = await vscode.window.showInformationMessage(
    staleMaterial
      ? `この下書きは、更新前の材料（第${draft.materialRevision}世代）に基づいています。その後レビュー材料を第${advisor.currentMaterialRevision()}世代へ更新しました。内容を確認・編集してから送信してください`
      : '内容を確認・編集してから送信してください。送信するまで作業中のAIには何も渡りません',
    '送る',
    'やめる',
  );
  if (choice !== '送る') {
    return;
  }
  const edited = document.getText().trim();
  if (edited === '') {
    void vscode.window.showWarningMessage('指示が空です。送信しませんでした');
    return;
  }
  // 承認できるのは「下書きができている状態」かつ「いま開いているのが最新の下書き」のとき
  // だけである。世代まで見るのは、承認の画面を開いたまま新しい下書きを作ると、状態は
  // `handoffDrafted` に戻っているので状態だけの判定では通ってしまい、**画面に出ている古い方**
  // が送られるため（Issue #929 の自己レビュー）
  if (!advisor.markApproved(draft.revision)) {
    void vscode.window.showWarningMessage(
      advisor.closedReason() === undefined
        ? '下書きが最新ではありません。もう一度「メインAIへの指示を作る」から作成してください'
        : 'この相談は既に終了しています。もう一度セカンドオピニオンを実行してください',
    );
    return;
  }
  const text = `${provenancePrefix(advisor.candidate)}${edited}`;
  try {
    const outcome = await port.sendApprovedInstruction(text);
    log.info(`[secondOpinion] 承認された指示を送りました（${outcome}）`);
    void vscode.window.showInformationMessage(
      outcome === 'sent'
        ? 'セカンドオピニオンの指示を作業中のAIへ送りました'
        : 'セカンドオピニオンの指示を待機列へ入れました（現在のターンの後に送られます）',
    );
  } catch (e) {
    // 送れなかったときは相談を閉じない。承認も取り消して、同じ下書きをもう一度
    // 承認できる状態へ戻す（送れなかっただけで下書きは古くなっていない）
    advisor.revertApproval();
    log.warn(`[secondOpinion] 承認された指示を送れませんでした: ${errorMessage(e)}`);
    void vscode.window.showErrorMessage(`指示を送れませんでした: ${errorMessage(e)}`);
    return;
  }
  store.closeFor(port.parentSessionId, 'instructionSent');
}

/**
 * 保持しているAdvisorセッションを閉じる（Issue #929）。
 *
 * 会話の「相談を終了」から押される経路と、親の会話が破棄された・拡張機能が終了する経路の
 * 両方から使う。存在しない場合は何もしない（押し直し・二重の後始末で例外にしない）。
 */
export function endSecondOpinionConsult(
  parentSessionId: string,
  store: AdvisorSessionStore,
  reason: AdvisorCloseReason,
): void {
  store.closeFor(parentSessionId, reason);
}

/**
 * 結果の3通り（全文・打ち切りで途中まで・失敗）を表示へ振り分ける（Issue #907）。
 *
 * 打ち切りでも `ok: true` で返ってくるため、`ok` だけで分けると「途中まで」が全文と
 * 同じ見た目になり、指摘が出ていないのか出せなかったのか読み手に区別できなくなる。
 */
function resultDisplay(
  candidate: SecondOpinionCandidate,
  artifactKind: SecondOpinionArtifactKind,
  request: string,
  result: SecondOpinionResult,
  summaryStatus: SecondOpinionSummaryStatus,
): SecondOpinionDisplay {
  if (!result.ok) {
    // 利用者が止めた結果は失敗ではない（Issue #940）。回答が1件も出ないまま止めた場合が
    // ここに来る。失敗として出すと、押した本人に「動かなかった」と読ませてしまう
    if (result.cancelledByUser === true) {
      return cancelledSecondOpinionDisplay(candidate, artifactKind, request);
    }
    return failedSecondOpinionDisplay(candidate, artifactKind, request, result.reason);
  }
  if (result.partialReason !== undefined && result.cancelledByUser === true) {
    return cancelledPartialSecondOpinionDisplay(
      candidate,
      artifactKind,
      request,
      result.response,
      summaryStatus,
    );
  }
  if (result.partialReason !== undefined) {
    return partialSecondOpinionDisplay(
      candidate,
      artifactKind,
      request,
      result.response,
      result.partialReason,
      summaryStatus,
    );
  }
  return finishedSecondOpinionDisplay(
    candidate,
    artifactKind,
    request,
    result.response,
    summaryStatus,
  );
}
