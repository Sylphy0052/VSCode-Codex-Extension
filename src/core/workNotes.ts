/**
 * 1つの会話から、日報の記録に書く物を選ぶ。利用者の発言と、応答の終わりだけを書く。
 * 発言は、どの経路で送っても会話の項目になるので、項目の届き具合の変化を見て、届いたときに1回だけ書く。
 *
 * 渡した時刻と、番号を待つ物は、メモリーにだけ持つ。開き直した後に届いたと確かめた発言は、確かめた時刻で書く。
 * CLIが反応する前か、会話の番号が決まる前にウィンドウを閉じた分は、残らない。
 */
import type { Item, ItemOf } from '../shared/model';
import type { ConversationMeta } from './store';
import type { Talk } from './talk';
import { workLine, type WorkEntry, type WorkLine } from './workLog';

export interface NotesHost {
  readonly talk: Talk;
  info(): Readonly<ConversationMeta>;
  write(line: WorkLine): void;
}
type Note = Pick<WorkEntry, 'at' | 'kind' | 'text' | 'paths'>;

export class WorkNotes {
  /** CLIへ渡し始めた時刻。届いたと分かるまで持つ。 */
  private readonly givenAt = new Map<string, Date>();
  /** 画面から直に送り、CLIの反応をまだ見ていない発言。 */
  private direct: { id: string; text: string } | undefined;
  /** CLIが会話の番号を決める前の物。古い順。 */
  private waiting: Note[] = [];

  constructor(private readonly host: NotesHost) {}

  /** 発言を足すか、届き具合を変える。会話の項目を変える前に呼ぶ。 */
  onUser(item: ItemOf<'user'>): void {
    if (item.from !== undefined || item.isOpening === true) return;
    const { id, text, delivery } = item;
    if (delivery === undefined) {
      this.direct = { id, text };
      this.givenAt.set(id, new Date());
    } else this.follow(id, text, delivery);
  }
  /** 計画への返事。利用者が書いた指摘だけを、発言とみなす。会話の項目を変える前に呼ぶ。 */
  onPlan({ id, comment = '', delivery }: ItemOf<'plan'>): void {
    this.follow(id, comment, delivery);
  }

  /** CLIが反応した。直に送った発言は届いている。 */
  onReply(): void {
    const { direct } = this;
    this.direct = undefined;
    if (direct !== undefined) this.arrive(direct.id, direct.text);
  }
  /** 失敗した。反応をまだ見ていない発言は、届いたか分からないので書かない。wasActive: 応答の途中だったか。 */
  onFailure(wasActive: boolean): void {
    if (this.direct !== undefined) this.forget(this.direct.id);
    if (wasActive) this.addResult();
  }
  /** ほかのウィンドウに引き取られた。届いたかは、もうここでは分からない。番号を待つ物は、届いているので残す。 */
  letGo(): void {
    this.direct = undefined;
    this.givenAt.clear();
  }

  /** 応答が終わった。次の応答が始まる前に呼ぶ。hasUnread: 直に送った発言を、CLIがまだ読んでいないか。 */
  onEnd(hasUnread: boolean): void {
    // 反応を見る前に止めても、読まれていれば届いている
    if (!hasUnread) this.onReply();
    this.addResult();
  }
  private addResult(): void {
    const { lastText: text, changedPaths: paths } = this.host.talk;
    this.add({ at: new Date(), kind: 'result', text, paths });
  }

  /** CLIが会話の番号を決めていれば、待たせていた物を書く。見出しが変わるたびに呼ぶ。 */
  flush(): void {
    const { cli, cwd, sessionRef } = this.host.info();
    if (sessionRef === undefined || this.waiting.length === 0) return;
    const notes = this.waiting;
    this.waiting = [];
    for (const note of notes) {
      const line = workLine({ ...note, cli, cwd, sessionRef });
      if (line !== undefined) this.host.write(line);
    }
  }

  private follow(id: string, text: string, delivery: Told): void {
    if (delivery === 'sending') {
      // 送り直しても、初めに渡した時刻のままにする
      if (!this.givenAt.has(id)) this.givenAt.set(id, new Date());
    } else if (delivery === 'sent') {
      if (!isSent(this.host.talk.get(id))) this.arrive(id, text);
    } else if (delivery !== 'unknown') this.forget(id);
  }
  private arrive(id: string, text: string): void {
    const at = this.givenAt.get(id) ?? new Date();
    this.forget(id);
    this.add({ at, kind: 'prompt', text });
  }
  private forget(id: string): void {
    this.givenAt.delete(id);
    if (this.direct?.id === id) this.direct = undefined;
  }
  private add(note: Note): void {
    this.waiting.push(note);
    this.flush();
  }
}

type Told = NonNullable<ItemOf<'user'>['delivery']> | ItemOf<'plan'>['delivery'];

const isSent = (item: Item | undefined): boolean =>
  (item?.kind === 'user' || item?.kind === 'plan') && item.delivery === 'sent';
