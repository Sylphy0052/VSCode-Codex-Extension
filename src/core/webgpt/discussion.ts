/** 始まった議論の1件。会話のAIが頼んだ操作を確かめて、議論のタブだけへ渡す。 */
import { text, type Raw } from '../adapters/raw';
import { Refusal } from '../peers/mcp';
import { toLabel } from '../label';
import { toPast, wrapPage } from '../peers/words';
import { problemIn, section, type Browser, type BrowserReply, type BrowserTool } from './browser';
import { CHATGPT, readText, type DiscussionRequest } from './request';
import { isLink, readScreen, type Screen } from './screen';
import { isSameTab, isTalk, placeOf, readTabs, type Seen, type Tabs } from './tabs';

/** 1回に返す、画面の文の長さ。超えた分は、olderで前へたどる。 */
export const MAX_PAGE = 16_000;
export const MAX_WAIT_S = 30;
/**
 * 文字を打てるキーは入れない。入れると、入力の検査と回数を抜けられる。
 * Tabも入れない。焦点を動かして、Enterでリンクを開ける。
 */
export const KEYS = [
  ...['Enter', 'Escape', 'PageUp', 'PageDown'],
  ...['Home', 'End', 'ArrowUp', 'ArrowDown'],
];
export const ACTIONS = ['open', 'read', 'click', 'type', 'press', 'wait', 'end'];

/** 画面を読んだときに付く番号。セレクターは渡せないようにする。 */
const REF = /^(?:f\d+)?e\d+$/;
/** 番号が無くて、入力する前に断られた印。 */
const NO_REF = /^(?:Error: )?Ref \S+ not found in the current page snapshot/;
const NO_TAB = '議論のタブを開いていない。先にopenで開く';
const LOST =
  '議論のタブだと確かめられないので、操作していない。タブが閉じられたか、別のページ（ログインなど）へ移った。' +
  '利用者に確かめ、続けるならopenで開き直す。入力の回数は引き継ぐ';

const NOT_READ =
  'そのrefは、最後に読んだ画面に無い。画面が変わりうる操作をするたびに、readで読み直してから渡す';
const MAX_REASON = 300;

/** 続けられない。理由を伝えて、議論を終える。 */
export class Over extends Refusal {}

/** ブラウザーの返した理由。画面の要素の文が入りうるので、読んだ画面と同じに扱う。 */
export const quoted = (reason: string): string => wrapPage(toLabel(toPast(reason), MAX_REASON));

/** 議論の相手の会話。 */
interface Room {
  /** 会話の場所。新しい会話では、始めの送信の後に決まる。 */
  talk: string | undefined;
  /** 送る物として数えた回数。実際に送った数は、これを超えない。 */
  sends: number;
  /** 数えたが、まだ送っていない文が、入力欄にあるか。 */
  hasDraft: boolean;
  /** 送る操作をしたか。 */
  hasSent: boolean;
  sentAt?: number;
}
type Count = Pick<Room, 'sends' | 'hasDraft' | 'hasSent'>;

