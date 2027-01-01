/** Codexの、動いているコマンドと下位のエージェント。応答が終わっても残ることがある。 */
import type { AgentStatus } from '../../shared/model';
import {
  MAX_FINISHED_KEPT,
  type AgentStart,
  type BackgroundTask,
  type FinishedTask,
} from '../agent';
import { bare, describeItem } from './codexItems';
import { record, text, type Raw } from './raw';

/** 下位のエージェントの知らせの、Codexの言い方。話しかけただけの知らせでは変わらない。 */
const ACTIVITIES = new Map<string, AgentStatus>([
  ['started', 'running'],
  ['completed', 'done'],
  ['interrupted', 'stopped'],
]);
const TURN_ENDS = new Map<string, AgentStatus>([
  ['completed', 'done'],
  ['interrupted', 'stopped'],
  ['failed', 'failed'],
]);

export class CodexWork {
  /** 動いているコマンドと、下位のエージェントの会話。 */
  private readonly working = new Map<string, BackgroundTask>();
  /** 始めた応答より後まで動いていた物。 */
  private readonly lasting = new Set<string>();
  /**
   * 始めた応答より後に終わった物。Codexには知らせが届かず、AIは自分で読みに行くまで結果を知らない（0.180.0）。
   * 読みに行ったことは知らせてこないので、次の応答が始まっても消さない。
   */
  private late: readonly FinishedTask[] = [];
  /** 下位のエージェントの、最後の文。 */
  private readonly answers = new Map<string, string>();
  /** 下位のエージェント。鍵は、そのエージェントの会話の番号。 */
  private readonly agents = new Map<string, { name: string; status: AgentStatus }>();

  constructor(
    private readonly start: AgentStart,
    /** この会話の番号。 */
    private readonly ref: () => string | undefined,
  ) {}

  get size(): number {
    return this.working.size;
  }
  get tasks(): BackgroundTask[] {
    return [...this.working.values()].map((task) => ({
      ...task,
      name: this.nameOf(task.id) ?? task.name,
    }));
  }
  get finished(): readonly FinishedTask[] {
    return this.late;
  }
  /** 次の応答が始まった。 */
  onTurn(): void {
    for (const id of this.working.keys()) this.lasting.add(id);
  }

  /** 下位のエージェントの会話の番号。 */
  threads(): string[] {
    return [...this.agents.keys()];
  }

  nameOf(threadId: string): string | undefined {
    return this.agents.get(threadId)?.name;
  }

  /** プロセスを作り直すときに忘れる。 */
  reset(): void {
    this.working.clear();
    this.lasting.clear();
    this.answers.clear();
    // 前のプロセスと一緒に止まった
    for (const [id, { status }] of this.agents)
      if (status === 'running') this.onAgent(id, 'stopped');
    this.agents.clear();
  }

  /** isResting: この会話の応答が動いていないか。 */
  watch(method: string, params: Raw, item: Raw, isResting: boolean): void {
    this.watchWork(method, params, item, isResting);
    this.watchAgents(method, params, item, isResting);
  }

  private watchWork(method: string, params: Raw, item: Raw, isResting: boolean): void {
    const threadId = text(params['threadId']);
    const isOwn = threadId === this.ref();
    if (item['type'] === 'commandExecution') {
      const id = text(item['id']);
      const command = bare(text(item['command']));
      if (method === 'item/started') {
        const task = { id, kind: 'command', name: command };
        this.working.set(id, isOwn ? { ...task, command } : task);
      } else if (this.working.delete(id)) {
        const isLate = this.lasting.delete(id) || isResting;
        const { output = '', isFailed = false } = describeItem(item, this.start.cwd) ?? {};
        if (isOwn && isLate) this.keep({ name: command, isFailed, output });
      }
    }
    if (method === 'thread/status/changed' && !isOwn) {
      const isActive = record(params['status'])['type'] === 'active';
      if (isActive) this.working.set(threadId, { id: threadId, kind: 'agent', name: threadId });
      else this.working.delete(threadId);
    }
  }

  /** 始まりは親の会話に、その後の細かい状態はエージェントの会話に届く。さらに下位の物も同じ形で届く。 */
  private watchAgents(method: string, params: Raw, item: Raw, isResting: boolean): void {
    const id = text(params['threadId']);
    if (item['type'] === 'agentMessage' && this.agents.has(id)) {
      if (method === 'item/completed') this.answers.set(id, text(item['text']));
      return;
    }
    if (item['type'] === 'subAgentActivity') {
      if (method !== 'item/started') return; // 同じ知らせが、すぐ後にもう1度届く
      const status = ACTIVITIES.get(text(item['kind']));
      if (status !== undefined) this.onAgent(text(item['agentThreadId']), status, item);
    } else if (method === 'turn/started') {
      this.answers.delete(id);
      this.onAgent(id, 'running');
    } else if (method === 'turn/completed') {
      const status = TURN_ENDS.get(text(record(params['turn'])['status'])) ?? 'unknown';
      this.onAgent(id, status);
      const name = this.nameOf(id);
      // さらに下位の物の答えは、それを始めたエージェントが読む
      const isLate = this.lasting.delete(id) || isResting;
      if (!isLate || name === undefined || name.includes('/')) return;
      const output = this.answers.get(id) ?? '';
      this.keep({ name: `下位のエージェント「${name}」`, isFailed: status !== 'done', output });
    }
  }
  private keep(task: FinishedTask): void {
    this.late = [...this.late, task].slice(-MAX_FINISHED_KEPT);
  }
  private onAgent(id: string, status: AgentStatus, activity?: Raw): void {
    const known = this.agents.get(id);
    // 親から話しかけた知らせなどで、この会話そのものが相手として届くことがある
    if (id === this.ref() || (known === undefined && activity === undefined)) return;
    const name = known?.name ?? (text(activity?.['agentPath']).replace(/^\/root\//, '') || id);
    if (known?.status === status) return;
    this.agents.set(id, { name, status });
    this.start.emit({ type: 'agent', id, name, status });
  }
}
