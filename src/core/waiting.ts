/** 会話の項目から、一覧に出す「今の様子」を取り出す。 */
import type { Item, WaitingRequest } from '../shared/model';
import { toLabel } from './label';

const MAX_WAITING_TITLE = 200;
const MAX_TOOL_TITLE = 100;

/** いちばん新しく始めて、まだ動いている道具。無ければ、動いている下位のエージェント。 */
export function runningTool(items: Item[]): string | undefined {
  const tool = items.findLast((item) => item.kind === 'tool' && item.status === 'running');
  if (tool?.kind === 'tool') return toLabel(tool.title, MAX_TOOL_TITLE);
  const agent = items.findLast((item) => item.kind === 'agent' && item.status === 'running');
  return agent?.kind === 'agent'
    ? toLabel(`下位のエージェント: ${agent.name}`, MAX_TOOL_TITLE)
    : undefined;
}

/** 返事を待っている要求。前からある物は、待ち始めた時刻を保つ。 */
export function waitingRequests(items: Item[], before: WaitingRequest[]): WaitingRequest[] {
  const since = new Date().toISOString();
  return items.flatMap((item) => {
    if (!('state' in item) || item.state !== 'waiting') return [];
    const known = before.find(({ itemId }) => itemId === item.id);
    const title = item.kind === 'question' ? (item.questions[0]?.text ?? '') : item.title;
    const shown = toLabel(title, MAX_WAITING_TITLE);
    return [known ?? { itemId: item.id, kind: item.kind, title: shown, since }];
  });
}
