/** Codexの公式の画像生成で、1枚作る。残らない会話を1つ開き、画像が届いたら止める（0.180.0で確かめた形）。 */
import { randomBytes } from 'node:crypto';
import type { CodexOptions } from '../adapters/codex';
import { closedThread } from '../adapters/codexAsk';
import { greetCodex } from '../adapters/codexHistory';
import { noAllowance, NO_PICTURE, pictureFailure, pictureOf } from '../adapters/codexPicture';
import { CodexUsage } from '../adapters/codexUsage';
import { record, text, type Raw } from '../adapters/raw';
import { withRpc } from '../adapters/rpc';
import type { Spent, Unmeasured } from '../../shared/spent';
import { toPast } from '../peers/words';
import type { PictureSource } from './box';

const LIMIT_MINUTES = 5;
const MAX_REASON = 500;
/** 画像が届いてから、使った量の知らせを待つ長さ。知らせは、応答の1回分が終わった後に届く。 */
export const USAGE_WAIT_MS = 10_000;
const NOT_CLOSED = 'Codexが読める場所を、渡した画像だけに絞れなかった';
const NO_LOGIN = 'Codexにログインしていない。利用者に、Codexへログインしてもらう';

export type DrawOptions = Pick<CodexOptions, 'command' | 'connect'>;
export interface Drawn {
  source: PictureSource;
  /** Codexが実際に使った、画像の説明。知らせなければ空。 */
  said: string;
}

/**
 * 画像の作業場所だけを読める、残らない会話の設定。Codexの画像生成は、頼む文に書いてある場所の画像を、
 * 道具を全部止めても自分で読んで送る。読むだけの囲いでは、どこの画像でも読めた（0.180.0で確かめた）。
 */
function closedIn(cwd: string, config: Raw): Raw & { permissions: string } {
  // 利用者の設定に同じ名前の組があると、混ざって読める場所が広がる
  const name = `agent-sessions-draw-${randomBytes(8).toString('hex')}`;
  if (Object.hasOwn(record(config['permissions']), name)) throw new Error(NOT_CLOSED);
  const closed = closedThread(config);
  return {
    approvalPolicy: closed['approvalPolicy'],
    permissions: name,
    config: {
      ...record(closed['config']),
      permissions: { [name]: { filesystem: { [cwd]: 'read' } } },
    },
  };
}

const requestOf = (prompt: string, hasImages: boolean): string =>
  `Use the built-in image generation tool to generate exactly one image${hasImages ? ', using the attached images as the input to edit or as references' : ''}. Do not run shell commands.\n\n${prompt}`;

interface DrawQuery {
  /** 空の作業場所。 */
  cwd: string;
  prompt: string;
  /** cwdの中へ写した画像。 */
  images: readonly string[];
  signal: AbortSignal;
  /** 使った量。画像の分の知らせが届かないまま止めたら、分からなかったことを1回だけ伝える。 */
  onSpent(spent: Spent | Unmeasured): void;
}

interface Progress {
  /** 応答を頼んで、量の知らせをまだ受けていないか。 */
  isPending: boolean;
  model: string;
  drawn?: Drawn;
}

/** 作れなければ、理由を投げる。 */
export async function drawCodex(options: DrawOptions, query: DrawQuery): Promise<Drawn> {
  const progress: Progress = { isPending: false, model: '' };
  try {
    return await drawOnce(options, query, progress);
  } catch (error) {
    // 量を待つ間にCLIが落ちたか、時間が過ぎた。できた画像は捨てない
    if (progress.drawn === undefined || query.signal.aborted) throw error;
    return progress.drawn;
  } finally {
    // 応答を始める前に断られたら、何も使っていない
    if (progress.isPending) query.onSpent({ model: progress.model, isUnknown: true });
  }
}

