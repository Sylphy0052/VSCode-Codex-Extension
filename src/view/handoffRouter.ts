import { effortsFor, type ModelInfo } from '../codex/modelCatalog';
import type { HeadlessProvider } from '../loop/headlessCli';

/**
 * 引き継ぎ先セッションのmodel / effortを、作業の見立て（assessment）から決める（Issue #1082）。
 *
 * 見立てそのものはCLIのヘッドレス実行に出させる（`handoffClassifier.ts`）が、**LLMには
 * model / effortを選ばせない**。LLMが返すのは作業の性質を5つの軸で測った数値だけで、
 * それをどのモデル・どのeffortに割り当てるかはここの決定論的な規則で決める。意味の理解は
 * LLM、方針の適用はコード、という分担にしておくと、割り当てを変えたいときにプロンプトを
 * いじらず済み、LLMが勝手に最上位モデルを指名することも起きない。
 *
 * effortとmodelは別の軸で決める。effortは「どれだけ深く考えるか」（difficulty）、modelは
 * 「どれだけ広く・曖昧で・危険で・自律的か」（scope / ambiguity / risk / autonomy）。この
 * 分離があると「モデルは上げないが深く考えさせる」（Sonnet / xhigh、GPT-6.1-Sol / xhigh）と
 * 「深く考える必要は無いが広い」（Opus / high、Sol / high）を区別できる。
 */

/** 各軸の値。0が最も軽い。 */
export type AssessmentScore = 0 | 1 | 2;

/**
 * 作業の種類。分類器が勝手に新しい分類を作れないよう、ここに列挙したものだけを受け付ける。
 */
export const TASK_TYPES = [
  'research',
  'knowledge',
  'spec',
  'planning',
  'task_decomposition',
  'implementation',
  'bugfix',
  'debugging',
  'refactoring',
  'testing',
  'review_spec',
  'review_impl',
  'security_review',
  'release',
  'pr',
] as const;
export type TaskType = (typeof TASK_TYPES)[number];

/** LLMが返す見立て。数値はすべて0〜2。 */
export interface TaskAssessment {
  taskType: TaskType;
  /** 0=定型・局所、1=複数ステップ、2=深い推論・原因不明・複雑なアルゴリズム。 */
  difficulty: AssessmentScore;
  /** 0=1コンポーネント、1=数ファイルか1サブシステム、2=リポジトリ横断。 */
  scope: AssessmentScore;
  /** 0=要件が明確、1=設計判断が要る、2=問題の定義自体を整理する必要がある。 */
  ambiguity: AssessmentScore;
  /** 0=低リスク、1=互換性・データ・運用への影響、2=security / auth / production / migration。 */
  risk: AssessmentScore;
  /** 0=指示どおり実行、1=実装の詳細を選ぶ、2=分析・設計・実行まで自律。 */
  autonomy: AssessmentScore;
  /** 分類器の自信。0〜1。判定には使わず、理由として残すだけ。 */
  confidence: number;
  reasons: string[];
  /**
   * 今この場で新しいセッションへ切り替えても失うものが無いか（Issue #1090）。
   *
   * 「作業が完結したか」ではなく「新しいセッションがtranscriptとポインタファイルから続きを
   * 始められるか」。途中の議論・未回答の質問・出しかけの成果物があれば `false`。読めなかった
   * ときは `false`（＝切り替えない）へ倒す。
   */
  switchSafe: boolean;
  /** `switchSafe` の根拠を1文で。ポインタファイルとログへ出す。 */
  switchReason: string;
  /**
   * 直前のアシスタント応答が、セッションの切り替え・引き継ぎを自分から提案しているか
   * （Issue #1097）。
   *
   * `CLAUDE.md` / `AGENTS.md` の「セッション切替」規約に従い、アシスタントが「実装は別
   * セッション推奨」「次は新チャットへ引き継ぐ」と述べることがある。この提案は残量にも
   * model/effortの変化にも表れないため、独立した契機として扱う。
   *
   * 判定を正規表現ではなくLLMに任せるのは、言い回しが「/clear して続きを」「handoffして」
   * のようにぶれ、パターンでは漏れと誤検知の両方が出るため。読めなかったときは `false`
   * （＝提案は無かった）へ倒す。
   */
  handoffSuggested: boolean;
  /** `handoffSuggested` の根拠を1文で。提案が無ければ空。 */
  handoffSuggestReason: string;
  /**
   * 直前のアシスタント応答が、ユーザーへ質問して回答を待った状態で終わっているか
   * （Issue #1191）。
   *
   * `switchSafe` と別に持つのは、`assistantSuggested` の契機が `switchSafe` を参照しない
   * ため（Issue #1097）。「この方針でよいか。よければ新セッションで実装する」のように提案と
   * 質問が同じ応答に並ぶと、`switchSafe` が false でも提案だけで発火してしまう。
   *
   * 決定論の検知（`endsWithUserQuestion`）が末尾行しか見ないのに対し、こちらは質問の後に
   * 補足が続く応答も拾える。読めなかったときは `false`（＝回答待ちではない）へ倒す。素通り
   * させる側だが、欠損で毎回止まると引き継ぎが動かなくなるため、既存の欠損時の扱いに合わせる。
   */
  awaitingUserAnswer: boolean;
  /** `awaitingUserAnswer` の根拠を1文で。回答待ちでなければ空。 */
  awaitingUserAnswerReason: string;
}

