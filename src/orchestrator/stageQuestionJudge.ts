import { ASK_USER_QUESTION_NONE_OPTION } from '../chat/autoReplyReflex';
import { bestChoiceProbability, choiceAnswer, describeReflexChoice } from '../reflex/reflexAnswer';
import { judge, normalizeReflexLabel, type ReflexJudgeDeps } from '../reflex/reflexJudge';
import {
  judgeRoadmapQuestion,
  type RoadmapAskArgs,
  type RoadmapQuestionVerdict,
} from './roadmapQuestionMcp';
import {
  describePerspectiveAnswers,
  failedPerspectives,
  formatReconsiderState,
  RECONSIDER_OPTION,
  reconsiderChoiceGuidance,
  reconsiderNoulQuestions,
  type ReconsiderVerdict,
  type StageReconsiderContext,
} from './stageQuestionReconsider';
import { sanitizeInlineText } from './untrustedText';

/**
 * 工程セッションの選択肢のある質問のReflex判定（Issue #2237）。チャットの自動返信と共用の
 * `judgeAutoReplyAskUserQuestion`から分け、状態と選択肢を工程用に組み立てる。
 *
 * 照らす材料（`reconsider`）が無いとき（観点が全部外れた、同じ実行回で再考させ済み）は、従来の
 * `judgeRoadmapQuestion`と同じ判定をする。あるときは、選択肢に「どれでもない」と「再考させる」を
 * 足し、観点ごとの`noul`を同じ判定に並べる。
 */

/** 工程の質問の判定結果。関門の判定（`RoadmapQuestionVerdict`）に「再考させる」を足したもの。 */
export type StageQuestionVerdict = RoadmapQuestionVerdict | ReconsiderVerdict;

type StageJudgeQuestion = Pick<
  RoadmapAskArgs,
  'question' | 'reason' | 'options' | 'recommended' | 'evidence'
>;

/** 選択肢名の長さの上限。 */
const OPTION_MAX_LENGTH = 200;
/** 質問・理由・判断の材料の長さの上限。 */
const QUESTION_TEXT_MAX_LENGTH = 1_000;

export async function judgeStageQuestion(
  deps: ReflexJudgeDeps,
  question: StageJudgeQuestion,
  threshold: number,
  reconsider?: StageReconsiderContext,
): Promise<StageQuestionVerdict> {
  if (reconsider === undefined) {
    return judgeRoadmapQuestion(deps, question, threshold);
  }
  // 選択肢は工程セッション（外部）由来のため1行化する。判定の答えは整形後の名前で返るので、
  // 元の名前へは並びの位置で戻す。整形後に重なる・足す選択肢と重なるなら、観点を外して従来どおり判定する
  const labels = question.options.map((label) => sanitizeInlineText(label, OPTION_MAX_LENGTH));
  const keys = [...labels, ASK_USER_QUESTION_NONE_OPTION, RECONSIDER_OPTION].map(
    normalizeReflexLabel,
  );
  if (new Set(keys).size !== keys.length) {
    return judgeRoadmapQuestion(deps, question, threshold);
  }
  const options = [...labels, ASK_USER_QUESTION_NONE_OPTION, RECONSIDER_OPTION];
  const answers = await judge(deps, {
    caller: '工程の質問',
    situation: [
      'オーケストレーター（複数のAIエージェントの作業を指揮するAIエージェント）の配下で作業している工程セッションが、',
      '選択式の質問を出して回答を待っている。この質問に代わりに答えるか、人の判断へ回すか、答えずに考え直させるかを決めようとしている。',
      '状態には質問と、runの目的・taskの範囲・却下済みの案（あるものだけ）が入っている。',
    ].join(''),
    state: [buildQuestionState(question, labels), formatReconsiderState(reconsider)].join('\n'),
    questions: [
      {
        kind: 'choice',
        question: [
          '状態の「質問」に、目的とtaskの範囲を踏まえてどの選択肢で答えるか。',
          `どの選択肢も合わない、または選択肢に無い答えを書く必要があるときは「${ASK_USER_QUESTION_NONE_OPTION}」を選ぶ。`,
          reconsiderChoiceGuidance(reconsider),
        ].join(''),
        options,
      },
      ...reconsiderNoulQuestions(reconsider),
    ],
  });
  const choice = choiceAnswer(answers?.[0]);
  if (answers === undefined || choice === undefined) {
    return { kind: 'human', summary: 'Reflexで判定できなかった' };
  }
  const perspectiveAnswers = answers.slice(1);
  const summary = [
    describeReflexChoice(options, choice.probabilities),
    `観点: ${describePerspectiveAnswers(reconsider, perspectiveAnswers)}`,
  ].join(' / ');
  const p = bestChoiceProbability(choice);
  if (choice.best === RECONSIDER_OPTION) {
    const failed = failedPerspectives(reconsider, perspectiveAnswers);
    // 外れた観点を理由にして返すので、観点のどれも外れていなければ人の判断へ回す
    return p >= threshold && failed.length > 0
      ? { kind: 'reconsider', perspectives: failed, summary }
      : { kind: 'human', summary };
  }
  const index = labels.indexOf(choice.best);
  const label = question.options[index];
  return label !== undefined && p >= threshold
    ? { kind: 'answer', answer: label, summary }
    : { kind: 'human', summary };
}

function buildQuestionState(question: StageJudgeQuestion, labels: readonly string[]): string {
  return [
    '### 質問',
    '',
    `質問: ${sanitizeInlineText(question.question, QUESTION_TEXT_MAX_LENGTH)}`,
    `判断が必要になった理由: ${sanitizeInlineText(question.reason, QUESTION_TEXT_MAX_LENGTH)}`,
    ...(question.evidence === undefined
      ? []
      : [`判断の材料: ${sanitizeInlineText(question.evidence, QUESTION_TEXT_MAX_LENGTH)}`]),
    '選択肢:',
    ...labels.map((label) => `- ${label}`),
    '',
  ].join('\n');
}
