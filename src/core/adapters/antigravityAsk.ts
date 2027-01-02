/**
 * Antigravityの会話に、流れを変えずに質問する。会話を複製して聞く（1.6.5で確かめた形）。
 * 複製はCLIの履歴に残り、消す手段が無いので、番号を残して一覧から除く。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import type { AgentProvider } from '../agent';
import type { AntigravityOptions } from './antigravity';
import { askFolder, forkFile, seenFile, writeHooks } from './antigravityGuard';
import { greetAntigravity } from './antigravityHistory';
import { spentIn } from './antigravityUsage';
import { record, text, type Raw } from './raw';
import { withRpc, type Rpc } from './rpc';

const ASK_MS = 2 * 60_000;
/**
 * 複製を試す回数と間隔。元のCLIが会話の記録へ書いている瞬間に重なると、CLIは空くのを待たずに失敗を返す
 * （1.6.7の記録では`TRAJ_STORAGE_V1_BUSY`。53回の複製のうち3回）。
 */
const FORK_TRIES = 6;
const FORK_WAIT_MS = 1_000;

export function askAntigravity(
  { command, connect, guard }: AntigravityOptions,
  { cwd, ref, question, onSpent, signal }: Parameters<NonNullable<AgentProvider['ask']>>[0],
): Promise<string> {
  const folder = askFolder(guard.folder);
  mkdirSync(folder, { recursive: true });
  writeHooks({ folder, script: guard.script }, 'agent-sessions-ask', ['deny']);
  let fork = '';
  /** 質問を渡して、量をまだ受けていないか。 */
  let isPending = false;
  let answer = '';
  let ran = '';
  const onNotification = (method: string, params: Raw): void => {
    // 複製した会話を開く間は、過去のやり取りが流れてくる
    if (method !== 'session/update' || fork === '') return;
    const update = record(params['update']);
    const kind = text(update['sessionUpdate']);
    if (kind === 'agent_message_chunk') answer += text(record(update['content'])['text']);
    if (kind.startsWith('tool_call') && update['status'] === 'completed') {
      ran = text(update['name']) || '名前は不明';
    }
  };
  const options = {
    command,
    connect,
    cwd,
    onNotification,
    limitMs: ASK_MS,
    ...(signal && { signal }),
  };
  return withRpc({ ...options, args: ['acp', '--add-dir', folder] }, async (rpc) => {
    await greetAntigravity(rpc);
    const id = await forkOf(rpc, { cwd, mcpServers: [], sessionId: ref });
    if (id === '') throw new Error('Antigravityが会話を複製できなかった');
    writeFileSync(forkFile(folder, id), '');
    fork = id;
    const prompt = [{ type: 'text', text: question }];
    isPending = true;
    const result = await rpc.call('session/prompt', { sessionId: id, prompt });
    const models = spentIn(result);
    if (models.length > 0) {
      isPending = false;
      onSpent?.(models);
    }
    // フックが読み込まれないと、CLIは黙って道具を通す
    if (!existsSync(seenFile(folder, id))) {
      throw new Error('質問の間に道具を止める見張りが動かなかったので、答えを使わない');
    }
    if (ran !== '') throw new Error(`質問の間に、止めたはずの道具が動いた: ${ran}`);
    if (result['stopReason'] !== 'end_turn' || answer.trim() === '') {
      throw new Error('Antigravityが答えを返さなかった');
    }
    return answer.trim();
  }).finally(() => {
    if (isPending) onSpent?.([{ model: '', isUnknown: true }]);
  });
}

/** 会話を複製し、その番号を返す。質問はまだ送っていないので、やり直しても2回は聞かない。 */
async function forkOf(rpc: Rpc, params: Raw): Promise<string> {
  for (let tries = 1; ; tries += 1) {
    try {
      return text((await rpc.call('session/fork', params))['sessionId']);
    } catch (error) {
      if (tries === FORK_TRIES || !/failed to fork/i.test(String(error))) throw error;
      await new Promise((done) => setTimeout(done, FORK_WAIT_MS));
    }
  }
}
