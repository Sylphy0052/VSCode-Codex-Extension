/** CLIが返事を待っている要求。画面の項目と、CLIの側の番号を結び付ける。CLIが動いている間だけ残る。 */
import { randomUUID } from 'node:crypto';
import type { Answer, ItemOf } from '../shared/model';
import type { AgentEvent } from './agent';
import type { Edit } from './edits';
import { AskedQuestions } from './questions';
import { redact, redactAndCut } from './redact';
import type { Talk } from './talk';

const MAX_DETAIL = 20_000;

export class Asks {
  /** 画面の項目の番号 → CLIの側の要求の番号。 */
  private readonly requests = new Map<string, string>();
  private readonly questions = new AskedQuestions();

  constructor(
    private readonly talk: Talk,
    /** 変更前と後を残し、画面に出す一覧を返す。 */
    private readonly keepEdits: (
      itemId: string,
      edits: readonly Edit[],
    ) => ItemOf<'permission'>['files'],
  ) {}

  addPermission(event: Extract<AgentEvent, { type: 'permission' }>): void {
    const { requestId, title, detail, agent, reason, reasonType, isPlanning, isSpeaking } = event;
    const { edits = [] } = event;
    const id = randomUUID();
    const files = edits.length === 0 ? undefined : this.keepEdits(id, edits);
    this.add(requestId, {
      id,
      kind: 'permission',
      title: redact(title),
      detail: redactAndCut(detail, MAX_DETAIL),
      ...(agent === undefined ? {} : { agent: redact(agent) }),
      ...(reason === undefined ? {} : { reason: redactAndCut(reason, MAX_DETAIL) }),
      ...(reasonType === undefined ? {} : { reasonType }),
      ...(isPlanning === true ? { isPlanning } : {}),
      ...(isSpeaking === true ? { isSpeaking } : {}),
      ...(files === undefined ? {} : { files }),
      turnId: this.talk.turnId,
      state: 'waiting',
    });
  }

  /** 聞かずに通した操作を、後から見返せるように残す。 */
  addWaived(event: Extract<AgentEvent, { type: 'waived' }>): void {
    const { title, detail, agent, reason, to } = event;
    this.talk.put({
      id: randomUUID(),
      kind: 'permission',
      title: redact(title),
      detail: redactAndCut(detail, MAX_DETAIL),
      ...(agent === undefined ? {} : { agent: redact(agent) }),
      reason: redactAndCut(reason, MAX_DETAIL),
      isWaived: true,
      ...(to === undefined ? {} : { waivedTo: redact(to) }),
      state: 'allowed',
    });
  }

  addQuestion(event: Extract<AgentEvent, { type: 'question' }>): void {
    const { requestId, questions, agent } = event;
    const id = randomUUID();
    const shown = this.questions.add(id, questions);
    const { turnId } = this.talk;
    this.add(requestId, {
      ...{ id, kind: 'question', questions: shown, turnId, state: 'waiting' },
      ...(agent === undefined ? {} : { agent: redact(agent) }),
    });
  }

  add(requestId: string, item: ItemOf<'permission' | 'question' | 'plan'>): void {
    this.requests.set(item.id, requestId);
    this.talk.put(item);
  }

  /** 答える相手の番号を取り出す。答えるのは1回だけなので、もう残さない。 */
  take(itemId: string): string | undefined {
    const requestId = this.requests.get(itemId);
    this.requests.delete(itemId);
    return requestId;
  }

  /** 伏せて見せた選択肢を、CLIが知っている元の文へ戻す。 */
  toOriginal<T extends Exclude<Answer, { kind: 'plan' }>>(itemId: string, answer: T): T {
    const original = this.questions.toOriginal(itemId, answer);
    this.questions.delete(itemId);
    return original;
  }

  /** CLIが待つのをやめた要求を閉じる。計画だけは、後からでも次の発言で返事を送れる。 */
  expire(only?: string): void {
    for (const item of this.talk.all) {
      if (item.kind !== 'permission' && item.kind !== 'question') continue;
      if (item.state !== 'waiting') continue;
      if (only !== undefined && this.requests.get(item.id) !== only) continue;
      this.requests.delete(item.id);
      this.questions.delete(item.id);
      this.talk.put({ ...item, state: 'expired' });
    }
  }

  clear(): void {
    this.requests.clear();
    this.questions.clear();
  }
}
