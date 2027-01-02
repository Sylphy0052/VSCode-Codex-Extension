/** Antigravityの前の会話。一覧も中身も、CLIに聞く（1.6.5で確かめた形）。 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  BROKEN,
  newestItems,
  newestSessions,
  readable,
  type PastItem,
  type PastList,
  type PastRecord,
  type PastSession,
  type ReadSession,
} from '../past';
import type { AntigravityOptions } from './antigravity';
import { isFork } from './antigravityGuard';
import { describeCall, hasBadExit, outputOf } from './antigravityItems';
import { list, pageOf, record, text, type Raw } from './raw';
import { withRpc, type Rpc } from './rpc';

type Command = Pick<AntigravityOptions, 'command' | 'connect'>;
type Guarded = Command & Pick<AntigravityOptions, 'guard'>;

export async function greetAntigravity(rpc: Rpc): Promise<void> {
  await rpc.call('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'agent-sessions', title: 'Agent Sessions', version: '2' },
    clientCapabilities: {},
  });
}

export function listAntigravity(options: Guarded, folders: string[]): Promise<PastList> {
  const [cwd] = folders;
  if (cwd === undefined) return Promise.resolve({ sessions: [], hasMore: false });
  const { command, connect } = options;
  return withRpc({ command, connect, args: ['acp'], cwd }, async (rpc) => {
    await greetAntigravity(rpc);
    const sessions: ReadSession[] = [];
    for (const folder of folders) {
      let cursor: unknown;
      do {
        const page = await rpc.call('session/list', {
          cwd: folder,
          ...(cursor === undefined ? {} : { cursor }),
        });
        // 新しい順ではなく、版によってはほかのフォルダーの分も届く
        sessions.push(...pageOf(page, 'sessions').map(toSession));
        cursor = page['nextCursor'];
      } while (typeof cursor === 'string');
    }
    const isWanted = ({ cwd: at, ref }: PastSession): boolean =>
      folders.includes(at) && !isFork(options.guard.folder, ref);
    return newestSessions(readable(sessions).filter(isWanted));
  });
}

function toSession(raw: Raw): ReadSession {
  const [ref, cwd] = [text(raw['sessionId']), text(raw['cwd'])];
  const at = Date.parse(text(raw['updatedAt']));
  if (ref === '' || cwd === '' || Number.isNaN(at)) return BROKEN;
  const updatedAt = new Date(at).toISOString();
  return { ref, cwd, title: text(raw['title']), updatedAt };
}

/** 会話を開くと、返事の前に過去のやり取りが全部流れてくる。 */
export function readAntigravity(
  options: Command,
  { cwd, ref }: Pick<PastSession, 'cwd' | 'ref'>,
): Promise<PastRecord> {
  const { command, connect } = options;
  const updates: Raw[] = [];
  const onNotification = (method: string, params: Raw): void => {
    if (method === 'session/update') updates.push(record(params['update']));
  };
  return withRpc({ command, connect, args: ['acp'], cwd, onNotification }, async (rpc) => {
    await greetAntigravity(rpc);
    await rpc.call('session/load', { cwd, mcpServers: [], sessionId: ref });
    return newestItems(toItems(updates, cwd));
  });
}

export function toItems(updates: Raw[], cwd: string): PastItem[] {
  const items: PastItem[] = [];
  /** 続きをつなぐ相手。発言は1つの送信が、応答は同じ番号の物が、分かれて届く。 */
  let open: { key: string; item: Extract<PastItem, { kind: 'user' | 'text' }> } | undefined;
  /** 道具の番号と、置いた場所。後から結果だけが届くことがある。 */
  const places = new Map<string, number>();
  const add = (kind: 'user' | 'text', key: string, part: string, between: string): void => {
    if (part === '') return;
    if (open?.key === key) open.item.text += `${between}${part}`;
    else {
      open = { key, item: { kind, text: part } };
      items.push(open.item);
    }
  };
  for (const update of updates) {
    const part = text(record(update['content'])['text']);
    switch (update['sessionUpdate']) {
      case 'user_message_chunk':
        add('user', 'user', part, '\n');
        break;
      case 'agent_message_chunk':
        add('text', `text:${text(update['messageId'])}`, part, '');
        break;
      case 'tool_call':
      case 'tool_call_update': {
        open = undefined;
        const id = text(update['toolCallId']);
        const place = places.get(id) ?? items.length;
        places.set(id, place);
        const before = items[place];
        const next = toolItem(update, cwd);
        items[place] = before?.kind === 'tool' ? { ...before, ...next } : next;
        break;
      }
    }
  }
  return items;
}

function toolItem(update: Raw, cwd: string): Extract<PastItem, { kind: 'tool' }> {
  const [name, args] = [text(update['name']), record(update['args'])];
  const output = outputOf(update);
  const question = text(list(args['questions'])[0]?.['question']);
  const isDone = update['status'] === 'completed' && !hasBadExit(update);
  return {
    kind: 'tool',
    ...(name === 'ask_question' ? { title: `質問: ${question}` } : describeCall(name, args, cwd)),
    ...(output === '' ? {} : { output }),
    status: isDone ? 'done' : 'failed',
  };
}

export const BRAIN = join(homedir(), '.gemini', 'antigravity-cli', 'brain');

export const transcriptOf = (
  ref: string,
  name: 'transcript' | 'transcript_full',
  brain = BRAIN,
): string => join(brain, ref, '.system_generated', 'logs', `${name}.jsonl`);

/** 会話の記録に、送った文の印が残っているか。計画への返事は、いつも発言として送っている。 */
export async function wasDelivered(
  ref: string,
  marker: string,
): Promise<'delivered' | 'missing' | 'unknown'> {
  const path = transcriptOf(ref, 'transcript_full');
  let log: string;
  try {
    log = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'unknown';
    throw error;
  }
  return hasUserInput(log, marker) ? 'delivered' : 'missing';
}

export function hasUserInput(log: string, marker: string): boolean {
  return log.split('\n').some((line) => {
    if (!line.includes(marker)) return false;
    try {
      const step = record(JSON.parse(line));
      return step['type'] === 'USER_INPUT' && text(step['content']).includes(marker);
    } catch {
      return false; // 書いている途中の行
    }
  });
}