/**
 * modelを変えるとき、今のcontextがこのトークン数以下ならその場で切り替え、超えるなら引き継ぐ
 * （Issue #1752）。modelを変えるとプロンプトキャッシュが切れ、載っているcontextの全量を
 * 再キャッシュすることになる。軽いうちはその費用が小さく、新しいタブを開くより安い。
 * 境目は暫定の値。実測（引き継ぎのログ）で見直す。
 */
export const MODEL_SWITCH_IN_PLACE_MAX_CONTEXT_TOKENS = 50_000;

/** model変更の扱い。`none` は変更なし。 */
export type ProfileChangeAction = 'none' | 'switchInPlace' | 'handoff';

/**
 * 引き継ぎ先の解決結果が今の設定と実質的にmodelが違うか（Issue #1090の `profileChanged`）。
 *
 * effortだけの違いは含めない（Issue #1752）。Opus 5.5・Sonnet 5.5はeffortを
 * 変えてもキャッシュが残るので、その場で変えれば済み、引き継ぐ理由にならない。
 */
export function isProfileChange(current: HandoffProfile, next: HandoffProfile): boolean {
  return current.model !== next.model;
}

/**
 * model変更をその場で行うか引き継ぐか。contextの量が分からないときは引き継ぎへ倒す
 * （軽いと決めつけて重いcontextのキャッシュを捨てるより、従来どおりの動作を保つ）。
 */
export function decideProfileChangeAction(
  current: HandoffProfile,
  next: HandoffProfile,
  usedTokens: number | undefined,
): ProfileChangeAction {
  if (!isProfileChange(current, next)) {
    return 'none';
  }
  return usedTokens !== undefined && usedTokens <= MODEL_SWITCH_IN_PLACE_MAX_CONTEXT_TOKENS
    ? 'switchInPlace'
    : 'handoff';
}

export function isAssessmentScore(value: unknown): value is AssessmentScore {
  return value === 0 || value === 1 || value === 2;
}

export function isTaskType(value: unknown): value is TaskType {
  return typeof value === 'string' && (TASK_TYPES as readonly string[]).includes(value);
}

/**
 * モデルの並び（軽い順、Issue #2843）。カタログ（`ModelInfo`）は序列を持たないため、系統名で
 * 並べる。版の数字は書かず、同じ系統では一覧の中の最新版を選ぶ（`pickFamilyModel`）。
 * haikuは載せない——引き継ぎ先は「続きの作業をする側」であり、Claudeの最下位モデルまで落とさない。
 */
export const MODEL_LADDERS: Record<HeadlessProvider, readonly string[]> = {
  claude: ['sonnet', 'opus', 'fable'],
  codex: ['luna', 'terra', 'sol', 'astra'],
};

/** 難しさの4段。1=定型、2=進め方が決まっている、3=考えて決めることが要る、4=特に難しい。 */
export type ModelLevel = 1 | 2 | 3 | 4;

/** 段ごとの、コスト方針が `balanced` のときの並びの位置（`MODEL_LADDERS`の添字）。 */
const LADDER_POSITIONS: Record<HeadlessProvider, Record<ModelLevel, number>> = {
  claude: { 1: 0, 2: 0, 3: 1, 4: 2 },
  codex: { 1: 0, 2: 1, 3: 2, 4: 3 },
};

/** Claude Codeで `full` 以外が使える並びの上限。Fableは費用が大きいため `full` だけが使う。 */
const CLAUDE_CAPPED_POSITION = 1;

/**
 * 使うeffortを低い順に並べたもの。difficultyの0 / 1 / 2は `medium` / `high` / `xhigh` に対応し、
 * `low` はコスト方針で下げたときだけ使う。
 *
 * `max` は載せない（diminishing returnsの可能性がある）。人が `agent.autoHandoff.effort` で
 * 明示すれば使える。
 */
