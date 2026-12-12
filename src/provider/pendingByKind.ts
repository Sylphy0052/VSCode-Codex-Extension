import { formatSessionTarget, type SessionTarget } from '../orchestrator/sessionBridge';
import { sameConversationTarget, type ConversationTarget } from './conversation';

// 既存の共有一覧はSessionTargetだけを持つ。BASEの対象と部分一致させない。
type Target = ConversationTarget | SessionTarget;

function sameTarget(a: Target, b: Target): boolean {
  if ('sessionId' in a) return 'sessionId' in b && sameConversationTarget(a, b);
  return (
    !('sessionId' in b) &&
    a.provider === b.provider &&
    a.windowId === b.windowId &&
    a.threadId === b.threadId
  );
}

interface Request {
  kind: string;
  requestId?: string | undefined;
  id: string;
  payload?: { requestId?: string | undefined };
}

function pendingRequestKey(item: Request): string {
  return JSON.stringify([item.kind, item.requestId ?? item.payload?.requestId ?? item.id]);
}

export function pendingIdentity(
  item: Request & (SessionTarget | { session: SessionTarget }),
): string {
  const target = 'session' in item ? item.session : item;
  return JSON.stringify([formatSessionTarget(target), pendingRequestKey(item)]);
}

/** 所有側の未処理一覧から毎回作り直す。回答・取消・失効で消えた要求を持ち越さない。 */
export function pendingByKind<T extends Request>(
  target: Target,
  items: readonly T[],
  targetOf: (item: T) => Target,
) {
  const unique = new Map<string, T>();
  for (const item of items) {
    if (item.kind !== 'taskRunQuestion' && sameTarget(target, targetOf(item))) {
      unique.set(pendingRequestKey(item), item);
    }
  }
  const questions: T[] = [];
  const approvals: T[] = [];
  const handoffs: T[] = [];
  const unknown: T[] = [];
  for (const item of unique.values()) {
    switch (item.kind) {
      case 'askUserQuestion':
      case 'codexPrompt':
        questions.push(item);
        break;
      case 'toolApproval':
      case 'workflowApproval':
        approvals.push(item);
        break;
      case 'handoff':
        handoffs.push(item);
        break;
      default:
        unknown.push(item);
    }
  }
  return { questions, approvals, handoffs, unknown };
}
