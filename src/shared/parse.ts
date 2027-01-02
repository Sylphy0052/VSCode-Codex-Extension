/** 画面から届いた値を確かめる。形が違う物は捨てる。 */
import {
  HANDOFF_OPS,
  isCliId,
  isMode,
  type Answer,
  type Choice,
  type FromChat,
  type FromClis,
  type FromNow,
  type FromPlan,
  type FromPlans,
  type FromTimeline,
  type FromSidebar,
  type FromViewer,
  type QueueOp,
} from './model';
import { isImageId } from './images';

type Raw = Record<string, unknown>;
const MAX_TEXT = 1_000_000;
/** 貼り付けた画像の、base64での長さ。これより大きな物は、画面の側で先に断る。 */
const MAX_PASTE = 8_000_000;
const MAX_QUERY = 300;

function isRecord(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TEXT;
}
function isVersion(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function parseAnswer(raw: unknown): Answer | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw['kind'] === 'permission' && typeof raw['allow'] === 'boolean') {
    const isForAll = raw['allow'] && raw['isForAll'] === true;
    return { kind: 'permission', allow: raw['allow'], ...(isForAll ? { isForAll } : {}) };
  }
  if (raw['kind'] === 'plan' && typeof raw['approve'] === 'boolean' && isText(raw['comment'])) {
    return { kind: 'plan', approve: raw['approve'], comment: raw['comment'] };
  }
  if (raw['kind'] === 'question' && isRecord(raw['answers'])) {
    const entries = Object.entries(raw['answers']);
    if (!entries.every(([, v]) => Array.isArray(v) && v.every(isText))) return undefined;
    return { kind: 'question', answers: Object.fromEntries(entries) as Record<string, string[]> };
  }
  return undefined;
}

