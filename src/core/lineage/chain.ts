/** 会話が引き継いだ前の会話を、始めの会話までたどる。旧版で続けた分も、旧版の記録から拾う。 */
import type { CliId, Item, PlanState } from '../../shared/model';
import { toLabel } from '../label';
import { toPast } from '../peers/words';
import type { ConversationMeta, ConversationStore } from '../store';
import type { OldLink, OldRecords } from './old';
import { OldTalk } from './talk';

/** たどる数の上限。 */
const MAX_CHAIN = 300;
/** 引き継ぎの文の始まり。途中に例として書いてある物は当てない。 */
const HANDOFF = /^\s*(?:`{3,}\w*\n)?#[^\n]*\nschema: handoff\/v1\s*?(?:\n|$)/;
/** 手で引き継いだ文の、引き継ぎ元の記録の場所。終わりが、CLIの側の会話の番号。 */
const SOURCE = /--utterances [^\n]*?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl/;
/** 旧版の申し送りにある、作業場所の行。 */
const NOTE_FOLDER = /^- 作業ディレクトリ: (.+)$/m;
/** 旧版が、別の会話から届いた文に付けた始めの行。 */
const OLD_LETTER =
  /^[ \t]*----- \[[^\]\n]+\] [^\n]+\.(?:message|question)の出力（別のセッションから/m;
/** Claude Codeが、利用者の発言の形で会話へ入れる知らせ。 */
const INJECTED = /^\s*<(?:agent-message|task-notification|local-command|system-reminder)/;

export type Who = 'user' | 'ai' | 'peer' | 'auto' | 'letter' | 'plan' | 'note';
/** 記録の1件。認証情報と、紛らわしい印は除いてある。 */
export interface Voice {
  who: Who;
  text: string;
  at?: number;
}
/** 引き継ぎでつながる会話の1つ。 */
export interface Generation {
  /** CLIの側か、作り直し版の会話の番号。 */
  id: string;
  /** 作り直し版の会話か。 */
  isOwn?: true;
  cli?: CliId;
  folder?: string;
  from?: number;
  to?: number;
  voices: Voice[];
  /** 記録はあるが、読めなかった理由。 */
  problem?: string;
}
export interface Lineage {
  /** 古い順。最後が、尋ねた会話。 */
  generations: Generation[];
  /** 多すぎて、古い分を省いたか。 */
  isCut: boolean;
}
/** 手元のモデルで動かした会話が混じる。 */
export class LocalOnly extends Error {}

/** 手で引き継いだ元の会話は、作業場所が同じときだけ読む。 */
const NOT_FOLLOWED =
  '引き継ぎの文にある前の会話は、記録が無いか、読めないか、作業場所が違うので、たどっていない';

type Step = { meta: Readonly<ConversationMeta> } | { link: OldLink };

export async function readLineage(
  store: ConversationStore,
  old: OldRecords,
  caller: Readonly<ConversationMeta>,
): Promise<Lineage> {
  const found: Generation[] = [];
  const seen = new Set<string>();
  const talk = new OldTalk(old);
  let step: Step | undefined = { meta: caller };
  while (step !== undefined && found.length < MAX_CHAIN) {
    const ref = 'meta' in step ? (step.meta.sessionRef ?? step.meta.id) : step.link.parent;
    if (seen.has(ref)) break;
    seen.add(ref);
    let generation: Generation =
      'meta' in step ? ownOf(store, step.meta) : await oldOf(old, step.link, talk);
    let link: OldLink | undefined;
    try {
      link = await old.linkOf(ref);
    } catch (error) {
      generation = withProblem(generation, `引き継ぎ元を読めない（${reasonOf(error)}）`);
    }
    let next: Step | undefined = link === undefined ? undefined : { link };
    const origin = 'meta' in step ? step.meta.origin?.conversationId : undefined;
    if (next === undefined && origin !== undefined) {
      try {
        const meta = store.readMeta(origin);
        if (meta === undefined) throw new Error('記録が無い');
        next = { meta };
      } catch (error) {
        generation = withProblem(generation, `引き継ぎ元を読めない（${reasonOf(error)}）`);
      }
    }
    if (next === undefined) {
      const parent = parentIn(generation);
      next = parent === undefined ? undefined : await byText(store, old, parent, caller.cwd);
      if (parent !== undefined && next === undefined) {
        generation = withProblem(generation, NOT_FOLLOWED);
      }
    }
    // 写した会話の作った時刻は、写した時の物。引き継いだ時刻が分かれば、そちらが始まり
    found.push({ ...generation, ...(link?.at === undefined ? {} : { from: link.at }) });
    step = next;
  }
  const isCut = step !== undefined && found.length >= MAX_CHAIN;
  const local = await old.localIds();
  const isMixed = [...seen, ...talk.sessionIds].some((id) => local.has(id));
  // 読めない所に、手元のモデルの会話がつながっているかもしれない
  const isUnsure = isCut || found.some(({ problem }) => problem !== undefined);
  if (isMixed || (local.size > 0 && isUnsure)) throw new LocalOnly();
  return { generations: found.reverse(), isCut };
}

function reasonOf(error: unknown): string {
  // JSONの例外の文には、中身の切れ端が入る
  if (error instanceof SyntaxError) return '記録が壊れている';
  return error instanceof Error ? error.message : String(error);
}
const withProblem = (generation: Generation, problem: string): Generation => ({
  ...generation,
  problem: [generation.problem, problem].filter((each) => each !== undefined).join('。'),
});

/** 利用者が引き継ぎの文を貼って始めた会話の、引き継ぎ元の番号。 */
function parentIn({ voices }: Generation): string | undefined {
  const first = voices.find(({ who }) => who === 'user')?.text ?? '';
  return HANDOFF.test(first) ? SOURCE.exec(first)?.[1] : undefined;
}
async function byText(
  store: ConversationStore,
  old: OldRecords,
  parent: string,
  cwd: string,
): Promise<Step | undefined> {
  const meta = store.list().conversations.find(({ sessionRef }) => sessionRef === parent);
  if (meta !== undefined) return meta.cwd === cwd ? { meta } : undefined;
  const link = { parent };
  try {
    return folderIn(await old.notesOf(link)) === cwd ? { link } : undefined;
  } catch {
    return undefined;
  }
}
const folderIn = (notes: string[]): string | undefined =>
  notes.map((note) => NOTE_FOLDER.exec(note)?.[1]?.trim()).find((path) => path !== undefined);

function voice(who: Who, text: string, time?: string | number): Voice[] {
  const safe = toPast(text);
  const at = typeof time === 'string' ? Date.parse(time) : (time ?? Number.NaN);
  return safe === '' ? [] : [{ who, text: safe, ...(Number.isNaN(at) ? {} : { at }) }];
}
function userVoice(text: string, time?: string): Voice[] {
  if (INJECTED.test(text)) return voice('auto', text, time);
  return voice(OLD_LETTER.test(text) ? 'peer' : 'user', text, time);
}

function ownOf(store: ConversationStore, meta: Readonly<ConversationMeta>): Generation {
  const { id, cli, cwd: folder, createdAt, lastActiveAt } = meta;
  const about = { id, cli, folder, from: Date.parse(createdAt), to: Date.parse(lastActiveAt) };
  const problems = new Set<string>();
  const attempt = <T>(read: () => T[]): T[] => {
    try {
      return read();
    } catch (error) {
      problems.add(`発言の一部を読めない（${reasonOf(error)}）`);
      return [];
    }
  };
  const items = attempt(() => {
    const { items, isBroken } = store.readItemsWithGap(id);
    if (isBroken) problems.add('発言の一部を読めない（壊れた行がある）');
    return items;
  });
  const voices = items.flatMap((item) => attempt(() => voicesOf(store, id, item)));
  return { ...about, isOwn: true, voices, ...problemOf([...problems]) };
}
const problemOf = (problems: string[]): { problem?: string } =>
  problems.length === 0 ? {} : { problem: problems.join('。') };

const PLAN_STATES: Record<PlanState, string> = {
  waiting: '返事待ち',
  approved: '承認された',
  revised: '直すよう頼まれた',
  superseded: '新しい版に替わった',
};

const MAX_QUOTED = 200;
const quoted = (text: string): string => `「${toLabel(text.replace(/[「」]/g, ''), MAX_QUOTED)}」`;

/** 会話の1項目にある発言。認証情報と、紛らわしい印は除く。 */
export function voicesOf(store: ConversationStore, id: string, item: Item): Voice[] {
  switch (item.kind) {
    case 'user': {
      if (item.delivery === 'lost' || item.delivery === 'queued') return [];
      if (item.isOpening === true) return voice('note', item.text);
      return item.from === undefined ? userVoice(item.text) : voice('peer', item.text);
    }
    case 'text':
      return voice('ai', item.text);
    case 'image':
      return voice('ai', `画像: ${item.path}`);
    case 'letter':
      return voice('letter', item.text, item.at);
    case 'question': {
      const answers = item.questions.flatMap(({ id, text, options }) => {
        const labels = new Set(options.map(({ label }) => label));
        // 質問と選択肢はAIが書いた文。行や括弧で、利用者の別の発言に見せられないようにする
        const chosen = (item.answers?.[id] ?? []).map((each) =>
          labels.has(each) ? quoted(each) : each,
        );
        return chosen.length === 0 ? [] : [`AIの質問${quoted(text)}への答え: ${chosen.join('、')}`];
      });
      return voice('user', answers.join('\n'));
    }
    case 'plan': {
      const { version, title, summary, state, comment = '' } = item;
      const whole = store.readPlan(id, version)?.markdown ?? `${title}\n${summary}`;
      return [
        ...voice('plan', `計画 第${version}版（${PLAN_STATES[state]}）\n${whole}`),
        ...(comment === '' ? [] : voice('user', `計画 第${version}版への返事: ${comment}`)),
      ];
    }
    default:
      return [];
  }
}

async function oldOf(old: OldRecords, link: OldLink, talk: OldTalk): Promise<Generation> {
  const { parent: id, cli, at: to } = link;
  const problems: string[] = [];
  const { words, error } = await talk.of(link);
  if (error !== undefined) problems.push(`発言の一部を読めない（${reasonOf(error)}）`);
  const said = words.flatMap(({ isUser, isAuto, text, at }) => {
    if (!isUser) return voice('ai', text, at);
    return isAuto ? voice('auto', text, at) : userVoice(text, at);
  });
  const notes = await old.notesOf(link).catch((reason: unknown) => {
    problems.push(`申し送りを読めない（${reasonOf(reason)}）`);
    return [];
  });
  const folder = folderIn(notes);
  return {
    id,
    ...(cli === undefined ? {} : { cli }),
    ...(folder === undefined ? {} : { folder }),
    ...(to === undefined ? {} : { to }),
    voices: [...said, ...notes.flatMap((note) => voice('note', note, to))],
    ...problemOf(problems),
  };
}