export const EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh'] as const;
export type EffortName = (typeof EFFORT_LADDER)[number];

const DIFFICULTY_EFFORTS: Record<AssessmentScore, EffortName> = {
  0: 'medium',
  1: 'high',
  2: 'xhigh',
};

/**
 * 引き継ぎ先へどれだけコストを掛けてよいかの方針（Issue #1214、#2843）。低い順。
 *
 * 見立て（assessment）から段とeffortを決めた後で、`low` はmodelとeffortを1段下げ、`full` は
 * 1段上げる。`balanced` はそのまま。分類器のプロンプトには触れない。判定の意味（この作業は
 * どれだけ重いか）と予算の都合（いまどれだけ払えるか）は別の話で、後者のために前者を歪めると、
 * 方針を戻したときに元の判定へ戻らなくなる。
 */
export const COST_PRESETS = ['low', 'balanced', 'full'] as const;
export type CostPreset = (typeof COST_PRESETS)[number];

export function isCostPreset(value: unknown): value is CostPreset {
  return typeof value === 'string' && (COST_PRESETS as readonly string[]).includes(value);
}

/** コスト方針が段を動かす幅。 */
const PRESET_SHIFT: Record<CostPreset, number> = { low: -1, balanced: 0, full: 1 };

/** 引き継ぎ先のmodel / effort。 */
export interface HandoffProfile {
  model: string;
  effort: string;
}

/** 見立てからの解決結果。`reasons` には補正の内訳を残す。 */
export interface ResolvedProfile extends HandoffProfile {
  level: ModelLevel;
  reasons: string[];
}

function clamp(value: number): AssessmentScore {
  return Math.max(0, Math.min(2, Math.round(value))) as AssessmentScore;
}

/**
 * 見立てに補正を掛ける。
 *
 * LLMの見立てを鵜呑みにせず、作業の種類から決まる最低線をここで保証する。security review
 * が「低リスク」と出ても危険側へ倒す、debugging が「定型」と出ても深く考えさせる、など。
 * 直前のターンが失敗しているときはdifficultyを1段上げる（同じ重さで再挑戦させても同じ
 * ところで失敗する）。
 */
export function applyCorrections(
  assessment: TaskAssessment,
  context: { turnFailed: boolean },
): { assessment: TaskAssessment; notes: string[] } {
  const notes: string[] = [];
  const { scope, autonomy } = assessment;
  let { difficulty, ambiguity, risk } = assessment;

  switch (assessment.taskType) {
    case 'security_review':
      if (risk < 2) {
        risk = 2;
        notes.push('security_review: risk=2');
      }
      break;
    case 'debugging':
      if (difficulty < 2) {
        difficulty = 2;
        notes.push('debugging: difficulty=2');
      }
      break;
    case 'spec':
    case 'planning':
      // 仕様・計画は「何を作るか」を決める作業で、要件が明確でも設計判断は要る
      if (ambiguity < 1) {
        ambiguity = 1;
        notes.push(`${assessment.taskType}: ambiguity=1`);
      }
      break;
    default:
      break;
  }

  if (context.turnFailed) {
    const raised = clamp(difficulty + 1);
    if (raised !== difficulty) {
      difficulty = raised;
      notes.push(`previous attempt failed: difficulty=${difficulty}`);
    }
  }

  return {
    assessment: { ...assessment, difficulty, scope, ambiguity, risk, autonomy },
    notes,
  };
}

/** 深く考えないと危ない種類の作業。コスト方針が `low` でもeffortはhigh以上にする。 */
function needsHighEffort(assessment: TaskAssessment): boolean {
  return (
    assessment.taskType === 'debugging' ||
    assessment.taskType === 'security_review' ||
    assessment.taskType === 'review_spec' ||
    assessment.risk === 2
  );
}

/** effortをコスト方針で1段動かす。並びの端で止める。 */
function shiftEffort(effort: EffortName, preset: CostPreset): EffortName {
  const index = EFFORT_LADDER.indexOf(effort) + PRESET_SHIFT[preset];
  return EFFORT_LADDER[Math.max(0, Math.min(EFFORT_LADDER.length - 1, index))] ?? effort;
}

/**
 * scope / ambiguity / risk / autonomy の合計（0〜8）から、軽い・重いの2段へ。
 *
 * 会話ごとのモデルの自動選択（`autoModel.ts`、Issue #2426）が使う。引き継ぎ先の4段は `levelFor`。
 */
