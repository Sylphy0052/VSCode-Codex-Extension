import { judge, type ReflexAnswer, type ReflexJudgeDeps } from '../reflex/reflexJudge';
import { CLAUDE_EFFORTS } from '../claude/types';
import type { EffortName, ModelLevel } from './handoffRouter';

/**
 * 作業の変わり目でmodelとeffortを自動で切り替えるための判定（Issue #2844）。
 *
 * 送る直前に、軽量モデルへ「会話の動き」「難しさ」「推論の深さ」をまとめて1回だけ聞く。
 * 変わり目かどうかと、使う段・effortの決定はここの規則で行い、モデルには選ばせない。
 * 質問文と境目は `docs/decisions/2026-12-25-task-based-model-effort-selection.md` の測定で決めた。
 */

/** 判定の待ち時間の上限。順番待ちを含む。 */
export const TASK_PROFILE_TIMEOUT_MS = 20_000;
/** 判定に渡す、直前の応答の末尾の長さ。 */
export const TASK_PROFILE_ANSWER_CHARS = 1_500;

const BOUNDARY_MIN = 0.5;
const TOP_LEVEL_MIN = 0.5;
const UPPER_LEVELS_MIN = 0.4;
/** 会話の最初は手がかりが少ないので、上の段へ倒しやすくする。 */
const UPPER_LEVELS_MIN_AT_START = 0.15;
const ROUTINE_MIN = 0.5;
const HIGH_EFFORT_MIN = 0.5;
const XHIGH_EFFORT_MIN = 1.5;
/** 確率の足し算の丸め誤差で、境目ちょうどの値を落とさないための幅。 */
const ROUNDING = 1e-9;

const SITUATION =
  'コーディング支援のエージェントとの会話へ、利用者がこれから指示を送る。この会話は、プログラムの作業のほか、文書の執筆・調査・レビューにも使う。その指示をやり遂げるのに、どれだけ強いモデルと深い推論が要るかを見積もるために、作業の性質を答える。作業そのものは行わない。状態には、直前のアシスタントの応答の末尾と、これから送る指示が入っている。指示が「はい」「進めて」のように短いときは、直前の応答が何を提案していたかで判断する。';

/** 会話の動きの選択肢と、画面に出す短い名前。先頭だけが「続き」。 */
const MOVES = [
  {
    option: '進行中の作業を続けさせる・状況を尋ねる・確認に答えるだけで、新しい作業は始まらない',
    label: '続き',
  },
  { option: '決まった案や計画を、実行に移す', label: '決まった案の実行' },
  {
    option: '終わった作業や出てきた結果に、不具合・修正・やり直しを求める',
    label: '結果への修正の注文',
  },
  { option: '新しい依頼を出す、または次の課題へ移る', label: '新しい依頼' },
] as const;

const LEVELS = [
  { option: '定型・機械的な作業で、迷う所が無い', label: '定型' },
  { option: '範囲と進め方が決まっていて、順に進めればできる', label: '進め方が決まっている' },
  {
    option: '設計・構成・原因の調査・方針の比較など、考えて決めることが要る',
    label: '考えて決めることが要る',
  },
  {
    option:
      '特に難しい。広い範囲の作り直しや、手がかりの乏しい原因の調査、取り返しのつかない判断など、最上位のモデルが要る',
    label: '特に難しい',
  },
] as const;

const DEPTHS = ['medium', 'high', 'xhigh'] as const satisfies readonly EffortName[];

/** 質問ごとの確率。読めなかった質問は`undefined`。並びは`MOVES`・`LEVELS`・`DEPTHS`と同じ。 */
export interface TaskProfileReading {
  moves: readonly number[] | undefined;
  levels: readonly number[] | undefined;
  depths: readonly number[] | undefined;
}

export type TaskProfileVerdict =
  /** 前の作業の続き。modelもeffortも変えない。 */
  | { kind: 'continue' }
  /** 決めるのに要る答えが読めなかった。 */
  | { kind: 'unreadable' }
  | { kind: 'boundary'; level: ModelLevel; effort: EffortName; reason: string };

const atLeast = (value: number, min: number): boolean => value >= min - ROUNDING;

function scoreOf(answer: ReflexAnswer | undefined): readonly number[] | undefined {
  return answer?.kind === 'score' ? answer.probabilities : undefined;
}

