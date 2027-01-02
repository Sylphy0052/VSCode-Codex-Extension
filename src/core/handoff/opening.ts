/** 引き継ぎ先へ渡す始めの文。前の会話の記録だけから組み立て、AIには書かせない。 */
import type { PlanState } from '../../shared/model';
import type { FinishedTask } from '../agent';
import type { Voice } from '../lineage/chain';
import { toLabel, toLine } from '../label';
import { toPast, wrapHandoff } from '../peers/words';
import type { MadePicture } from './box';
import type { Judged } from './judge';
import { endsWithHandoff, isAsking } from './signs';
import { describeWatch, type Watch } from './watch';

const MAX_PURPOSE = 1_000;
/** 利用者の発言の、1件と合計の長さ。 */
const MAX_SAID = 1_500;
const MAX_ALL_SAID = 4_000;
const MAX_ANSWER = 4_000;
/** 引き継ぎ文のある応答の長さ。始めの見出しと前提を切らないよう、ふつうの応答より長く残す。 */
const MAX_HANDOFF = 12_000;
/** 利用者の発言の前に、AIが尋ねた文の、合計の長さ。 */
const MAX_ALL_ASKED = 12_000;
const MAX_PLAN = 6_000;
const MAX_FILES = 20;
const MAX_PICTURES = 20;
const MAX_PICTURE_TITLE = 100;
/** 後から終わった作業の、渡す数と、1件のコマンドと出力の長さ。 */
const MAX_FINISHED = 5;
const MAX_COMMAND = 300;
const MAX_OUTPUT = 1_500;

/** 前の会話から渡す物。発言は、認証情報と紛らわしい印を除いてある。題・計画・ファイル名は、まだ除いていない。 */
export interface Inheritance {
  title: string;
  /** 前の会話が、その前から受け取った物。 */
  before?:
    | {
        purpose: string;
        said: string[];
        asked?: (string | null)[];
        pictures?: readonly MadePicture[];
      }
    | undefined;
  /** 前の会話の発言。古い順。 */
  voices: readonly Voice[];
  /** 最後に届いた計画。 */
  plan?: { version: number; title: string; state: PlanState; markdown: string } | undefined;
  /** 道具で変えたファイル。古い順。 */
  files: readonly string[];
  /** 前の会話のAIが作った画像。古い順。 */
  pictures?: readonly MadePicture[];
  /** 最後の作業が、途中で止まったか。 */
  isCut: boolean;
  /** 自動で引き継いだなら、続きがあると答えたAIの判断。 */
  judged?: Judged | undefined;
  /** 終わったことが、前の会話のAIへ届いていない作業。古い順。出力の認証情報は除いてある。 */
  finished?: readonly FinishedTask[];
  /** 前の会話と一緒に見張りを止めた、外のジョブ。 */
  watches?: readonly Watch[];
  /** 応答の外で見張りが終わっても、引き継ぎ先のAIは気付かないか。 */
  canMissFinish?: boolean;
  /** 始めの文に続けて、送信待ちだった指示が届くか。 */
  hasNext?: boolean;
}
/** 利用者の発言と、その前にAIが尋ねた文。「2で」だけを渡しても、何の2かが分からない。 */
interface Said {
  text: string;
  asked?: string | undefined;
}