export function tierFor(assessment: TaskAssessment): { tier: number; score: number } {
  const score = assessment.scope + assessment.ambiguity + assessment.risk + assessment.autonomy;
  return { tier: score <= 2 ? 0 : 1, score };
}

/** 同じ4軸の合計から、引き継ぎ先の難しさの4段へ（0 / 1〜2 / 3〜6 / 7〜8）。 */
export function levelFor(assessment: TaskAssessment): { level: ModelLevel; score: number } {
  const { score } = tierFor(assessment);
  if (score === 0) {
    return { level: 1, score };
  }
  if (score <= 2) {
    return { level: 2, score };
  }
  return { level: score <= 6 ? 3 : 4, score };
}

/** `6.10` を `6.9` より新しいと扱うため、版は数の組として比べる。 */
function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

/**
 * 系統の最新版を一覧から選ぶ。無ければ `undefined`。
 *
 * Claude Codeの一覧は別名（`opus`など）で最新版を指せるのでそれを使う。Codexは
 * `gpt-<版>-<系統>` のうち版が最大のものを使う。
 */
export function pickFamilyModel(
  provider: HeadlessProvider,
  family: string,
  models: readonly ModelInfo[],
): string | undefined {
  if (provider === 'claude') {
    const exact = models.find((m) => m.slug.toLowerCase() === family);
    return (exact ?? models.find((m) => m.slug.toLowerCase().includes(family)))?.slug;
  }
  const pattern = new RegExp(`^gpt-(\\d+(?:\\.\\d+)*)-${family}$`, 'i');
  let latest: { slug: string; version: number[] } | undefined;
  for (const { slug } of models) {
    const version = pattern.exec(slug)?.[1]?.split('.').map(Number);
    if (
      version !== undefined &&
      (latest === undefined || compareVersions(version, latest.version) > 0)
    ) {
      latest = { slug, version };
    }
  }
  return latest?.slug;
}

/** 方針で動かした後の並びの位置。端で止め、Claude Codeは `full` 以外ならOpusで止める。 */
function ladderPosition(provider: HeadlessProvider, level: ModelLevel, preset: CostPreset): number {
  const top =
    provider === 'claude' && preset !== 'full'
      ? CLAUDE_CAPPED_POSITION
      : MODEL_LADDERS[provider].length - 1;
  return Math.max(0, Math.min(top, LADDER_POSITIONS[provider][level] + PRESET_SHIFT[preset]));
}

/**
 * モデルで実際に選べるeffortへ。求めた値が無ければ下の値を、それも無ければ上の値を使う。
 * effortの概念を持たないモデルでは空文字。
 */
function availableEffort(
  models: readonly ModelInfo[],
  model: string,
  effort: EffortName,
  fallbackEfforts?: readonly string[],
): string {
  const available =
    fallbackEfforts === undefined
      ? effortsFor([...models], model)
      : effortsFor([...models], model, fallbackEfforts);
  const index = EFFORT_LADDER.indexOf(effort);
  const candidates = [
    ...EFFORT_LADDER.slice(0, index + 1).reverse(),
    ...EFFORT_LADDER.slice(index + 1),
  ];
  return candidates.find((e) => available.includes(e)) ?? '';
}

/** `selectProfile` への入力。 */
export interface ProfileRequest {
  provider: HeadlessProvider;
  level: ModelLevel;
  /** コスト方針で動かす前のeffort。 */
  effort: EffortName;
  preset: CostPreset;
  models: readonly ModelInfo[];
  /** 今のmodel / effort。並びのモデルが一覧に1つも無いときの据え置き先。 */
  current: HandoffProfile;
  /** カタログからeffort一覧を取れないときの退避先（Claude Codeは `CLAUDE_EFFORTS`）。 */
  fallbackEfforts?: readonly string[];
  /** 方針で動かした後に当てるeffortの下限。 */
  minEffort?: EffortName;
}

/**
 * 段とeffortの希望に、コスト方針とモデル一覧を当てて、CLIへ渡すmodel / effortを決める。
 *
 * **モデル名と版の静的な対応表は持たない。** 持つのは系統の順位だけで、実在するかどうかは
 * カタログに訊く。求めた系統が一覧に無ければ、並びの1つ下を順に探す。
 */
