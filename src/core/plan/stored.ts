/** 残してある計画を読む。 */
import { CLI_NAMES } from '../../shared/model';
import type { ConversationMeta, ConversationStore } from '../store';
import { renderPlan } from './html';

/** 計画の本文のHTML。その版が無ければundefined。 */
export function planHtml(
  store: ConversationStore,
  { id, cli, title }: Pick<ConversationMeta, 'id' | 'cli' | 'title'>,
  version: number,
): string | undefined {
  const saved = store.readPlanHtml(id, version);
  if (saved !== undefined) return saved;
  // HTMLを書く前に落ちた版は、残した本文から作り直す
  const plan = store.readPlan(id, version);
  if (plan === undefined) return undefined;
  const previous = store.readPlan(id, version - 1)?.markdown;
  return renderPlan({
    markdown: plan.markdown,
    version,
    cliName: CLI_NAMES[cli],
    conversation: title,
    createdAt: new Date(plan.createdAt).toLocaleString('ja-JP'),
    ...(previous === undefined ? {} : { previous }),
  }).html;
}