export class Discussion {
  private readonly rooms: readonly Room[];
  private room: Room | undefined;
  private tab: Seen | undefined;
  /** 最後に読んだ画面の全文。変わりうる操作の後は捨てる。 */
  private screen: Screen | undefined;
  private signal: AbortSignal = new AbortController().signal;
  /** 確かめてから操作するまでの間に、別の操作を割り込ませない。 */
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly browser: Browser,
    private readonly request: DiscussionRequest,
  ) {
    const talks = request.urls.map((url) => placeOf(url));
    this.rooms = (talks.length === 0 ? [undefined] : talks).map((talk) => ({
      ...{ talk, sends: 0, hasDraft: false, hasSent: false },
    }));
  }

  run(args: Raw, signal: AbortSignal): Promise<string> {
    const running = this.last.then(() => {
      this.signal = signal;
      this.checkGoing();
      return this.act(args);
    });
    this.last = running.catch(() => undefined);
    return running;
  }

  private checkGoing(): void {
    if (this.signal.aborted) throw new Refusal('中断されたので、操作していない');
  }

  private act(args: Raw): Promise<string> {
    switch (args['action']) {
      case 'open':
        return this.open(args['url']);
      case 'read':
        return this.read(args['older'] ?? 0);
      case 'click':
        return this.click(text(args['ref']));
      case 'type':
        return this.type(text(args['ref']), args['text'], args['submit'] === true);
      case 'press':
        return this.press(text(args['key']));
      case 'wait':
        return this.wait(args['seconds'] ?? MAX_WAIT_S);
      default:
        throw new Refusal(`actionは、${ACTIONS.join('、')}のどれかを渡す`);
    }
  }

  private async open(url: unknown): Promise<string> {
    const room = this.find(url);
    const target = urlOf(room);
    const isOwn = (await this.look()) !== undefined;
    this.checkGoing();
    this.tab = undefined;
    this.screen = undefined;
    // 別のページへ移ると、送っていない文は残らないことがある
    for (const each of this.rooms) each.hasDraft = false;
    // 議論のタブがあればそこで開き、無ければ新しく開く。利用者のタブでは開かない
    if (isOwn) await this.ask('browser_navigate', { url: target });
    else await this.ask('browser_tabs', { action: 'new', url: target });
    const now = await this.tabs();
    const { current } = now;
    if (current === undefined || placeOf(current) !== placeOf(target)) {
      throw new Refusal(
        `${target} を開いたが、別のページへ移った。ログインか本人確認が要るか、会話が無い。利用者に、開いたタブを見てもらう`,
      );
    }
    this.room = room;
    this.tab = { ...now, current };
    return `開いた: ${target}。readで画面を読み、ログインしているか、下書きや作成中の回答が無いかを確かめる。${this.left(room)}`;
  }
  private find(url: unknown): Room {
    const [first, ...rest] = this.rooms;
    const place = placeOf(text(url));
    const room =
      url === undefined && rest.length === 0
        ? first
        : this.rooms.find((each) => placeOf(urlOf(each)) === place);
    if (room !== undefined) return room;
    throw new Refusal(`開けるのは、この議論の会話だけ: ${this.rooms.map(urlOf).join('、')}`);
  }

  private async read(older: unknown): Promise<string> {
    if (typeof older !== 'number' || !Number.isInteger(older) || older < 0) {
      throw new Refusal('olderは、0以上の整数で渡す');
    }
    const room = await this.own();
    const said = await this.ask('browser_snapshot', {});
    // 読む間に移ったページの文は渡さない
    const url = /^- Page URL: (.*)$/m.exec(section(said, 'Page') ?? '')?.[1];
    if (url === undefined || url !== this.tab?.current) {
      throw new Refusal('読む間に画面が移ったので、渡さない。もう一度readを呼ぶ');
    }
    const yaml = /^```yaml\n([\s\S]*?)\n?```(?:\n|$)/.exec(section(said, 'Snapshot') ?? '')?.[1];
    if (yaml === undefined) throw new Refusal('画面を読めなかった。少し待って、もう一度readを呼ぶ');
    this.screen = readScreen(yaml);
    if (this.screen === undefined) {
      throw new Refusal(
        '画面の形を読めず、利用者の履歴を省けないので、渡さない。もう一度readを呼ぶ',
      );
    }
    // 切る前の全文で、認証情報を伏せ、紛らわしい印を崩す
    const pages = split(toPast(this.screen.shown));
    const page = pages.at(-1 - older);
    if (page === undefined) throw new Refusal(`olderは、${pages.length - 1}までの整数で渡す`);
    const side = this.screen.hidden === '' ? '' : 'サイドバーは省いた。';
    const where = `画面: ${url}。${side}文を${pages.length}つに分けた${pages.length - older}つ目（最後が画面の下端）。`;
    return `${where}${this.left(room)}\n\n${wrapPage(page)}`;
  }

  private async click(ref: string): Promise<string> {
    const screen = this.screenOf(ref);
    if (isLink(screen.all, ref)) {
      throw new Refusal(
        'そのrefはリンクなので、押さない。別のページや、利用者の過去の会話へ移ることがある。議論の別の会話へは、openで移る',
      );
    }
    const room = await this.own();
    const before = this.tab?.others.length ?? 0;
    const undo = this.spend(room, true);
    this.screen = undefined;
    const reply = await this.call('browser_click', { target: ref });
    // 押した結果が失敗でも、タブは開いていることがある。先に見る
    const now = await this.tabs();
    if (now.others.length > before) {
      this.tab = undefined;
      throw new Over(
        '押した後に新しいタブが開いたので、議論を終えた。開いたタブは残してあり、中は読んでいない。利用者にそう伝え、ここまでの分でまとめる',
      );
    }
    this.checkDone(reply, undo);
    this.follow(now);
    return `${ref}を押した。結果はreadで確かめる。${this.left(room)}`;
  }

  private async type(ref: string, value: unknown, submit: boolean): Promise<string> {
    const words = readText(value, 'text');
    this.screenOf(ref);
    const room = await this.own();
    const undo = this.spend(room, submit);
    this.screen = undefined;
    const sentAt = Date.now();
    const reply = await this.call('browser_type', { target: ref, text: words, submit });
    this.checkDone(reply, undo);
    room.sentAt = sentAt;
    await this.look();
    const how = submit ? '入力して、Enterで送った' : '入力した。まだ送っていない';
    return `${how}。結果はreadで確かめる。${this.left(room)}`;
  }

  private async press(key: string): Promise<string> {
    if (!KEYS.includes(key)) {
      throw new Refusal(`keyは、${KEYS.join('、')}のどれかを渡す。文はtypeで入力する`);
    }
    const room = await this.own();
    if (key === 'Enter') {
      if (!room.hasDraft) {
        throw new Refusal('Enterは、typeで入力して、まだ送っていない文があるときだけ押せる');
      }
      this.spend(room, true);
    }
    this.screen = undefined;
    await this.ask('browser_press_key', { key });
    await this.look();
    return `${key}を押した。結果はreadで確かめる。`;
  }

  /**
   * 送ることになりうる操作を、先に数える。押すだけで文を送る物（質問の候補や再生成）があり、画面の文からは
   * 見分けられないので、押すのも1回とする。入力して送っていない文は、もう数えてあるので、次の1回を数えない。
   * 入力し直しも、前の文を置き換えるので数えない。返すのは、送らなかったと分かったときに戻す物。
   */
  private spend(room: Room, isSending: boolean): () => void {
    const { sends, hasDraft, hasSent }: Count = room;
    const { maxSends } = this.request;
    if (!hasDraft && sends >= maxSends) {
      throw new Refusal(
        `この会話へ送る回数は、上限の${maxSends}回に達した。入力も、押すこともせず、まとめに入る`,
      );
    }
    Object.assign(room, {
      sends: hasDraft ? sends : sends + 1,
      hasDraft: !isSending,
      hasSent: hasSent || isSending,
    } satisfies Count);
    return () => void Object.assign(room, { sends, hasDraft, hasSent } satisfies Count);
  }

  /** 送れたか分からない失敗は、数えたままにする。 */
  private checkDone({ text: said, isError }: BrowserReply, undo: () => void): void {
    if (!isError) return;
    const reason = problemIn(said);
    if (NO_REF.test(reason)) {
      undo();
      throw new Refusal('そのrefは、今の画面に無いので、何もしていない。readで読み直す');
    }
    throw new Refusal(
      `できたか分からない。readで確かめるまで、同じ操作をしない: ${quoted(reason)}`,
    );
  }

  /** refを読んだ画面。画面に無い番号と、省いた物の番号は断る。 */
  private screenOf(ref: string): Screen {
    if (!REF.test(ref)) throw new Refusal('refに、readで読んだ画面の番号（例: e12）を渡す');
    const mark = `[ref=${ref}]`;
    // 画面の文に番号を書いても、省いた物は指せないようにする
    if (this.screen?.all.includes(mark) !== true || this.screen.hidden.includes(mark)) {
      throw new Refusal(NOT_READ);
    }
    return this.screen;
  }

  private async wait(seconds: unknown): Promise<string> {
    if (typeof seconds !== 'number' || !(seconds >= 1 && seconds <= MAX_WAIT_S)) {
      throw new Refusal(`secondsは、1から${MAX_WAIT_S}までの数で渡す`);
    }
    const { sentAt } = await this.own();
    this.screen = undefined;
    await this.ask('browser_wait_for', { time: seconds });
    await this.look();
    const passed = sentAt === undefined ? undefined : Math.round((Date.now() - sentAt) / 1_000);
    return `${seconds}秒待った。${passed === undefined ? '' : `最後の入力から${passed}秒たった。`}`;
  }

  private left({ sends }: Room): string {
    return `この会話への入力: ${this.request.maxSends}回のうち${sends}回。`;
  }

  /** 議論のタブが今のタブだと確かめ、その会話を返す。 */
  private async own(): Promise<Room> {
    if (this.room === undefined) throw new Refusal(NO_TAB);
    const room = await this.look();
    if (room === undefined) throw new Refusal(LOST);
    // 確かめる間に中断されたら、送らない
    this.checkGoing();
    return room;
  }
  /** 今の様子を見て、覚え直す。議論のタブだと言えなければ忘れる。 */
  private async look(): Promise<Room | undefined> {
    return this.tab === undefined ? undefined : this.follow(await this.tabs());
  }
  private follow(now: Tabs): Room | undefined {
    const { tab, room } = this;
    if (tab === undefined || room === undefined) return undefined;
    if (!isSameTab(tab, now, { talk: room.talk, hasSent: room.hasSent })) {
      this.tab = undefined;
      this.screen = undefined;
      return undefined;
    }
    this.tab = now;
    const place = placeOf(now.current);
    if (place !== undefined && isTalk(place)) room.talk = place;
    return room;
  }
  private async tabs(): Promise<Tabs> {
    return readTabs(await this.ask('browser_tabs', { action: 'list' }));
  }

  private async ask(tool: BrowserTool, args: Raw): Promise<string> {
    const { text: said, isError } = await this.call(tool, args);
    if (isError) throw new Refusal(`ブラウザーの操作に失敗した: ${quoted(problemIn(said))}`);
    return said;
  }
  private async call(tool: BrowserTool, args: Raw): Promise<BrowserReply> {
    try {
      return await this.browser.call(tool, args);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Refusal(`ブラウザーの操作の結果が分からない: ${quoted(reason)}`);
    }
  }
}

const urlOf = ({ talk }: Room): string => `${CHATGPT}${talk ?? '/'}`;

/** 後ろから、行の境で分ける。番号の途中で切れると、別の物を指す。 */
function split(all: string): string[] {
  const pages: string[] = [];
  let end = all.length;
  while (end > MAX_PAGE) {
    const from = end - MAX_PAGE;
    const line = all.indexOf('\n', from) + 1;
    const start = line > from && line < end ? line : from;
    pages.unshift(all.slice(start, end));
    end = start;
  }
  return [all.slice(0, end), ...pages];
}
