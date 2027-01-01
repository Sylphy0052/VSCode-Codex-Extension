/**
 * 議論で開いたタブの見分け。Playwrightは、タブに変わらない番号を付けない。今のタブが閉じられると、
 * 隣のタブへ黙って移る。そこは利用者の私用のタブなので、操作の前ごとに、行き先と、前との違いで確かめる。
 */
import { section } from './browser';
import { CHATGPT } from './request';

export interface Tabs {
  /** 今のタブのURL。読めなければundefined。 */
  current: string | undefined;
  /** ほかのタブのURL。見分けるためだけに使い、AIへは渡さない。 */
  others: readonly string[];
}
/** 議論のタブを最後に見たときの様子。 */
export type Seen = Tabs & { current: string };

const ROW = /^- \d+:( \(current\))? \[(.*)\]\((.*)\)(?: \[crashed\])?$/;
const TALK = /^\/c\/[A-Za-z0-9-]{1,128}$/;
/** 始めの送信の直後は、仮の番号になることがある。 */
const TEMPORARY = /^\/c\/WEB(?::|%3A)[A-Za-z0-9-]{1,128}$/i;

/** `browser_tabs`の返事を読む。 */
export function readTabs(said: string): Tabs {
  const rows = (section(said, 'Result') ?? '').split('\n').flatMap((line) => {
    const row = ROW.exec(line);
    if (row === null) return [];
    const [, mark, title = '', url = ''] = row;
    // 題やURLの中の`](`で、別のURLに見せられる。1つに読めなければ、分からない物にする
    return [{ isCurrent: mark !== undefined, url: `${title}${url}`.includes('](') ? '' : url }];
  });
  return {
    current: rows.find(({ isCurrent }) => isCurrent)?.url,
    others: rows.filter(({ isCurrent }) => !isCurrent).map(({ url }) => url),
  };
}

/** ChatGPTの中の場所。ほかのサイトならundefined。 */
export function placeOf(url: string | undefined): string | undefined {
  if (url === undefined || !URL.canParse(url)) return undefined;
  const { origin, username, password, pathname } = new URL(url);
  return origin === CHATGPT && username === '' && password === '' ? pathname : undefined;
}
export const isTalk = (place: string): boolean => TALK.test(place);

const countOf = (urls: readonly string[], url: string): number =>
  urls.filter((each) => each === url).length;

/**
 * 今のタブが、議論で開いたタブのままか。違うか、言い切れなければfalse。
 * talk: 決まった会話の場所。hasSent: 新しい会話で、もう送る操作をしたか。
 */
export function isSameTab(
  before: Seen,
  now: Tabs,
  { talk, hasSent }: { talk: string | undefined; hasSent: boolean },
): now is Seen {
  const place = placeOf(now.current);
  if (now.current === undefined || place === undefined) return false;
  if (now.current === before.current) {
    // 同じURLのタブが減ったら、閉じられたのが議論のタブで、残ったのが利用者のタブかもしれない
    return countOf(now.others, now.current) >= countOf(before.others, now.current);
  }
  // 前からあったタブへ移ったか、タブが減った間にURLが変わった
  if (before.others.includes(now.current) || now.others.length < before.others.length) return false;
  if (talk !== undefined) return place === talk;
  return place === '/' || (hasSent && (isTalk(place) || TEMPORARY.test(place)));
}
