/** 質問と答えの中の認証情報を伏せる。 */
import type { Answer, Question } from '../shared/model';
import { redact } from './redact';

/** 残す形の答え。書かれた認証情報は伏せる。CLIへも伏せた形で届く。 */
export function keep(answer: Answer): Answer {
  if (answer.kind === 'plan') return { ...answer, comment: redact(answer.comment) };
  if (answer.kind === 'permission') return answer;
  const answers = Object.entries(answer.answers).map(([id, values]) => [id, values.map(redact)]);
  return { kind: 'question', answers: Object.fromEntries(answers) as Record<string, string[]> };
}

/** 伏せて見せる形の質問。 */
export function redactQuestion(question: Question): Question {
  const labels = question.options.map((o) => redact(o.label));
  return {
    ...question,
    text: redact(question.text),
    options: question.options.map(({ description }, i) => {
      const label = labels[i] ?? '';
      // 伏せたら同じ文になった選択肢を、選び分けられるようにする
      const isUnique = labels.indexOf(label) === labels.lastIndexOf(label);
      return {
        label: isUnique ? label : `${label}（${i + 1}）`,
        ...(description === undefined ? {} : { description: redact(description) }),
      };
    }),
  };
}