function drawOnce(
  { command, connect }: DrawOptions,
  query: DrawQuery,
  progress: Progress,
): Promise<Drawn> {
  const { cwd, prompt, images, signal } = query;
  const spending = new CodexUsage();
  let thread = '';
  let answer = '';
  let finish: (drawn: Drawn) => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const drawn = new Promise<Drawn>((resolve, reject) => {
    [finish, fail] = [resolve, reject];
  });
  // 応答を待ち始める前に届いた失敗を、受ける相手の無い失敗にしない
  drawn.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  /** 画像ができていれば渡す。 */
  const release = (): void => {
    clearTimeout(timer);
    if (progress.drawn !== undefined) finish(progress.drawn);
  };
  const onNotification = (method: string, params: Raw): void => {
    if (thread === '' || params['threadId'] !== thread) return;
    if (method === 'turn/started') progress.isPending = true;
    const tokens = spending.watch(method, params);
    if (tokens !== undefined) {
      progress.isPending = false;
      query.onSpent({ model: progress.model, ...tokens });
      release();
    }
    const item = record(params['item']);
    if (method === 'item/completed' && item['type'] === 'agentMessage') answer = text(item['text']);
    // 2枚目を作り始めたら、量を待たずに止める
    if (method === 'item/started' && item['type'] === 'imageGeneration') release();
    const isMade = method === 'item/completed' && item['type'] === 'imageGeneration';
    if (isMade && progress.drawn === undefined) {
      const reason = pictureFailure(item);
      const source = pictureOf(item);
      if (reason !== undefined) fail(new Error(reason));
      else if (source === undefined) fail(new Error(NO_PICTURE));
      else {
        progress.drawn = { source, said: text(item['revisedPrompt']) };
        progress.isPending = true;
        timer = setTimeout(release, USAGE_WAIT_MS);
        timer.unref();
      }
    }
    if (method !== 'turn/completed') return;
    release();
    fail(new Error(whyNone(record(params['turn']), answer)));
  };
  const options = {
    ...{ command, connect, cwd, onNotification, signal, waitsGone: true },
    limitMs: LIMIT_MINUTES * 60_000,
    late: `${LIMIT_MINUTES}分たっても、画像ができなかった`,
  };
  return withRpc({ ...options, args: ['app-server'] }, async (rpc) => {
    await greetCodex(rpc);
    const { account, requiresOpenaiAuth } = await rpc.call('account/read', { refreshToken: false });
    if (requiresOpenaiAuth === true && (account ?? null) === null) throw new Error(NO_LOGIN);
    const { config } = await rpc.call('config/read', { cwd, includeLayers: false });
    const closed = closedIn(cwd, record(config));
    const opened = await rpc.call('thread/start', { ...{ cwd, ephemeral: true }, ...closed });
    if (text(record(opened['activePermissionProfile'])['id']) !== closed.permissions) {
      throw new Error(NOT_CLOSED);
    }
    thread = text(record(opened['thread'])['id']);
    if (thread === '') throw new Error('Codexが会話を開けなかった');
    progress.model = text(opened['model']);
    const input = [
      { type: 'text', text: requestOf(prompt, images.length > 0), text_elements: [] },
      ...images.map((path) => ({ type: 'localImage', path })),
    ];
    await rpc.call('turn/start', { threadId: thread, effort: 'low', input });
    return drawn;
  });
}

/** 画像が届かないまま、応答が終わった理由。 */
function whyNone(turn: Raw, answer: string): string {
  const error = record(turn['error']);
  const info = error['codexErrorInfo'];
  if (info === 'usageLimitExceeded') return noAllowance();
  if (info === 'unauthorized') return NO_LOGIN;
  const failed = quoted(text(error['message']));
  if (turn['status'] !== 'completed') return `Codexの応答が失敗した: ${failed || '理由は不明'}`;
  const said = quoted(answer);
  return `Codexが、画像を作らずに応答を終えた${said === '' ? '' : `。Codexの返事: ${said}`}`;
}
/** 切る前の全文で、認証情報と紛らわしい印を除く。 */
const quoted = (words: string): string => toPast(words).slice(0, MAX_REASON);