/** 1行の文にする。題とファイル名で、囲いや見出しを偽れないようにする。 */
const line = (text: string): string => toPast(toLine(text));
/** 頭を残して切る。 */
const head = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max)}\n…（残り${text.length - max}文字を省いた）`;
/** 終わりを残して切る。結論と利用者への質問は、応答の終わりにある。 */
const tail = (text: string, max: number): string =>
  text.length <= max ? text : `（前の${text.length - max}文字を省いた）…\n${text.slice(-max)}`;

/** 新しい物から、合計の長さに収まるだけ残す。最後の1件と、その前に尋ねた文は必ず残す。 */
function newest(said: readonly Said[]): Said[] {
  const kept: Said[] = [];
  let [length, askedLength] = [0, 0];
  for (const { text, asked } of [...said].reverse()) {
    length += text.length;
    if (kept.length > 0 && length > MAX_ALL_SAID) break;
    askedLength += asked?.length ?? 0;
    const isKept = kept.length === 0 || askedLength <= MAX_ALL_ASKED;
    kept.unshift(isKept ? { text, asked } : { text });
  }
  return kept;
}

/** 利用者の発言と、前の発言との間でAIが最後に尋ねた文。長さは切っていない。 */
function saidIn(voices: readonly Voice[]): Said[] {
  const said: Said[] = [];
  let asked: string | undefined;
  for (const { who, text } of voices) {
    if (who === 'ai' && isAsking(text)) asked = text;
    if (who !== 'user') continue;
    said.push({ text, asked });
    asked = undefined;
  }
  return said;
}
/**
 * 利用者の最後の発言の前にAIが尋ねた文が長く、切らないと渡せないか。切ると、答えの意味が変わりうる。
 * この会話に発言が無ければ、前の会話から受け取った物を見る。切って受け取った文は、印の分だけ上限より長い。
 */
export function isAskedTooLong({
  voices,
  before,
}: Pick<Inheritance, 'voices' | 'before'>): boolean {
  const last = saidIn(voices).at(-1);
  const asked = last === undefined ? before?.asked?.at(-1) : last.asked;
  return (asked?.length ?? 0) > MAX_ANSWER;
}

/** 利用者の最後の発言より後の、AIの文。 */
function lastAnswers(voices: readonly Voice[]): string[] {
  const from = voices.findLastIndex(({ who }) => who === 'user') + 1;
  return voices.slice(from).flatMap(({ who, text }) => (who === 'ai' ? [text] : []));
}

const describePicture = ({ path, title = '' }: MadePicture): string =>
  `- ${line(path)}${title === '' ? '' : `: ${toPast(toLabel(title, MAX_PICTURE_TITLE))}`}`;

const UNREAD = '後から終わった裏の作業';
/** 裏で終わった作業の、結果と出力の終わり。無ければ空。 */
function unreadOf(finished: readonly FinishedTask[]): string {
  if (finished.length === 0) return '';
  const skipped = Math.max(finished.length - MAX_FINISHED, 0);
  return [
    ...(skipped === 0 ? [] : [`古い${skipped}件は省いた。`]),
    ...finished.slice(-MAX_FINISHED).map(({ name, isFailed, output }) => {
      const found = output.trim();
      const shown = found === '' ? '出力は無い' : toPast(tail(found, MAX_OUTPUT));
      return `- ${head(line(name), MAX_COMMAND)}: ${isFailed ? '失敗した' : '終わった'}\n${shown}`;
    }),
  ].join('\n');
}

const PLAN_NAMES: Record<PlanState, string> = {
  waiting: '返事待ち',
  approved: '利用者が承認した',
  revised: '利用者が直すよう頼んだ',
  superseded: '新しい版に替わった',
};

/** 始めの文と、その次の引き継ぎにも渡す物。askedは、saidと同じ並びの、その発言の前にAIが尋ねた文。 */
export interface Opening {
  text: string;
  purpose: string;
  said: string[];
  asked: (string | null)[];
  pictures?: MadePicture[];
}
export function makeOpening(from: Inheritance): Opening {
  const own = saidIn(from.voices);
  const { said: carried = [], asked: carriedAsked = [] } = from.before ?? {};
  const all: Said[] = [
    ...carried.map((text, index) => ({ text, asked: carriedAsked[index] ?? undefined })),
    ...own.map(({ text, asked }) => ({
      text: head(text, MAX_SAID),
      asked: asked === undefined ? undefined : tail(asked, MAX_ANSWER),
    })),
  ];
  const said = newest(all);
  const purpose = from.before?.purpose ?? head(own[0]?.text ?? '', MAX_PURPOSE);
  const skipped = all.length - said.length;
  const answers = lastAnswers(from.voices);
  const files = from.files.slice(-MAX_FILES);
  const made = [...(from.before?.pictures ?? []), ...(from.pictures ?? [])];
  const pictures = made.slice(-MAX_PICTURES);
  const part = (name: string, text: string): string[] =>
    text === '' ? [] : [`## ${name}\n${text}`];
  const { plan } = from;
  const planned =
    plan === undefined
      ? []
      : part(
          `計画 第${plan.version}版（${PLAN_NAMES[plan.state]}）`,
          `${line(plan.title)}\n\n${head(toPast(plan.markdown), MAX_PLAN)}`,
        );
  const isApproved = plan?.state === 'approved';
  const theirs = [
    ...part('いちばん始めの頼み', purpose),
    ...part(
      `利用者の発言（古い順${skipped === 0 ? '' : `。古い${skipped}件は省いた`}）`,
      said.map(({ text }, index) => `${index + 1}. ${text}`).join('\n'),
    ),
  ];
  const { judged } = from;
  // 引き継ぎ文の後に、裏の作業の結果を読んだ応答が続くことがある
  const maxAnswer = answers.some(endsWithHandoff) ? MAX_HANDOFF : MAX_ANSWER;
  const rest = [
    ...part('前の会話の題', line(from.title)),
    ...(judged === undefined
      ? []
      : part(
          '次の作業（引き継ぐ前に、前の会話のAIが答えた判断）',
          `- 次の作業: ${judged.next}\n- 根拠にしたという利用者の言葉: ${judged.request}`,
        )),
    ...said.flatMap(({ asked = '' }, index) =>
      part(`利用者の発言${index + 1}の直前に、AIが尋ねた文`, toPast(asked)),
    ),
    ...part('AIの最後の応答', toPast(tail(answers.join('\n\n'), maxAnswer))),
    ...part(UNREAD, unreadOf(from.finished ?? [])),
    ...part('最後の作業の終わり方', from.isCut ? '途中で止まった。どこまで済んだかを確かめる' : ''),
    ...(isApproved ? [] : planned),
    ...part(
      `道具で変えたファイル${files.length < from.files.length ? `（新しい${files.length}件）` : ''}`,
      files.map((path) => `- ${line(path)}`).join('\n'),
    ),
    ...part(
      `AIが作った画像（古い順${pictures.length < made.length ? `。新しい${pictures.length}枚` : ''}）`,
      pictures.map(describePicture).join('\n'),
    ),
  ];
  const text = wrapHandoff({
    said: theirs.join('\n\n'),
    approved: isApproved ? planned.join('\n\n') : undefined,
    rest: rest.join('\n\n'),
    watches: from.watches?.map(describeWatch) ?? [],
    hasNext: from.hasNext === true,
    shouldWatchInTurn: from.canMissFinish === true,
    unread: from.finished === undefined || from.finished.length === 0 ? undefined : UNREAD,
  });
  return {
    ...{ text, purpose },
    said: said.map((each) => each.text),
    asked: said.map(({ asked }) => asked ?? null),
    ...(pictures.length === 0 ? {} : { pictures }),
  };
}
