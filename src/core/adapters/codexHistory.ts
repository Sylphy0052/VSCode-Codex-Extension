/** Codexの前の会話。一覧も中身も、CLIに聞く（0.179.0で確かめた形）。 */
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { env as hostEnv } from 'node:process';
import {
  BROKEN,
  MAX_PAST,
  MAX_PAST_ITEMS,
  newestItems,
  newestSessions,
  readable,
  type PastItem,
  type PastList,
  type PastRecord,
  type PastSession,
  type ReadSession,
} from '../past';
import type { CodexOptions } from './codex';
import { describeItem } from './codexItems';
import { list, pageOf, record, text, type Raw } from './raw';
import { withRpc, type Rpc } from './rpc';

const PAGE = 100;
const TURNS_PAGE = 50;

export async function greetCodex(rpc: Rpc): Promise<void> {
  await rpc.call('initialize', {
    clientInfo: { name: 'agent-sessions', title: 'Agent Sessions', version: '2' },
    capabilities: { experimentalApi: true },
  });
  rpc.notify('initialized');
}

export function listCodex(options: CodexOptions, folders: string[]): Promise<PastList> {
  const [cwd] = folders;
  if (cwd === undefined) return Promise.resolve({ sessions: [], hasMore: false });
  return withRpc({ ...options, args: ['app-server'], cwd }, async (rpc) => {
    await greetCodex(rpc);
    const sessions: ReadSession[] = [];
    let cursor: unknown = null;
    do {
      // 種類を選ばなければ、`codex exec`と下位のエージェントは入らない。記録の全部を調べ直すと数秒かかるので、索引だけを使う
      const page = await rpc.call('thread/list', {
        cwd: folders,
        cursor,
        limit: PAGE,
        sortKey: 'updated_at',
        useStateDbOnly: true,
      });
      sessions.push(...pageOf(page, 'data').map(toSession));
      cursor = page['nextCursor'];
    } while (typeof cursor === 'string' && sessions.length < MAX_PAST);
    return newestSessions(readable(sessions), typeof cursor === 'string');
  });
}

function toSession(thread: Raw): ReadSession {
  const { updatedAt, preview } = thread;
  const ref = text(thread['id']);
  if (ref === '' || typeof updatedAt !== 'number' || typeof preview !== 'string') return BROKEN;
  const title = text(thread['name']) || preview;
  // 発言が1つも無い会話は、続きから開けない
  if (title === '') return undefined;
  const at = new Date(updatedAt * 1_000).toISOString();
  return { ref, cwd: text(thread['cwd']), title, updatedAt: at };
}

export function readCodex(
  options: CodexOptions,
  { cwd, ref }: Pick<PastSession, 'cwd' | 'ref'>,
): Promise<PastRecord> {
  return withRpc({ ...options, args: ['app-server'], cwd }, async (rpc) => {
    await greetCodex(rpc);
    let items: PastItem[] = [];
    let cursor: unknown = null;
    do {
      // 新しい順に届く
      const page = await rpc.call('thread/turns/list', {
        threadId: ref,
        cursor,
        limit: TURNS_PAGE,
        sortDirection: 'desc',
        itemsView: 'full',
      });
      const turns = pageOf(page, 'data').reverse();
      const older = turns.flatMap((turn) => list(turn['items']).flatMap((i) => toItem(i, cwd)));
      items = [...older, ...items];
      cursor = page['nextCursor'];
    } while (typeof cursor === 'string' && items.length < MAX_PAST_ITEMS);
    return newestItems(items, typeof cursor === 'string');
  });
}

function toItem(item: Raw, cwd: string): PastItem[] {
  switch (item['type']) {
    case 'userMessage': {
      const parts = list(item['content']).map((part) =>
        /image/i.test(text(part['type'])) ? '［画像］' : text(part['text']),
      );
      const written = parts.filter((part) => part.trim() !== '').join('\n');
      return written === '' ? [] : [{ kind: 'user', text: written }];
    }
    case 'agentMessage':
    case 'plan':
      return text(item['text']).trim() === '' ? [] : [{ kind: 'text', text: text(item['text']) }];
    default: {
      const tool = describeItem(item, cwd);
      if (tool === undefined) return [];
      const { isFailed, ...shown } = tool;
      return [{ kind: 'tool', ...shown, status: isFailed === true ? 'failed' : 'done' }];
    }
  }
}

export const codexHome = (): string => hostEnv['CODEX_HOME'] ?? join(homedir(), '.codex');

/** Codexの会話の記録に、送った文の印が残っているか。計画への返事は、いつも発言として送っている。 */
export async function wasDelivered(
  ref: string,
  marker: string,
): Promise<'delivered' | 'missing' | 'unknown'> {
  const root = join(codexHome(), 'sessions');
  const name = (await readdir(root, { recursive: true })).find((f) => f.endsWith(`${ref}.jsonl`));
  if (name === undefined) return 'unknown';
  const log = await readFile(join(root, name), 'utf8');
  return hasUserText(log, marker) ? 'delivered' : 'missing';
}

function hasUserText(log: string, marker: string): boolean {
  return log.split('\n').some((line) => {
    if (!line.includes(marker)) return false;
    try {
      const payload = record(record(JSON.parse(line))['payload']);
      return payload['type'] === 'message' && payload['role'] === 'user';
    } catch {
      return false; // 書いている途中の行
    }
  });
}