export function selectProfile(request: ProfileRequest): HandoffProfile & { notes: string[] } {
  const { provider, level, preset, models, current, minEffort } = request;
  const notes: string[] = [];
  const ladder = MODEL_LADDERS[provider];
  const position = ladderPosition(provider, level, preset);
  if (position !== ladderPosition(provider, level, 'balanced')) {
    notes.push(`コスト方針=${preset}: モデルを1段${preset === 'full' ? '上げる' : '下げる'}`);
  }

  let model: string | undefined;
  for (let i = position; i >= 0 && model === undefined; i -= 1) {
    model = pickFamilyModel(provider, ladder[i] ?? '', models);
    if (model !== undefined && i !== position) {
      notes.push(`${ladder[position] ?? ''}が一覧に無いため${ladder[i] ?? ''}を使う`);
    }
  }

  let effort = shiftEffort(request.effort, preset);
  if (effort !== request.effort) {
    notes.push(`コスト方針=${preset}: effortを${effort}にする`);
  }
  if (minEffort !== undefined && EFFORT_LADDER.indexOf(effort) < EFFORT_LADDER.indexOf(minEffort)) {
    effort = minEffort;
    notes.push(`effort floor: ${minEffort}`);
  }

  const chosen = model ?? current.model;
  return {
    model: chosen,
    effort: availableEffort(models, chosen, effort, request.fallbackEfforts),
    notes,
  };
}

function describeAssessment(assessment: TaskAssessment, score: number): string {
  return `${assessment.taskType} difficulty=${assessment.difficulty} scope=${assessment.scope} ambiguity=${assessment.ambiguity} risk=${assessment.risk} autonomy=${assessment.autonomy} (model score=${score})`;
}

/**
 * 見立てをmodel / effortへ解決する。
 *
 * @param current 引き継ぎ元のmodel / effort。並びのモデルが一覧に無いときの据え置き先
 * @param preset コスト方針（Issue #1214）
 * @param fallbackEfforts カタログからeffort一覧を取れないときの退避先（Claude Codeは `CLAUDE_EFFORTS`）
 */
export function resolveProfile(
  provider: HeadlessProvider,
  raw: TaskAssessment,
  context: { turnFailed: boolean },
  models: readonly ModelInfo[],
  current: HandoffProfile,
  preset: CostPreset,
  fallbackEfforts?: readonly string[],
): ResolvedProfile {
  const corrected = applyCorrections(raw, context);
  const assessment = corrected.assessment;
  const { level, score } = levelFor(assessment);
  const selected = selectProfile({
    provider,
    level,
    effort: DIFFICULTY_EFFORTS[assessment.difficulty],
    preset,
    models,
    current,
    ...(fallbackEfforts === undefined ? {} : { fallbackEfforts }),
    ...(needsHighEffort(assessment) ? { minEffort: 'high' as const } : {}),
  });

  return {
    model: selected.model,
    effort: selected.effort,
    level,
    reasons: [describeAssessment(assessment, score), ...corrected.notes, ...selected.notes],
  };
}

/**
 * オーケストレータの工程の推奨値（Issue #2031）。引き継ぎ先の4段（#2843）は使わず、2段のままにする。
 *
 * 工程は確認なしで自動開始できるため、Fable・Astraを持ち込まない（#1803）。上位はCodexなら
 * CLIの既定モデル（分からなければSol）、Claude CodeならOpus。コスト方針は `low` のときだけ
 * effortをhighまでに抑える。
 */
export function resolveStageProfile(
  provider: HeadlessProvider,
  raw: TaskAssessment,
  context: { turnFailed: boolean },
  models: readonly ModelInfo[],
  current: HandoffProfile,
  preset: CostPreset,
  fallbackEfforts?: readonly string[],
): ResolvedProfile {
  const corrected = applyCorrections(raw, context);
  const assessment = corrected.assessment;
  const { tier, score } = tierFor(assessment);
  const level: ModelLevel = tier === 0 ? 1 : 3;
  const family = MODEL_LADDERS[provider][LADDER_POSITIONS[provider][level]] ?? '';
  const defaultModel = tier === 0 ? undefined : models.find((m) => m.isDefault === true)?.slug;
  const model = defaultModel ?? pickFamilyModel(provider, family, models) ?? current.model;

  const notes: string[] = [];
  let effort = DIFFICULTY_EFFORTS[assessment.difficulty];
  if (preset === 'low' && effort === 'xhigh') {
    effort = 'high';
    notes.push('コスト方針=low: effortをhighへ制限');
  }
  if (effort === 'medium' && needsHighEffort(assessment)) {
    effort = 'high';
    notes.push('effort floor: high');
  }

  return {
    model,
    effort: availableEffort(models, model, effort, fallbackEfforts),
    level,
    reasons: [describeAssessment(assessment, score), ...corrected.notes, ...notes],
  };
}
