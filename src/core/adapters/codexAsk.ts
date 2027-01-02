/** Codexの会話に、流れを変えずに質問する。残らない複製へ、道具を止めて聞く（0.179.0で確かめた形）。 */
import type { AgentProvider } from '../agent';
import type { CodexOptions } from './codex';
import { greetCodex } from './codexHistory';
import { CodexUsage } from './codexUsage';
import { record, text, type Raw } from './raw';
import { withRpc } from './rpc';

const ASK_MS = 2 * 60_000;

/** 残らない会話では、利用者のMCPを起動しない。 */
export function serversOff(config: Raw): Raw {
  const names = Object.keys(record(config['mcp_servers']));
  return Object.fromEntries(names.map((name) => [name, { enabled: false }]));
}

/** 残らない会話の設定。中の文に何が書いてあっても、作業場所の変更と、ほかの道具や通信を使わせない。 */
export const closedThread = (config: Raw): Raw => ({
  ...{ approvalPolicy: 'never', sandbox: 'read-only' },
  config: {
    mcp_servers: serversOff(config),
    web_search: 'disabled',
    agents: { enabled: false },
    tools: { view_image: false },
    features: { plugins: false, apps: false, hooks: false, shell_tool: false },
  },
});

export function askCodex(
  { command, connect }: CodexOptions,
  { cwd, ref, question, onSpent, signal }: Parameters<NonNullable<AgentProvider['ask']>>[0],
): Promise<string> {
  const spending = new CodexUsage();
  let model = '';
  /** 質問を頼んで、量の知らせをまだ受けていないか。 */
  let isPending = false;
  let fork = '';
  let answer = '';
  let finish: (turn: Raw) => void = () => undefined;
  const ended = new Promise<Raw>((resolve) => {
    finish = resolve;
  });
  const onNotification = (method: string, params: Raw): void => {
    const tokens = spending.watch(method, params);
    if (method === 'turn/started') isPending = true;
    if (tokens !== undefined) {
      isPending = false;
      onSpent?.([{ model, ...tokens }]);
    }
    if (fork === '' || params['threadId'] !== fork) return;
    const item = record(params['item']);
    if (method === 'item/completed' && item['type'] === 'agentMessage') answer = text(item['text']);
    if (method === 'turn/completed') finish(record(params['turn']));
  };
  const options = {
    command,
    connect,
    cwd,
    onNotification,
    limitMs: ASK_MS,
    ...(signal && { signal }),
  };
  return withRpc({ ...options, args: ['app-server'] }, async (rpc) => {
    await greetCodex(rpc);
    const { config } = await rpc.call('config/read', { cwd, includeLayers: false });
    const opened = await rpc.call('thread/fork', {
      ...{ threadId: ref, ephemeral: true, excludeTurns: true, cwd },
      ...closedThread(record(config)),
    });
    fork = text(record(opened['thread'])['id']);
    model = text(opened['model']);
    if (fork === '') throw new Error('Codexが会話を複製できなかった');
    const input = [{ type: 'text', text: question, text_elements: [] }];
    await rpc.call('turn/start', { threadId: fork, input });
    const turn = await ended;
    if (turn['status'] !== 'completed' || answer === '') {
      throw new Error(text(record(turn['error'])['message']) || 'Codexが答えを返さなかった');
    }
    return answer;
  }).finally(() => {
    if (isPending) onSpent?.([{ model, isUnknown: true }]);
  });
}