/** 送る指示を判定する。順番待ちを含めて時間を切り、失敗と停止は`undefined`。 */
export async function judgeTaskProfile(
  deps: ReflexJudgeDeps,
  input: { text: string; lastAnswer: string | undefined },
): Promise<TaskProfileReading | undefined> {
  const limit = AbortSignal.timeout(TASK_PROFILE_TIMEOUT_MS);
  const answers = await judge(
    {
      ...deps,
      timeoutMs: TASK_PROFILE_TIMEOUT_MS,
      signal: deps.signal === undefined ? limit : AbortSignal.any([deps.signal, limit]),
    },
    {
      situation: SITUATION,
      state: buildState(input),
      questions: [
        {
          kind: 'choice',
          question: 'これから送る指示は、会話をどう動かすか',
          options: MOVES.map((move) => move.option),
        },
        {
          kind: 'score',
          question: 'この指示から始まる作業の難しさ',
          levels: LEVELS.map((level) => level.option),
        },
        { kind: 'score', question: '要る推論の深さ', levels: DEPTHS },
      ],
      caller: '作業でモデル切替',
      priority: 'human',
    },
  );
  if (answers === undefined) {
    return undefined;
  }
  const [move, level, depth] = answers;
  return {
    moves:
      move?.kind === 'choice' ? MOVES.map((m) => move.probabilities[m.option] ?? 0) : undefined,
    levels: scoreOf(level),
    depths: scoreOf(depth),
  };
}

function buildState(input: { text: string; lastAnswer: string | undefined }): string {
  const answer = [...(input.lastAnswer ?? '')].slice(-TASK_PROFILE_ANSWER_CHARS).join('');
  return [
    '### 直前のアシスタントの応答の末尾',
    answer.trim() === '' ? '（まだ無い）' : answer,
    '',
    '### これから送る指示',
    input.text.trim() === '' ? '（本文なし。画像だけを送る）' : input.text,
  ].join('\n');
}

/** 確率から、変わり目かどうかと、使う段・effortを決める。 */
export function decideTaskProfile(
  reading: TaskProfileReading,
  isConversationStart: boolean,
): TaskProfileVerdict {
  const { moves, levels, depths } = reading;
  if (!isConversationStart) {
    if (moves === undefined) {
      return { kind: 'unreadable' };
    }
    const change = moves.slice(1).reduce((sum, p) => sum + p, 0);
    if (!atLeast(change, BOUNDARY_MIN)) {
      return { kind: 'continue' };
    }
  }
  if (levels === undefined || depths === undefined) {
    return { kind: 'unreadable' };
  }
  const level = levelOf(levels, isConversationStart);
  return {
    kind: 'boundary',
    level,
    effort: effortOf(depths),
    reason: `${isConversationStart ? '会話の最初' : moveLabel(moves ?? [])}・${LEVELS[level - 1]?.label ?? ''}`,
  };
}

/** 「続き」を除いて最も確率の高い動きの名前。 */
function moveLabel(moves: readonly number[]): string {
  const changes = MOVES.slice(1).map((move, i) => ({ label: move.label, p: moves[i + 1] ?? 0 }));
  return changes.reduce((best, move) => (move.p > best.p ? move : best)).label;
}

function levelOf(levels: readonly number[], isConversationStart: boolean): ModelLevel {
  const [routine = 0, , upper = 0, top = 0] = levels;
  if (atLeast(top, TOP_LEVEL_MIN)) {
    return 4;
  }
  if (atLeast(upper + top, isConversationStart ? UPPER_LEVELS_MIN_AT_START : UPPER_LEVELS_MIN)) {
    return 3;
  }
  return atLeast(routine, ROUTINE_MIN) ? 1 : 2;
}

function effortOf(depths: readonly number[]): EffortName {
  const expected = depths.reduce((sum, p, i) => sum + p * i, 0);
  if (atLeast(expected, XHIGH_EFFORT_MIN)) {
    return 'xhigh';
  }
  return atLeast(expected, HIGH_EFFORT_MIN) ? 'high' : 'medium';
}

/** 作業の指示ではない、CLIの組み込みコマンド。`/init`や`/review`、skillは作業なので含めない。 */
const CLI_COMMAND =
  /^\s*\/(?:add-dir|agents|clear|compact|config|context|cost|doctor|effort|exit|export|fast|help|hooks|ide|login|logout|mcp|memory|model|output-style|permissions|plugin|quit|release-notes|rename|resume|rewind|status|statusline|usage)(?:\s|$)/;

/** 判定に回さない入力か。 */
export function isCliCommand(text: string): boolean {
  return CLI_COMMAND.test(text);
}

/**
 * CLIへ直接打ってmodelかeffortを手で変える入力なら、指定した値を返す。`default`や`auto`など、
 * 起動の引数に使えない値は「既定」（空文字）にする。
 */
export function profileFromCommand(text: string): { model?: string; effort?: string } | undefined {
  const [, kind, value = ''] = /^\s*\/(model|effort)\s+(\S+)/.exec(text) ?? [];
  if (kind === undefined) {
    return undefined;
  }
  if (kind === 'model') {
    return { model: value === 'default' ? '' : value };
  }
  return { effort: CLAUDE_EFFORTS.some((effort) => effort === value) ? value : '' };
}

const percents = (values: readonly number[] | undefined): string =>
  values === undefined ? '不明' : values.map((v) => v.toFixed(2)).join('/');

/** ログに残す確率。指示と応答の本文は含めない。 */
export function describeReading(reading: TaskProfileReading): string {
  return `動き=${percents(reading.moves)} 難しさ=${percents(reading.levels)} 深さ=${percents(reading.depths)}`;
}
