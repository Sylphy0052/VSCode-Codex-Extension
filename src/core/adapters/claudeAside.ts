/** Claude Codeへの、会話の流れに残さない問い合わせ（質問と題）。返事の渡し先を覚えておく。 */
import { record, text, type Raw } from './raw';

/** 会話の流れに残さない質問。 */
export const ASIDE = 'side_question';
export const ASIDE_MS = 2 * 60_000;

/** 指示を出して、その番号を返す。 */
type Control = (request: Raw) => string;

/** 質問への返事の中の文。無ければ投げる。 */
export function answerIn(response: Raw): string {
  const answer = text(response['response']);
  if (answer === '') throw new Error('Claude Codeが答えを返さなかった');
  return answer;
}

export class ClaudeAsides {
  /** 題を頼んだ指示と、その返事の渡し先。 */
  private readonly titles = new Map<string, (title: string | undefined) => void>();
  /** 質問した指示と、その返事の渡し先。 */
  private readonly asides = new Map<string, (response: Raw) => void>();

  constructor(private readonly control: Control) {}

  /** CLIが自分の軽いモデルで作る。`persist`を付けないと、CLIの記録には残らない。 */
  title(request: string): Promise<string | undefined> {
    return new Promise((resolve) => {
      const id = this.control({
        subtype: 'generate_session_title',
        description: request,
        persist: false,
      });
      this.titles.set(id, resolve);
    });
  }

  /** 応答の途中でも聞ける。会話の記録には残らない。 */
  ask(question: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const id = this.control({ subtype: ASIDE, question });
      const timer = setTimeout(() => {
        this.asides.delete(id);
        reject(new Error('Claude Codeが時間内に答えなかった'));
      }, ASIDE_MS);
      timer.unref();
      this.asides.set(id, (response) => {
        clearTimeout(timer);
        if (response['subtype'] === 'error') {
          reject(new Error(text(response['error']) || '理由は不明'));
          return;
        }
        try {
          resolve(answerIn(record(response['response'])));
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  }

  /** 指示の結果が、ここで待っている物なら渡してtrueを返す。 */
  settle(id: string, response: Raw): boolean {
    const aside = this.asides.get(id);
    if (aside !== undefined) {
      this.asides.delete(id);
      aside(response);
      return true;
    }
    const named = this.titles.get(id);
    if (named !== undefined) {
      this.titles.delete(id);
      // 題が付かなくても、作業には関わらない
      named(text(record(response['response'])['title']) || undefined);
      return true;
    }
    return false;
  }

  /** 答えの届かない質問を、時間切れまで待たせない。 */
  drop(reason: string): void {
    for (const [id, settle] of this.asides) {
      this.asides.delete(id);
      settle({ subtype: 'error', error: reason });
    }
  }
}
