import type { Answer, Question } from '../shared/model';
import { redactQuestion } from './redactItems';

/** 答えを待つ質問。伏せる前の文は、答えをCLIへ返すときだけ使い、保存しない。 */
export class AskedQuestions {
  private readonly asked = new Map<string, { original: Question[]; shown: Question[] }>();

  /** 画面と記録に出す、伏せた質問を返す。 */
  add(id: string, original: Question[]): Question[] {
    const shown = original.map(redactQuestion);
    this.asked.set(id, { original, shown });
    return shown;
  }
  delete(id: string): void {
    this.asked.delete(id);
  }
  clear(): void {
    this.asked.clear();
  }

  /** 伏せて見せた選択肢を、CLIが知っている元の文へ戻す。 */
  toOriginal<T extends Exclude<Answer, { kind: 'plan' }>>(id: string, answer: T): T {
    const questions = this.asked.get(id);
    if (answer.kind !== 'question' || questions === undefined) return answer;
    const answers = Object.entries(answer.answers).map(([key, values]) => {
      const at = questions.shown.findIndex((q) => q.id === key);
      const restore = (value: string): string => {
        const picked = questions.shown[at]?.options.findIndex((o) => o.label === value) ?? -1;
        return questions.original[at]?.options[picked]?.label ?? value;
      };
      return [key, values.map(restore)];
    });
    return { ...answer, answers: Object.fromEntries(answers) as Record<string, string[]> };
  }
}
