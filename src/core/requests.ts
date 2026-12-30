/**
 * ほかのウィンドウが動かしている会話への依頼。届ける物の印（letters.ts）に、次の2つを足す。
 *
 * <番号>.taken    「受け付けた」（持ち主）か「取り消した」（送り手）。先に作れたほうだけが有効
 * <番号>.result   届かなかったか、届いたか分からない理由
 */
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import type { Mode } from '../shared/model';
import { createOnce, isMissing, readJson, replace } from './files';
import { LetterBox } from './letters';

/** 受け付けられないまま過ぎると、送り手が取り消す時間。持ち主も、過ぎた依頼は受け付けない。 */
export const REQUEST_LIMIT_MS = 30_000;

export type RequestBody =
  | { kind: 'send'; text: string; mode: Mode }
  | { kind: 'interrupt' }
  /** 会話のタブを前に出す。 */
  | { kind: 'reveal' }
  /** 届いたか分からない物を、送り直すか、届いたことにする。 */
  | { kind: 'redeliver'; itemId: string; send: boolean };
export type WindowRequest = RequestBody & { id: string; createdAt: string };
export type RequestOf<K extends RequestBody['kind']> = Extract<WindowRequest, { kind: K }>;

/** lost: 届かなかった。refused: 持ち主が断った。unknown: 届いたか分からない。 */
export type RequestResult = { state: 'lost' | 'refused' | 'unknown'; reason: string };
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
    let names: Set<string>;
    try {
      names = new Set(readdirSync(this.folderOf(conversationId)));
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    return [...names]
      .flatMap((name) => /^([A-Za-z0-9-]+)\.json$/.exec(name)?.[1] ?? [])
      .filter((id) => !names.has(`${id}.sent`) && !names.has(`${id}.result`))
      .flatMap((id) => this.read(conversationId, id) ?? [])
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** 受け付けるか、取り消す。相手が先ならfalse。 */
  take(conversationId: string, id: string, by: Taker): boolean {
    return createOnce(this.path(conversationId, id, 'taken'), JSON.stringify({ by }));
  }

  takenBy(conversationId: string, id: string): Taker | undefined {
    return readJson<{ by: Taker }>(this.path(conversationId, id, 'taken'))?.by;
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
    const result = readJson<RequestResult>(this.path(conversationId, id, 'result'));
    if (result !== undefined) return result;
    if (mark === 'sending') return { state: 'sending' };
    const by = this.takenBy(conversationId, id);
    if (by === 'sender') return { state: 'lost', reason: '取り消した' };
    return { state: by === undefined ? 'posted' : 'accepted' };
  }

  read(conversationId: string, id: string): WindowRequest | undefined {
    try {
      return readJson<WindowRequest>(this.path(conversationId, id, 'json'));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // 電源断などで壊れた依頼。中身が分からないので送らない
      this.setResult(conversationId, id, { state: 'lost', reason: '依頼の記録が壊れている' });
      return undefined;
    }
  }
}

/** 受け付けられないまま時間が過ぎた依頼の結果。 */
export const LATE: RequestResult = {
  state: 'lost',
  reason: `動かしているウィンドウが${REQUEST_LIMIT_MS / 1_000}秒の間に受け付けなかった`,
};

export function ageOf(request: WindowRequest): number {
  return Date.now() - Date.parse(request.createdAt);
}
