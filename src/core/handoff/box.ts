/**
 * 引き継ぎの結果の記録。親の会話のフォルダーに、1回の引き継ぎにつき1つだけ残る。
 *
 * <番号>.json   どう決まったか。初めの1つだけが残るので、2つのウィンドウが別々に決めることが無い
 * <番号>.sent   引き継ぎ先が、始めの文を預かった印
 * waits.jsonl   自動の引き継ぎが、裏の作業の終わりを待った記録
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { isCliId, isMode, type Choice, type CliId, type Mode } from '../../shared/model';
import { createOnce, readJson } from '../files';
import { isId, LetterBox } from '../letters';
import { isCarried, type Carried } from '../queueRecord';

/** 会話の保存領域にある、AIが作った画像。titleは、何の画像かの文。 */
export interface MadePicture {
  path: string;
  title?: string;
}
/** 引き継ぎ先の会話。これだけで会話を作れるので、作る途中で落ちてもやり直せる。 */
export interface Heir {
  /** 引き継ぎ先の会話の番号。 */
  id: string;
  /** 始めの文の番号。決めておくと、やり直しても2度は送らない。 */
  openingId: string;
  /** 始めの文。 */
  text: string;
  /** 引き継ぎ元の会話と、その引き継ぎの番号。 */
  origin: { conversationId: string; handoff: string };
  title: string;
  cli: CliId;
  cwd: string;
  mode: Mode;
  workMode?: Mode;
  choice?: Choice;
  /** いちばん始めの頼み。何度引き継いでも変えずに渡す。 */
  purpose: string;
  /** 利用者の発言。引き継いだ後に発言が無いまま、また引き継いでも、頼みを失わないように渡す。 */
  said: string[];
  /** saidと同じ並びの、その発言の前にAIが尋ねた文。無い発言はnull。 */
  asked?: (string | null)[];
  /** 前の会話までに作った画像。古い順。1枚も無ければ無い。 */
  pictures?: MadePicture[];
  /** 利用者が何も言わないまま、自動の引き継ぎが続いた回数。手で引き継いだ物には無い。 */
  autoRuns?: number;
  /** 送信待ちの指示。引き継ぎ先で、始めの文の後に送る。 */
  queue?: Carried;
}
/** moved: 引き継ぎ先へ移した。親はもう動かさない。dropped: やめた。親をそのまま使う。 */
export type Outcome =
  { kind: 'moved'; at: string; heir: Heir } | { kind: 'dropped'; at: string; reason: string };

/** 裏の作業だけが理由で、引き継ぎを待ったこと。 */
export interface HandoffWait {
  at: string;
  ms: number;
  /** gone: 作業が終わった。turn: 残ったまま、次の応答が始まった。stopped: 止めたか、引き継がないことになった。 */
  how: 'gone' | 'turn' | 'stopped';
  /** 待っていた作業。nameは、認証情報を伏せてある。 */
  tasks: { kind: string; name: string }[];
}

export class HandoffBox extends LetterBox {
  /** 結果を決める。先に決まっていれば、何も変えずにそれを返す。 */
  decide(conversationId: string, id: string, outcome: Outcome): Outcome {
    mkdirSync(this.folderOf(conversationId), { recursive: true, mode: 0o700 });
    if (createOnce(this.path(conversationId, id, 'json'), JSON.stringify(outcome))) return outcome;
    const first = this.read(conversationId, id);
    if (first === undefined) throw new Error(`引き継ぎの記録が消えた: ${id}`);
    return first;
  }

  addWait(conversationId: string, wait: HandoffWait): void {
    const folder = this.folderOf(conversationId);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    appendFileSync(`${folder}/waits.jsonl`, `\n${JSON.stringify(wait)}`, { mode: 0o600 });
  }

  /** まだ決まっていなければundefined。壊れていれば投げる。 */
  read(conversationId: string, id: string): Outcome | undefined {
    const saved = readJson<unknown>(this.path(conversationId, id, 'json'));
    if (saved === undefined) return undefined;
    if (!isOutcome(saved)) throw new Error(`引き継ぎの記録が壊れている: ${id}`);
    return saved;
  }
}

const isText = (value: unknown): value is string => typeof value === 'string';

function isOutcome(raw: unknown): raw is Outcome {
  const { kind, at, reason, heir } = (raw ?? {}) as Record<string, unknown>;
  if (!isText(at)) return false;
  return kind === 'dropped' ? isText(reason) : kind === 'moved' && isHeir(heir);
}
function isHeir(raw: unknown): raw is Heir {
  const heir = (raw ?? {}) as Partial<Record<keyof Heir, unknown>>;
  const { id, openingId, text, title, cli, cwd, mode, workMode, purpose, said } = heir;
  const { asked, autoRuns, queue } = heir;
  const { conversationId, handoff } = (heir.origin ?? {}) as Record<string, unknown>;
  return (
    [id, openingId, conversationId, handoff].every((each) => isText(each) && isId(each)) &&
    [text, title, cwd, purpose].every(isText) &&
    isCliId(cli) &&
    isMode(mode) &&
    (workMode === undefined || isMode(workMode)) &&
    Array.isArray(said) &&
    said.every(isText) &&
    (asked === undefined ||
      (Array.isArray(asked) && asked.every((each) => each === null || isText(each)))) &&
    (autoRuns === undefined || Number.isSafeInteger(autoRuns)) &&
    (queue === undefined || isCarried(queue))
  );
}
