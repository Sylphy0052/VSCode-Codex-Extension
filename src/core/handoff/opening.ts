/** 引き継ぎ先へ渡す始めの文。前の会話の記録だけから組み立て、AIには書かせない。 */
import type { PlanState } from '../../shared/model';
import type { Voice } from '../lineage/chain';
import { toLine } from '../label';
import { toPast, wrapHandoff } from '../peers/words';

const MAX_PURPOSE = 1_000;
/** 利用者の発言の、1件と合計の長さ。 */
const MAX_SAID = 1_500;
const MAX_ALL_SAID = 4_000;
const MAX_ANSWER = 4_000;
const MAX_PLAN = 6_000;
const MAX_FILES = 20;

/** 前の会話から渡す物。発言は、認証情報と紛らわしい印を除いてある。題・計画・ファイル名は、まだ除いていない。 */
export interface Inheritance {
  title: string;
  /** 前の会話が、その前から受け取った物。 */
  before?: { purpose: string; said: string[] } | undefined;
  /** 前の会話の発言。古い順。 */
  voices: readonly Voice[];
  /** 最後に届いた計画。 */
  plan?: { version: number; title: string; state: PlanState; markdown: string } | undefined;
  /** 道具で変えたファイル。古い順。 */
  files: readonly string[];
  /** 最後の作業が、途中で止まったか。 */
  isCut: boolean;
}

/** 1行の文にする。題とファイル名で、囲いや見出しを偽れないようにする。 */
const line = (text: string): string => toPast(toLine(text));
/** 頭を残して切る。 */
const head = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max)}\n…（残り${text.length - max}文字を省いた）`;
/** 終わりを残して切る。結論と利用者への質問は、応答の終わりにある。 */
const tail = (text: string, max: number): string =>
  text.length <= max ? text : `（前の${text.length - max}文字を省いた）…\n${text.slice(-max)}`;

/** 新しい物から、合計の長さに収まるだけ残す。最後の1件は必ず残す。 */
function newest(said: readonly string[]): string[] {
  const kept: string[] = [];
  let length = 0;
  for (const text of [...said].reverse()) {
    length += text.length;
    if (kept.length > 0 && length > MAX_ALL_SAID) break;
    kept.unshift(text);
  }
  return kept;
}

/** 利用者の最後の発言より後の、AIの文。 */
function lastAnswer(voices: readonly Voice[]): string {
  const from = voices.findLastIndex(({ who }) => who === 'user') + 1;
  return voices
    .slice(from)
    .filter(({ who }) => who === 'ai')
    .map(({ text }) => text)
    .join('\n\n');
}

const PLAN_NAMES: Record<PlanState, string> = {
  waiting: '返事待ち',
  approved: '利用者が承認した',
  revised: '利用者が直すよう頼んだ',
  superseded: '新しい版に替わった',
};

export function makeOpening(from: Inheritance): { text: string; purpose: string; said: string[] } {
  const own = from.voices.filter(({ who }) => who === 'user').map(({ text }) => text);
  const all = [...(from.before?.said ?? []), ...own.map((text) => head(text, MAX_SAID))];
  const said = newest(all);
  const purpose = from.before?.purpose ?? head(own[0] ?? '', MAX_PURPOSE);
  const skipped = all.length - said.length;
  const answer = lastAnswer(from.voices);
  const files = from.files.slice(-MAX_FILES);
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
      said.map((text, index) => `${index + 1}. ${text}`).join('\n'),
    ),
  ];
  const rest = [
    ...part('前の会話の題', line(from.title)),
    ...part('AIの最後の応答', toPast(tail(answer, MAX_ANSWER))),
    ...part('最後の作業の終わり方', from.isCut ? '途中で止まった。どこまで済んだかを確かめる' : ''),
    ...(isApproved ? [] : planned),
    ...part(
      `道具で変えたファイル${files.length < from.files.length ? `（新しい${files.length}件）` : ''}`,
      files.map((path) => `- ${line(path)}`).join('\n'),
    ),
  ];
  const text = wrapHandoff({
    said: theirs.join('\n\n'),
    approved: isApproved ? planned.join('\n\n') : undefined,
    rest: rest.join('\n\n'),
  });
  return { text, purpose, said };
}
