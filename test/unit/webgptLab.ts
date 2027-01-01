import type {
  Browser,
  BrowserReply,
  BrowserTool,
  OpenBrowser,
} from '../../src/core/webgpt/browser';
import type { Proposal, WebGptHost } from '../../src/core/webgpt/desk';

interface Tab {
  title: string;
  url: string;
}
export const HOME = 'https://chatgpt.com/';
export const TALK = 'https://chatgpt.com/c/abc-123';
/** 利用者が前からしている会話。履歴のリンクの先でもある。 */
export const OTHER = 'https://chatgpt.com/c/def-456';
const OUTSIDE = 'https://evil.example/';
/**
 * ChatGPTの画面の要る所だけ。役割と、`/url: /c/<番号>`の形は、実物で見た物に合わせる。
 * e10・e11・e20・e21は履歴、e12とe13は回答の中のリンク、e14はそれを含む段落。
 */
const SCREEN = `- generic [active] [ref=e1]:
  - navigation [ref=e2]:
    - link "前の会話" [ref=e10] [cursor=pointer]:
      - /url: /c/def-456
      - generic [ref=e11]: 前の会話
    - button "前の会話の操作" [ref=e21]
  - complementary [ref=e22]:
    - 'link "別の相談: 家計" [ref=e20]':
      - /url: https://chatgpt.com/c/xyz-789
  - main [ref=e3]:
    - paragraph [ref=e14]:
      - text: 出典は
      - link "資料" [ref=e12] [cursor=pointer]:
        - /url: ${OUTSIDE}
    - 'link "資料: 続き" [ref=e13]'
    - paragraph [ref=e5]: "番号は [ref=e12] と書く"
    - textbox "質問" [ref=e4]
    - button "送信" [ref=e6]
    - button "候補の質問" [ref=e7]
    - button "外を開く" [ref=e8]
    - button "過去の会話を開く" [ref=e9]
    - paragraph [ref=e16]: 候補は三つある
  - dialog "利用の上限に達しました" [ref=e17]`;
export const PRIVATE: Tab = { title: '私用の題', url: 'https://private.example/mail' };

/**
 * PlaywrightのMCPと、その先のChromeの代わり。返事の形と、タブを閉じたときに今のタブが隣へ移る動きは、
 * 0.0.81を隔離したChromiumにつないで確かめた物に合わせる。
 */
export class FakeChrome implements Browser {
  tabs: Tab[] = [PRIVATE];
  current = 0;
  page = SCREEN;
  /** 入力欄の中身。 */
  box = '';
  /** ChatGPTへ送られた文。 */
  readonly sent: string[] = [];
  /** 開くと、別の所へ移されるとき（ログインなど）の行き先。 */
  redirect: string | undefined;
  /** その操作の間に起きること。 */
  during: Partial<Record<BrowserTool, () => BrowserReply | undefined>> = {};
  readonly calls: { tool: BrowserTool; args: Record<string, unknown> }[] = [];
  isStopped = false;

  constructor(
    readonly endpoint: string,
    readonly onExit: (reason: string) => void,
  ) {}

  /** 一覧を見ただけの物を除いた操作。 */
  get acts(): string[] {
    return this.calls.flatMap(({ tool, args }) =>
      tool === 'browser_tabs' && args['action'] === 'list' ? [] : [tool],
    );
  }
  count(tool: BrowserTool): number {
    return this.acts.filter((each) => each === tool).length;
  }
  /** 今のタブで、別のページへ移る。 */
  go(url: string): void {
    this.tabs = this.tabs.map((tab, at) => (at === this.current ? { ...tab, url } : tab));
  }
  closeTab(at: number): void {
    this.tabs = this.tabs.filter((_, index) => index !== at);
    if (at < this.current) this.current -= 1;
    this.current = Math.min(this.current, this.tabs.length - 1);
  }

  /** 入力欄の中身を送る。新しい会話なら、会話の場所が決まる。 */
  private post(words: string): void {
    if (words === '') return;
    this.sent.push(words);
    this.box = '';
    if (this.tabs[this.current]?.url === HOME) this.go(TALK);
  }
  private click(ref: unknown): void {
    if (ref === 'e10' || ref === 'e11' || ref === 'e9') this.go(OTHER);
    if (['e8', 'e12', 'e13', 'e14'].includes(String(ref))) {
      // 新しいタブが開いても、Playwrightの今のタブは変わらない
      this.tabs = [...this.tabs, { title: '外の題', url: OUTSIDE }];
    }
    if (ref === 'e6') this.post(this.box);
    if (ref === 'e7') this.post('候補の質問');
  }

  call(tool: BrowserTool, args: Record<string, unknown>): Promise<BrowserReply> {
    this.calls.push({ tool, args });
    // 返事を決めた物は、画面では何も起きなかったとする
    const done = this.during[tool]?.();
    if (done !== undefined) return Promise.resolve(done);
    const url = this.redirect ?? String(args['url']);
    if (tool === 'browser_navigate') this.go(url);
    if (tool === 'browser_tabs' && args['action'] === 'new') {
      this.tabs = [...this.tabs, { title: 'ChatGPT', url }];
      this.current = this.tabs.length - 1;
    }
    if (tool === 'browser_click') this.click(args['target']);
    if (tool === 'browser_type') {
      this.box = String(args['text']);
      if (args['submit'] === true) this.post(this.box);
    }
    if (tool === 'browser_press_key' && args['key'] === 'Enter') this.post(this.box);
    const list = this.tabs.map(
      (tab, at) => `- ${at}:${at === this.current ? ' (current)' : ''} [${tab.title}](${tab.url})`,
    );
    const seen = this.tabs[this.current];
    const text = [
      ...(tool === 'browser_tabs' ? ['### Result', ...list] : []),
      ...['### Open tabs', ...list, '### Page', `- Page URL: ${seen?.url}`],
      ...(tool === 'browser_snapshot' ? ['### Snapshot', '```yaml', this.page, '```'] : []),
    ].join('\n');
    return Promise.resolve({ text, isError: false });
  }
  stop(): void {
    this.isStopped = true;
  }
}

/** 利用者と設定の代わり。 */
export class FakeHost implements WebGptHost {
  address = 'http://127.0.0.1:9222';
  isStrict = false;
  /** 通知への利用者の動き。 */
  notice: (signal: AbortSignal) => Promise<boolean> = () => Promise.resolve(true);
  isConfirmed = true;
  readonly shown: { how: 'notice' | 'modal'; proposal: Proposal }[] = [];
  readonly chromes: FakeChrome[] = [];
  /** Chromeにつながらない理由。 */
  unreachable: string | undefined;

  endpoint = (): string => this.address;
  mustConfirm = (): boolean => this.isStrict;
  announce = (proposal: Proposal, signal: AbortSignal): Promise<boolean> => {
    this.shown.push({ how: 'notice', proposal });
    return this.notice(signal);
  };
  confirm = (proposal: Proposal): Promise<boolean> => {
    this.shown.push({ how: 'modal', proposal });
    return Promise.resolve(this.isConfirmed);
  };
  open: OpenBrowser = (endpoint, _signal, onExit) => {
    if (this.unreachable !== undefined) return Promise.reject(new Error(this.unreachable));
    const chrome = new FakeChrome(endpoint, onExit);
    this.chromes.push(chrome);
    return Promise.resolve(chrome);
  };
}