const MAX_NAME = 200;
function parseChoice(raw: unknown): Choice | undefined {
  if (!isRecord(raw)) return undefined;
  const { model, effort } = raw;
  const isName = (value: unknown): value is string =>
    typeof value === 'string' && value !== '' && value.length <= MAX_NAME;
  if (model !== undefined && !isName(model)) return undefined;
  if (effort !== undefined && !isName(effort)) return undefined;
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

function parseQueueOp(raw: unknown): QueueOp | undefined {
  if (!isRecord(raw)) return undefined;
  const { op, id, text } = raw;
  if (op === 'resume') return { op };
  if (!isText(id)) return undefined;
  switch (op) {
    case 'edit':
    case 'cancel':
    case 'remove':
    case 'up':
    case 'down':
    case 'tell':
      return { op, id };
    case 'save':
      return isText(text) && text.trim() !== '' ? { op, id, text } : undefined;
    default:
      return undefined;
  }
}

const isIndex = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

export function parseFromChat(raw: unknown): FromChat | undefined {
  if (!isRecord(raw)) return undefined;
  switch (raw['type']) {
    case 'ready':
    case 'interrupt':
    case 'reveal':
    case 'pickFiles':
      return { type: raw['type'] };
    case 'files': {
      const { query } = raw;
      return isText(query) && query.length <= MAX_QUERY ? { type: 'files', query } : undefined;
    }
    case 'paste': {
      const { data } = raw;
      return typeof data === 'string' && data.length <= MAX_PASTE
        ? { type: 'paste', data }
        : undefined;
    }
    case 'image':
      return isImageId(raw['id']) ? { type: 'image', id: raw['id'] } : undefined;
    case 'picture':
    case 'openPicture':
      return isText(raw['itemId']) ? { type: raw['type'], itemId: raw['itemId'] } : undefined;
    case 'send': {
      const { text, cli, mode } = raw;
      const choice = parseChoice(raw['choice']);
      if (!isText(text) || text.trim() === '' || !isCliId(cli)) return undefined;
      if (!isMode(mode) || choice === undefined) return undefined;
      return { type: 'send', text, cli, mode, choice };
    }
    case 'choose': {
      const { cli, mode } = raw;
      const choice = parseChoice(raw['choice']);
      if (!isCliId(cli) || !isMode(mode)) return undefined;
      if (raw['choice'] === undefined) return { type: 'choose', cli, mode };
      return choice === undefined ? undefined : { type: 'choose', cli, mode, choice };
    }
    case 'catalog':
      return isCliId(raw['cli']) ? { type: 'catalog', cli: raw['cli'] } : undefined;
    case 'usage': {
      const { cli, isForced } = raw;
      return isCliId(cli)
        ? { type: 'usage', cli, ...(isForced === true ? { isForced } : {}) }
        : undefined;
    }
    case 'tell': {
      const { text, mode } = raw;
      if (!isText(text) || text.trim() === '' || !isMode(mode)) return undefined;
      return { type: 'tell', text, mode };
    }
    case 'queue': {
      const op = parseQueueOp(raw['op']);
      return op === undefined ? undefined : { type: 'queue', op };
    }
    case 'answer': {
      const answer = parseAnswer(raw['answer']);
      if (!isText(raw['itemId']) || answer === undefined) return undefined;
      return { type: 'answer', itemId: raw['itemId'], answer };
    }
    case 'redeliver':
      if (!isText(raw['itemId']) || typeof raw['send'] !== 'boolean') return undefined;
      return { type: 'redeliver', itemId: raw['itemId'], send: raw['send'] };
    case 'openPlan':
      return isVersion(raw['version']) ? { type: 'openPlan', version: raw['version'] } : undefined;
    case 'openEdit': {
      const { itemId, index } = raw;
      return isText(itemId) && isIndex(index) ? { type: 'openEdit', itemId, index } : undefined;
    }
    case 'changes':
      return { type: 'changes' };
    case 'openChange': {
      const { path } = raw;
      if (path === undefined) return { type: 'openChange' };
      return isText(path) ? { type: 'openChange', path } : undefined;
    }
    case 'openLink':
    case 'browse':
    case 'copyPlace':
      return isText(raw['href']) ? { type: raw['type'], href: raw['href'] } : undefined;
    case 'drafting': {
      const { isDrafting } = raw;
      return typeof isDrafting === 'boolean' ? { type: 'drafting', isDrafting } : undefined;
    }
    case 'handoff': {
      const op = HANDOFF_OPS.find((each) => each === raw['op']);
      return op === undefined ? undefined : { type: 'handoff', op };
    }
    default:
      return undefined;
  }
}

export function parseFromSidebar(raw: unknown): FromSidebar | undefined {
  if (!isRecord(raw)) return undefined;
  switch (raw['type']) {
    case 'ready':
    case 'newChat':
    case 'openFolder':
    case 'pick':
    case 'openClis':
    case 'openTimeline':
      return { type: raw['type'] };
    case 'open':
    case 'close': {
      const { type, conversationId } = raw;
      return isText(conversationId) ? { type, conversationId } : undefined;
    }
    case 'answer':
      return isText(raw['key']) ? { type: 'answer', key: raw['key'] } : undefined;
    case 'focusFolder':
      return isText(raw['path']) ? { type: 'focusFolder', path: raw['path'] } : undefined;
    default:
      return undefined;
  }
}

export function parseFromNow(raw: unknown): FromNow | undefined {
  if (!isRecord(raw)) return undefined;
  const { type, key } = raw;
  if (type === 'ready' || type === 'newChat' || type === 'openFolder') return { type };
  if (type === 'openTimeline') return { type };
  if (!isText(key)) return undefined;
  switch (type) {
    case 'show':
    case 'later':
    case 'interrupt':
    case 'close':
    case 'openChat':
      return { type, key };
    case 'answer': {
      const answer = parseAnswer(raw['answer']);
      if (!isText(raw['itemId']) || answer === undefined) return undefined;
      return { type, key, itemId: raw['itemId'], answer };
    }
    case 'openEdit': {
      const { itemId, index } = raw;
      return isText(itemId) && isIndex(index) ? { type, key, itemId, index } : undefined;
    }
    case 'resume':
      return isText(raw['text']) ? { type, key, text: raw['text'] } : undefined;
    case 'redeliver':
      return typeof raw['send'] === 'boolean' ? { type, key, send: raw['send'] } : undefined;
    default:
      return undefined;
  }
}

export function parseFromClis(raw: unknown): FromClis | undefined {
  if (!isRecord(raw)) return undefined;
  const { type, cli, seen, unreadable } = raw;
  if (type === 'ready' || type === 'refresh') return { type };
  if (!isCliId(cli)) return undefined;
  if (type === 'login' || type === 'askLogout' || type === 'openSetting') return { type, cli };
  if (type !== 'logout' || !Array.isArray(seen) || !seen.every(isText)) return undefined;
  return typeof unreadable === 'number' ? { type, cli, seen, unreadable } : undefined;
}

/** 夏時間の切り替わる日は、23時間か25時間になる。 */
const DAY_HOURS = { min: 22, max: 26 };
const HOUR_MS = 60 * 60_000;

export function parseFromTimeline(raw: unknown): FromTimeline | undefined {
  if (!isRecord(raw)) return undefined;
  const { type, from, to, conversationId } = raw;
  if (type === 'newChat' || type === 'openFolder' || type === 'openNow') return { type };
  if (type === 'open') return isText(conversationId) ? { type, conversationId } : undefined;
  if (type !== 'show' || typeof from !== 'number' || typeof to !== 'number') return undefined;
  const hours = (to - from) / HOUR_MS;
  return hours >= DAY_HOURS.min && hours <= DAY_HOURS.max ? { type, from, to } : undefined;
}

export function parseFromPlans(raw: unknown): FromPlans | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw['type'] === 'ready') return { type: 'ready' };
  const { conversationId, version } = raw;
  if (raw['type'] !== 'open' || !isText(conversationId) || !isVersion(version)) return undefined;
  return { type: 'open', conversationId, version };
}

export function parseFromPlan(raw: unknown): FromPlan | undefined {
  if (!isRecord(raw)) return undefined;
  switch (raw['type']) {
    case 'ready':
    case 'openChat':
    case 'openHistory':
      return { type: raw['type'] };
    case 'show':
      return isVersion(raw['version']) ? { type: 'show', version: raw['version'] } : undefined;
    case 'answer': {
      const answer = parseAnswer(raw['answer']);
      if (!isText(raw['itemId']) || answer?.kind !== 'plan') return undefined;
      return { type: 'answer', itemId: raw['itemId'], answer };
    }
    default:
      return undefined;
  }
}

export function parseFromViewer(raw: unknown): FromViewer | undefined {
  if (!isRecord(raw)) return undefined;
  switch (raw['type']) {
    case 'ready':
      return { type: 'ready' };
    case 'openLink':
      return isText(raw['href']) ? { type: 'openLink', href: raw['href'] } : undefined;
    case 'send': {
      const { conversationId, approve, comment } = raw;
      if (!isText(conversationId) || typeof approve !== 'boolean' || !isText(comment)) {
        return undefined;
      }
      return { type: 'send', conversationId, approve, comment };
    }
    default:
      return undefined;
  }
}
