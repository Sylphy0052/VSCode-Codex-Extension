import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { MAX_ANSWER_KEYS, MAX_ANSWER_VALUE_CHARS } from '../provider/prompt';
import { SERVER_REQUEST_METHODS } from '../appserver/approvals';
import { buildPromptResponse, describePrompt, type PendingPrompt } from '../appserver/prompts';
import {
  describePromptSummary,
  parsePromptSubmission,
  promptAnswerBlockedReason,
  promptDetail,
  validPromptAnswer,
} from '../view/pendingItem';
import { str, type Fields } from './acp';
import type { Event } from './protocol';

export function formPrompt(id: string, p: Fields) {
  const prompt = describePrompt(id, SERVER_REQUEST_METHODS.elicitation, {
    serverName: str(p.serverName) ? 'Antigravity / ' + str(p.serverName) : 'Antigravity',
    message: p.message,
    requestedSchema: p.requestedSchema,
  });
  // 任意欄も回答のキーになる。受信時に切り詰められるフォームは表示前に断る。
  if (!prompt?.fields.length || prompt.fields.length > MAX_ANSWER_KEYS) return;
  if (promptAnswerBlockedReason(prompt)) return;
  if (prompt.fields.some((f) => f.options.some((o) => o.value.length > MAX_ANSWER_VALUE_CHARS)))
    return;
  return prompt;
}

// ACPの要求IDはWebviewに渡さず、タブごとの未回答の質問だけに応答する。
export class ChatQuestions {
  private readonly seen = new Set<string>();
  private readonly finished = new Set<string>();
  private readonly pending = new Map<
    string,
    { toolId: string; prompt: PendingPrompt; createdAt: number; answer(result: unknown): void }
  >();

  constructor(private readonly post: (event: Event) => void) {}

  get size() {
    return this.pending.size;
  }

  /** 一覧に出す、回答待ちの質問の要約（Issue #2877）。 */
  list(): { id: string; summary: string; createdAt: number }[] {
    return Array.from(this.pending, ([id, { prompt, createdAt }]) => ({
      id,
      // 本文がCLIの定型文だけのことがあるので、最初の質問文も添える
      summary: [describePromptSummary(prompt), prompt.fields[0]?.label].filter(Boolean).join(' '),
      createdAt,
    }));
  }

  async ask(p: Fields) {
    const toolId = str(p.toolCallId);
    if (!toolId || this.seen.has(toolId) || this.finished.has(toolId)) return { action: 'cancel' };
    this.seen.add(toolId);
    const id = randomUUID();
    const prompt = p.mode === 'form' && formPrompt(id, p);
    if (!prompt) return { action: 'decline' };
    return new Promise<unknown>((answer) => {
      this.pending.set(id, { toolId, prompt, createdAt: Date.now(), answer });
      this.post({ type: 'question', detail: promptDetail(prompt) });
    });
  }

  submit(id: string, raw: unknown) {
    const request = this.pending.get(id);
    if (!request) return;
    const submission = parsePromptSubmission(raw);
    if (
      !submission ||
      !isDeepStrictEqual(raw, submission) ||
      !validPromptAnswer(request.prompt, submission)
    )
      throw new Error('回答の内容と長さを確認してください。空の回答は送れません。');
    this.pending.delete(id);
    // 画面や一覧への通知が失敗しても回答を失わないよう、先にCLIへ返す
    request.answer(buildPromptResponse(request.prompt, submission));
    this.post({ type: 'questionClosed', id });
  }

  endTurn() {
    this.cancel();
    this.finished.clear();
  }

  cancel(toolId?: string) {
    if (toolId) this.finished.add(toolId);
    for (const [id, request] of this.pending) {
      if (toolId && request.toolId !== toolId) continue;
      this.pending.delete(id);
      // CLI側で完了したツールには重ねて応答しない。
      request.answer(toolId ? undefined : { action: 'cancel' });
      this.post({ type: 'questionClosed', id });
    }
  }
}
