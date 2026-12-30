/** Claude Codeが出す本文と道具を読み、画面の行にする。 */
import type { AgentStart } from '../agent';
import { pathsOf } from '../edits';
import { describeTool, isPlanFile, type Input } from './claudeTools';
import { list, record, text, type Raw } from './raw';

/** 画面では別の形で見せるか、見せても意味が無い道具。 */
const HIDDEN = new Set(['ExitPlanMode', 'EnterPlanMode', 'AskUserQuestion', 'ToolSearch']);

export interface OutputHost {
  /** 道具を呼び始めた。画面に出さない道具も届く。 */
  onToolUse(id: string, name: string, input: Input): void;
  /** 道具の結果が届いた。 */
  onToolResult(id: string, isError: boolean): void;
}

export class ClaudeOutput {
  private readonly tools = new Map<string, { title: string; detail?: string }>();
  /** 今の応答の番号と、その中で届いた塊の数。 */
  private message = { id: '', blocks: 0 };
  /** 最後に知らせた、答えたモデル。 */
  private model = '';

  constructor(
    private readonly start: AgentStart,
    private readonly host: OutputHost,
  ) {}

  /** 道具の行を、ほかの行に替えるときに忘れる。 */
  forget(id: string): void {
    this.tools.delete(id);
  }

  /** 混雑などで、CLIが別のモデルに替えて答えることがある。 */
  onModel(model: string): void {
    // CLIが自分で作った文には、`<synthetic>`と付く
    if (model === '' || model === this.model || model.startsWith('<')) return;
    this.model = model;
    this.start.emit({ type: 'profile', model });
  }

  onStream(event: Raw): void {
    if (event['type'] === 'message_start') {
      this.message = { id: text(record(event['message'])['id']), blocks: 0 };
      return;
    }
    const delta = record(event['delta']);
    if (event['type'] !== 'content_block_delta' || delta['type'] !== 'text_delta') return;
    const id = `${this.message.id}:${String(event['index'])}`;
    this.start.emit({ type: 'text', id, text: text(delta['text']), part: 'delta' });
  }

  /** 応答は塊ごとに届く。途中の文と同じ番号を付けて、全文で置き換える。 */
  onAssistant(message: Raw): void {
    const messageId = text(message['id']);
    this.onModel(text(message['model']));
    if (messageId !== this.message.id) this.message = { id: messageId, blocks: 0 };
    for (const block of list(message['content'])) {
      const id = `${messageId}:${this.message.blocks}`;
      this.message.blocks += 1;
      if (block['type'] === 'text') {
        this.start.emit({ type: 'text', id, text: text(block['text']), part: 'full' });
      } else if (block['type'] === 'tool_use') this.onTool(block);
    }
  }

  private onTool(block: Raw): void {
    const [id, name, input] = [text(block['id']), text(block['name']), record(block['input'])];
    this.host.onToolUse(id, name, input);
    if (HIDDEN.has(name) || isPlanFile(text(input['file_path']))) return;
    const { edits, ...shown } = describeTool(name, input, this.start.cwd);
    const tool = { ...shown, ...pathsOf(edits) };
    this.tools.set(id, tool);
    this.start.emit({ type: 'tool', id, ...tool, status: 'running' });
  }

  onToolResults(message: Raw): void {
    for (const block of list(message['content'])) {
      if (block['type'] !== 'tool_result') continue;
      const id = text(block['tool_use_id']);
      this.host.onToolResult(id, block['is_error'] === true);
      const tool = this.tools.get(id);
      if (tool === undefined) continue;
      this.tools.delete(id);
      const output =
        typeof block['content'] === 'string'
          ? block['content']
          : list(block['content'])
              .map((part) => text(part['text']))
              .join('\n');
      const status = block['is_error'] === true ? 'failed' : 'done';
      this.start.emit({ type: 'tool', id, ...tool, output, status });
    }
  }
}
