/** 会話の項目。CLIから届いた文と道具を、認証情報を伏せてから画面の項目に変え、記録に残す。 */
import { randomUUID } from 'node:crypto';
import type { Item } from '../shared/model';
import type { AgentEvent } from './agent';
import { toLabel } from './label';
import { redact, redactAndCut } from './redact';

const MAX_OUTPUT = 20_000;
/** 画像に付ける文の長さ。 */
const MAX_NAME = 200;

export interface TalkHost {
  /** 記録に残す。 */
  append(item: Item): void;
  onChange(changed: Item[]): void;
}

export class Talk {
  private readonly items = new Map<string, Item>();
  /** 届いている途中の本文。伏せる前の全文を持たないと、分かれて届いた認証情報を見落とす。 */
  private readonly partial = new Map<string, string>();
  private run = '';
  private turn = 0;
  /** 今の応答が始まる前からあった項目の数。 */
  private before = 0;
  /** 下位のエージェントの番号と、その項目。次の応答に入ってから状態が変わることがある。 */
  private readonly agents = new Map<string, string>();

  constructor(private readonly host: TalkHost) {}

  get all(): Item[] {
    return [...this.items.values()];
  }
  get(id: string): Item | undefined {
    return this.items.get(id);
  }
  /** 今の応答で、AIが最後に書いた文。書いていなければ空。 */
  get lastText(): string {
    const last = this.all.slice(this.before).findLast((item) => item.kind === 'text');
    return last?.text ?? '';
  }
  /** 今の応答で、終わった道具が変えたファイル。 */
  get changedPaths(): string[] {
    return this.all
      .slice(this.before)
      .flatMap((item) =>
        item.kind === 'tool' && item.status === 'done' ? (item.paths ?? []) : [],
      );
  }
  /** 今の応答の番号。この応答で出た項目の番号は、これで始まる。 */
  get turnId(): string {
    return `${this.run}:${this.turn}`;
  }
  /** 返事を待っている要求があるか。 */
  get isWaiting(): boolean {
    return this.all.some((item) => 'state' in item && item.state === 'waiting');
  }
  /** 前の会話から引き継いだ始めの文が、CLIに届いたか。 */
  get isOpened(): boolean {
    const opening = this.all.findLast((item) => item.kind === 'user' && item.isOpening === true);
    return opening?.kind === 'user' && opening.delivery === 'sent';
  }

  /** 記録から読んだ物を映す。 */
  load(items: Item[]): void {
    for (const item of items) this.items.set(item.id, item);
  }

  /** CLIを起動し直した。同じ番号が使い回されても、前の物とは別の項目にする。 */
  startRun(run: string): void {
    this.run = run;
    this.agents.clear();
  }
  /** 次の応答が始まる。CLIは、次の発言で同じ番号を使い回すことがある。 */
  startTurn(): void {
    this.turn += 1;
    this.before = this.items.size;
  }

  put(item: Item): void {
    this.items.set(item.id, item);
    // 書きかけの本文は、終わったときに1回だけ残す
    if (item.kind !== 'text' || item.done) this.host.append(item);
    this.host.onChange([item]);
  }
  /** 記録は動かしているウィンドウの物なので、この画面にだけ出す。 */
  showOnly(item: Item): void {
    this.items.set(item.id, item);
    this.host.onChange([item]);
  }
  notice(level: 'info' | 'error', text: string): void {
    this.put({ id: randomUUID(), kind: 'notice', level, text });
  }

  addText(event: Extract<AgentEvent, { type: 'text' }>): void {
    const id = this.itemId(event.id);
    const before = this.items.get(id);
    const text = event.part === 'full' ? event.text : (this.partial.get(id) ?? '') + event.text;
    if (event.part === 'full') this.partial.delete(id);
    else this.partial.set(id, text);
    if (text === '' && before === undefined) return;
    this.put({ id, kind: 'text', text: redact(text), done: event.part === 'full' });
  }

  addTool(event: Extract<AgentEvent, { type: 'tool' }>): void {
    const id = this.itemId(event.id);
    const before = this.items.get(id);
    const old = before?.kind === 'tool' ? before : undefined;
    const detail =
      event.detail === undefined ? old?.detail : redactAndCut(event.detail, MAX_OUTPUT);
    const output =
      event.output === undefined ? old?.output : redactAndCut(event.output, MAX_OUTPUT);
    const paths = event.paths?.map(redact) ?? old?.paths;
    this.put({
      id,
      kind: 'tool',
      title: redact(event.title),
      status: event.status,
      ...(paths === undefined ? {} : { paths }),
      ...(detail === undefined ? {} : { detail }),
      ...(output === undefined ? {} : { output }),
    });
  }

  /** 保存領域へ写した画像。同じ画像は2回出さない。 */
  addPicture(id: string, path: string, title = ''): void {
    if (this.all.some((item) => item.kind === 'image' && item.path === path)) return;
    const name = toLabel(title, MAX_NAME);
    this.put({ id, kind: 'image', path, ...(name === '' ? {} : { title: name }) });
  }
  addImage({ id, title }: Extract<AgentEvent, { type: 'image' }>, path: string): void {
    this.addPicture(this.itemId(id), path, title);
  }

  addAgent(event: Extract<AgentEvent, { type: 'agent' }>): void {
    const id = this.agents.get(event.id) ?? this.itemId(event.id);
    this.agents.set(event.id, id);
    const before = this.items.get(id);
    const old = before?.kind === 'agent' ? before : undefined;
    const task = event.task === undefined ? old?.task : redactAndCut(event.task, MAX_OUTPUT);
    const result =
      event.result === undefined ? old?.result : redactAndCut(event.result, MAX_OUTPUT);
    this.put({
      id,
      kind: 'agent',
      name: redact(event.name),
      status: event.status,
      ...(task === undefined ? {} : { task }),
      ...(result === undefined ? {} : { result }),
    });
  }
  /** CLIごと止まった。下位のエージェントも、もう動いていない。 */
  stopAgents(): void {
    for (const item of this.items.values()) {
      if (item.kind === 'agent' && item.status === 'running') {
        this.put({ ...item, status: 'stopped' });
      }
    }
  }

  /** CLIが止まった。書きかけの本文の続きは、もう届かない。 */
  dropPartial(): void {
    this.partial.clear();
  }

  /** 途中の文と道具を閉じる。 */
  finish(status: 'done' | 'failed'): void {
    for (const item of this.items.values()) {
      if (item.kind === 'text' && !item.done) this.put({ ...item, done: true });
      if (item.kind === 'tool' && item.status === 'running') this.put({ ...item, status });
    }
  }

  private itemId(id: string): string {
    return `${this.turnId}:${id}`;
  }
}
