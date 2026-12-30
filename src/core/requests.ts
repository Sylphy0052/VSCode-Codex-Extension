/**
 * ほかのウィンドウが動かしている会話への依頼。届ける物の印（letters.ts）に、次の2つを足す。
 *
 * <番号>.taken    「受け付けた」（持ち主）か「取り消した」（送り手）。先に作れたほうだけが有効
 * <番号>.result   届かなかったか、届いたか分からない理由。別の会話から届いた文では、途中の進み具合も書く
 * <番号>.answer   質問への答え
 */
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import type { Choice, Mode, Peer, QueueOp } from '../shared/model';
import { createOnce, isMissing, readJson, replace } from './files';
import { LetterBox } from './letters';

/** 受け付けられないまま過ぎると、送り手が取り消す時間。持ち主も、過ぎた依頼は受け付けない。 */
export const REQUEST_LIMIT_MS = 30_000;

export type RequestBody =
  /** isResume: 「いま」から、止まった作業の続きを頼む発言か。ほかの画面からの依頼には無い。 */
  | { kind: 'send'; text: string; mode: Mode; isResume?: boolean }
  /** 応答の途中へ、作業を止めずに伝える。 */
  | { kind: 'tell'; text: string; mode: Mode }
  | { kind: 'queue'; op: QueueOp }
  /** 権限と、選んでいればモデルと深さを変える。 */
  | { kind: 'choose'; mode: Mode; choice?: Choice }
  | { kind: 'interrupt' }
  /** 会話を閉じずに、CLIだけを止める。 */
  | { kind: 'halt' }
  /** 会話のタブを前に出す。 */
  | { kind: 'reveal' }
  /** 届いたか分からない物を、送り直すか、届いたことにする。 */
  | { kind: 'redeliver'; itemId: string; send: boolean }
  /** 別の会話のAIが書いた文。 */
  | { kind: 'message'; text: string; from: Peer; expectReply: boolean }
  /** 別の会話のAIからの、会話の流れに混ぜない質問。 */
  | { kind: 'ask'; question: string; from: Peer };
export type WindowRequest = RequestBody & { id: string; createdAt: string };
/** 頼んで、できなかったこと。 */
export interface Undelivered {
  id: string;
  body: RequestBody;
  reason: string;
  /** 頼んだときに預かった、送れなかった文。 */
  draft?: string;
}
export type RequestOf<K extends RequestBody['kind']> = Extract<WindowRequest, { kind: K }>;

/**
 * lost: 届かなかった。refused: 持ち主が断った。unknown: 届いたか分からない。
 * 別の会話から届いた文だけの物。queued: 待ち行列にある（reasonは待っている理由）。sending: CLIへ送っている。
 */
export type RequestResult = {
  state: 'lost' | 'refused' | 'unknown' | 'queued' | 'sending';
  reason: string;
};
export type RequestState =
  { state: 'posted' | 'accepted' | 'sending' | 'delivered' } | RequestResult;
type Taker = 'owner' | 'sender';

export class RequestBox extends LetterBox {
  post(conversationId: string, request: WindowRequest): void {
    mkdirSync(this.folderOf(conversationId), { recursive: true, mode: 0o700 });
    createOnce(this.path(conversationId, request.id, 'json'), JSON.stringify(request));
  }

  /** 終わっていない依頼。古い順。 */
  pending(conversationId: string): WindowRequest[] {
    return this.list(conversationId, (names, id) => {
      return !names.has(`${id}.sent`) && !names.has(`${id}.result`);
    });
  }
  /** 終わった物も含む、全部の依頼。古い順。 */
  all(conversationId: string): WindowRequest[] {
    return this.list(conversationId, () => true);
  }

  private list(
    conversationId: string,
    isWanted: (names: ReadonlySet<string>, id: string) => boolean,
  ): WindowRequest[] {
    let names: Set<string>;
    try {
      names = new Set(readdirSync(this.folderOf(conversationId)));
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    return [...names]
      .flatMap((name) => /^([A-Za-z0-9-]+)\.json$/.exec(name)?.[1] ?? [])
      .filter((id) => isWanted(names, id))
      .flatMap((id) => this.read(conversationId, id) ?? [])
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** 受け付けるか、取り消す。相手が先ならfalse。 */
  take(conversationId: string, id: string, by: Taker): boolean {
    return createOnce(this.path(conversationId, id, 'taken'), JSON.stringify({ by }));
  }

  takenBy(conversationId: string, id: string): Taker | undefined {
    // 壊れて誰の物か分からない印は、取り消しとみなす。二重に送るより、届かなかったと出すほうがよい
    const broken = { by: 'sender' } as const;
    return readOr<{ by: Taker }>(this.path(conversationId, id, 'taken'), broken)?.by;
  }

  setResult(conversationId: string, id: string, result: RequestResult): void {
    replace(this.path(conversationId, id, 'result'), JSON.stringify(result));
  }
  /** 送り直す。 */
  clearResult(conversationId: string, id: string): void {
    rmSync(this.path(conversationId, id, 'result'), { force: true });
  }

  state(conversationId: string, id: string): RequestState {
    const mark = this.mark(conversationId, id);
    if (mark === 'sent') return { state: 'delivered' };
    const result = readOr<RequestResult>(this.path(conversationId, id, 'result'), BROKEN);
    if (result !== undefined) return result;
    if (mark === 'sending') return { state: 'sending' };
    const by = this.takenBy(conversationId, id);
    if (by === 'sender') return { state: 'lost', reason: '取り消した' };
    return { state: by === undefined ? 'posted' : 'accepted' };
  }

  /** 今の状態。受け付けられないまま時間が過ぎた物は、取り消す。送り手が呼ぶ。 */
  stateOrLate(conversationId: string, id: string, postedAt: number): RequestState {
    const state = this.state(conversationId, id);
    if (state.state !== 'posted' || Date.now() - postedAt < REQUEST_LIMIT_MS) return state;
    // 取り消すより先に受け付けられていたら、そのまま結果を待つ
    if (!this.take(conversationId, id, 'sender')) return this.state(conversationId, id);
    this.setResult(conversationId, id, LATE);
    return LATE;
  }

  /** 質問に答えた。 */
  answer(conversationId: string, id: string, answer: string): void {
    replace(this.path(conversationId, id, 'answer'), JSON.stringify({ answer }));
    this.markSent(conversationId, id);
  }
  readAnswer(conversationId: string, id: string): string | undefined {
    const path = this.path(conversationId, id, 'answer');
    return readOr<{ answer: string } | undefined>(path, undefined)?.answer;
  }

  read(conversationId: string, id: string): WindowRequest | undefined {
    try {
      return readJson<WindowRequest>(this.path(conversationId, id, 'json'));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // 電源断などで壊れた依頼。中身が分からないので送らない
      this.setResult(conversationId, id, BROKEN);
      return undefined;
    }
  }
}

/** 電源断などで中身が壊れていたら、代わりの値を返す。 */
function readOr<T>(path: string, broken: T): T | undefined {
  try {
    return readJson<T>(path);
  } catch (error) {
    if (error instanceof SyntaxError) return broken;
    throw error;
  }
}

const BROKEN: RequestResult = { state: 'lost', reason: '依頼の記録が壊れている' };
/** 受け付けられないまま時間が過ぎた依頼の結果。 */
export const LATE: RequestResult = {
  state: 'lost',
  reason: `動かしているウィンドウが${REQUEST_LIMIT_MS / 1_000}秒の間に受け付けなかった`,
};

export function ageOf(request: WindowRequest): number {
  return Date.now() - Date.parse(request.createdAt);
}
