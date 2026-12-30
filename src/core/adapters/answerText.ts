import type { Question } from '../../shared/model';

/** 質問への答えを、発言の形にした文。 */
export const answerText = (questions: Question[], answers: Record<string, string[]>): string =>
  `質問への答え:\n${questions
    .map((q) => `- ${q.text} → ${(answers[q.id] ?? []).join(', ')}`)
    .join('\n')}`;
