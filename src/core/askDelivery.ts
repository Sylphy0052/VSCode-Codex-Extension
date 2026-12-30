/** 許可と質問。聞く前に変更前の控えを残し、決まった答えをCLIへ1回だけ渡す。計画への返事は、plan/delivery.tsが受け持つ。 */
import type { Answer, Item, ItemOf } from '../shared/model';
import { near } from './adapters/raw';
import type { AgentSession } from './agent';
import type { Asks } from './asks';
import { previewEdits, type Edit } from './edits';
import type { ConversationRecord } from './record';
import { redact } from './redact';
import type { ConversationStore } from './store';
import type { Talk } from './talk';

/** 会話の側に頼むこと。 */
export interface AskHost {
  readonly store: ConversationStore;
  readonly record: ConversationRecord;
  readonly talk: Talk;
  readonly asks: Asks;
  session(): AgentSession | undefined;
}

export class AskDelivery {
  constructor(private readonly host: AskHost) {}

  /** 許可の前に、変更前と後を残す。許可した後では、変更前がもう読めない。 */
  keepEdits(itemId: string, edits: readonly Edit[]): ItemOf<'permission'>['files'] {
    const { cwd, id } = this.host.record.info;
    const files = previewEdits(edits, cwd);
    let failure: string | undefined;
    try {
      this.host.store.edits.write(id, itemId, files);
    } catch (error) {
      failure = `残せなかった: ${error instanceof Error ? error.message : String(error)}`;
    }
    return files.map(({ path, problem = failure }) => ({
      name: redact(near(path, cwd)),
      ...(problem === undefined ? {} : { problem }),
    }));
  }

  /** 記録した答えをCLIへ渡し、結果を画面へ映す。 */
  apply(item: Item, answer: Answer): void {
    const { store, record, talk, asks } = this.host;
    const conversationId = record.info.id;
    const requestId = asks.take(item.id);
    const isSent =
      answer.kind !== 'plan' &&
      requestId !== undefined &&
      store.decisions.claimSending(conversationId, item.id, 1) &&
      this.host.session()?.answer(requestId, asks.toOriginal(item.id, answer)) === true;
    if (item.kind === 'permission' && answer.kind === 'permission') {
      const state = !isSent ? 'expired' : answer.allow ? 'allowed' : 'denied';
      const isForAll = answer.isForAll === true && item.isSpeaking === true;
      if (state === 'allowed' && isForAll) record.update({ isSpeakAllowed: true });
      talk.put({ ...item, state });
    }
    if (item.kind === 'question' && answer.kind === 'question') {
      const state = isSent ? 'answered' : 'expired';
      talk.put({ ...item, state, answers: answer.answers });
    }
    if (isSent) store.decisions.markSent(conversationId, item.id);
  }
}
