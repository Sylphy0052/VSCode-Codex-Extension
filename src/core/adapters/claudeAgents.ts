/** Claude Codeの下位のエージェント。始まりと終わりを知らせ、名前を覚える。 */
import type { AgentStatus } from '../../shared/model';
import type { AgentStart } from '../agent';
import type { ClaudeOutput } from './claudeOutput';
import { record, text, type Raw } from './raw';

/** 裏の作業の状態の、CLIの言い方。 */
const AGENT_STATUSES = new Map<string, AgentStatus>([
  ['running', 'running'],
  ['completed', 'done'],
  ['failed', 'failed'],
  ['killed', 'stopped'],
  ['stopped', 'stopped'],
]);

export class ClaudeAgents {
  /** 下位のエージェントを始める道具に渡した名前。始められなければ、別の会話の名前かもしれない。 */
  private readonly named = new Map<string, string>();
  /** 始まった下位のエージェントの名前。 */
  private readonly helpers = new Set<string>();
  /** 下位のエージェント。鍵はCLIの作業の番号で、idは始めた道具の番号。 */
  private readonly agents = new Map<string, { id: string; name: string }>();

  constructor(
    private readonly start: AgentStart,
    private readonly output: ClaudeOutput,
  ) {}

  /** 始める道具に渡した名前を覚える。 */
  expect(toolId: string, name: string): void {
    this.named.set(toolId, name);
  }

  nameOf(taskId: string): string | undefined {
    return this.agents.get(taskId)?.name;
  }

  /** この会話の下位のエージェントか、その親か。会話の外へは出ない。 */
  isHelper(to: string): boolean {
    return to === 'main' || this.agents.has(to) || this.helpers.has(to);
  }

  /** 下位のエージェントの始まりと終わり。裏のコマンドも同じ形で届くので、種類で分ける。 */
  onTask(message: Raw): void {
    const taskId = text(message['task_id']);
    if (message['subtype'] === 'task_started' && message['task_type'] === 'local_agent') {
      const id = text(message['tool_use_id']) || taskId;
      const name = text(message['description']) || text(message['subagent_type']) || '名前は無い';
      this.agents.set(taskId, { id, name });
      const helper = this.named.get(id) ?? '';
      if (helper !== '') this.helpers.add(helper);
      // 始めた道具の行を、このエージェントの行に替える
      this.output.forget(id);
      const task = text(message['prompt']);
      this.start.emit({
        ...{ type: 'agent', id, name, status: 'running' },
        ...(task === '' ? {} : { task }),
      });
      return;
    }
    const agent = this.agents.get(taskId);
    if (agent === undefined) return;
    const told = text(message['status']) || text(record(message['patch'])['status']);
    const status = AGENT_STATUSES.get(told);
    if (status === undefined) return;
    const result = text(message['summary']);
    this.start.emit({
      ...{ type: 'agent', ...agent, status },
      ...(result === '' ? {} : { result }),
    });
  }
}
