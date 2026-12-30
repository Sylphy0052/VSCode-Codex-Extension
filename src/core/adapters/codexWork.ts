/** Codexの、動いているコマンドと下位のエージェント。応答が終わっても残ることがある。 */
import type { AgentStatus } from '../../shared/model';
import type { AgentStart } from '../agent';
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
  private readonly working = new Set<string>();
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
    // 前のプロセスと一緒に止まった
    for (const [id, { status }] of this.agents)
      if (status === 'running') this.onAgent(id, 'stopped');
    this.agents.clear();
  }

  watch(method: string, params: Raw, item: Raw): void {
    this.watchWork(method, params, item);
    this.watchAgents(method, params, item);
  }

  private watchWork(method: string, params: Raw, item: Raw): void {
    const mark = (id: string, isWorking: boolean): void => {
      if (isWorking) this.working.add(id);
      else this.working.delete(id);
    };
    if (item['type'] === 'commandExecution') mark(text(item['id']), method === 'item/started');
    if (method === 'thread/status/changed' && params['threadId'] !== this.ref()) {
      mark(text(params['threadId']), record(params['status'])['type'] === 'active');
    }
  }

  /** 始まりは親の会話に、その後の細かい状態はエージェントの会話に届く。さらに下位の物も同じ形で届く。 */
  private watchAgents(method: string, params: Raw, item: Raw): void {
    const id = text(params['threadId']);
    if (item['type'] === 'subAgentActivity') {
      if (method !== 'item/started') return; // 同じ知らせが、すぐ後にもう1度届く
      const status = ACTIVITIES.get(text(item['kind']));
      if (status !== undefined) this.onAgent(text(item['agentThreadId']), status, item);
    } else if (method === 'turn/started') this.onAgent(id, 'running');
    else if (method === 'turn/completed') {
      this.onAgent(id, TURN_ENDS.get(text(record(params['turn'])['status'])) ?? 'unknown');
    }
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
