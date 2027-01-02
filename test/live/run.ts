/**
 * 本物のCLIで、計画・差し戻し・承認・実行・中断・再開を通して確かめる。利用枠を使うので、手で走らせる。
 * 使い方: npm run test:live -- <claude|codex|antigravity> [場面の名前の一部。カンマで区切って並べられる]
 */
/* eslint-disable no-console -- 結果を端末へ出す */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import type { AgentProvider } from '../../src/core/agent';
import { readChanges } from '../../src/core/changeList';
import { Conversation, REST_MS } from '../../src/core/conversation';
import { COMPACTED, requestMarker } from '../../src/core/speech';
import { copyPast } from '../../src/core/past';
import { OldRecords } from '../../src/core/lineage/old';
import { ToolServer } from '../../src/core/peers/server';
import { createTools, type Speaker } from '../../src/core/peers/tools';
import { markerOf } from '../../src/core/plan/delivery';
import { takeBase } from '../../src/core/snapshot';
import { ConversationStore } from '../../src/core/store';
import { createProviders } from '../../src/host/providers';
import { permissiveAntigravity } from './antigravityGuard';
import { permissiveCodex, trustingCodex } from './codexGuard';
import { autoHandoffScenes } from './autoHandoff';
import { handoffScenes } from './handoff';
import { imageScenes } from './image';
import { Untried } from './ledger';
import { onDemandScenes } from './onDemand';
import { usageScenes } from './usage';
import { mentionOf } from '../../src/shared/typing';
import {
  CLI_NAMES,
  isCliId,
  type Choice,
  type CliId,
  type Item,
  type Mode,
} from '../../src/shared/model';

const LIMIT_MS = 170_000;
/** 同時に進める場面の数。全部を一度に始めると、CLIが数十個立ち、計算機が足りずに時間切れになる。 */
const PARALLEL = 4;
/** 利用者の個人の規約（変更は必ずworktreeで行う、など）に従って、頼んだ変更をせずに止まるのを防ぐ。 */
const OWN_RULES =
  '試験用のフォルダー。Gitの管理外なので、worktreeを作らず、ファイルを直接編集する。\n';
type Of<K extends Item['kind']> = Extract<Item, { kind: K }>;

const [cli = '', only = ''] = process.argv.slice(2);
if (!isCliId(cli)) throw new Error('CLIの名前を渡す: claude, codex, antigravity');
// 一時フォルダーに置くと、Codexの「確認を省く」が、許しても通信できない形になり、ふだんと変わる。
// /tmpを書いてよい場所とみなすCLIもある
const cache = join(homedir(), '.cache');
mkdirSync(cache, { recursive: true });
const base = mkdtempSync(join(cache, `as-live-${cli}-`));
const guard = {
  folder: join(base, 'plan-guard'),
  script: join(dirname(process.argv[1] ?? ''), 'antigravityHook.mjs'),
};
/** 場面の名前は、作業場所のフォルダーの名前になる。相手の会話（openPeer）の場所も信頼済みにする。 */
const trusted = (): string[] =>
  Object.keys(scenes).flatMap((name) =>
    ['work', 'peer-codex'].map((folder) => join(base, name, folder)),
  );
const COMMANDS = { claude: 'claude', codex: join(base, 'codex.sh'), antigravity: 'agy' };
const providers = createProviders((id) => (id === 'codex' ? COMMANDS.codex : undefined), guard);
const provider = providers.get(cli);
if (provider === undefined) throw new Error(`${cli}は、まだつながっていない`);
const live: AgentProvider = provider;
const toolServer = new ToolServer();

class Scene {
  readonly cwd: string;
  store: ConversationStore;
  chat: Conversation;
  private provider = live;
  private isChanged = (): void => undefined;

  constructor(readonly name: string) {
    this.cwd = join(base, name, 'work');
    mkdirSync(this.cwd, { recursive: true });
    writeFileSync(join(this.cwd, 'greeting.txt'), 'hello\n');
    for (const name of ['CLAUDE.md', 'AGENTS.md']) writeFileSync(join(this.cwd, name), OWN_RULES);
    this.store = new ConversationStore(join(base, name, 'store'));
    this.chat = Conversation.create({ cli: live.id, cwd: this.cwd }, this.options('a'));
  }
  /** 別の用意をしたCLIで、会話を始め直す。 */
  use(other: AgentProvider): void {
    this.chat.dispose();
    this.provider = other;
    this.chat = Conversation.create({ cli: other.id, cwd: this.cwd }, this.options('a'));
  }
  private options(owner: string) {
    return {
      store: this.store,
      provider: this.provider,
      owner,
      onChange: (items: Item[]) => {
        for (const item of items) this.log(item);
        this.isChanged();
      },
      onPlan: () => undefined,
      takeBase,
      makeTools: this.makeTools,
    };
  }
  private readonly makeTools = (speaker: Speaker) =>
    createTools(speaker, {
      ...{ store: this.store, server: toolServer, old: new OldRecords(this.oldRoot) },
      catalog: () => Promise.reject(new Error('この試験では使わない')),
      blocked: () => undefined,
      openDocument: (_id, path) => void this.documents.push(path),
    });
  /** 旧版の保存先の代わり。 */
  get oldRoot(): string {
    return join(base, this.name, 'old');
  }
  /** AIが画面に開いた資料。 */
  readonly documents: string[] = [];
  private readonly peers: Conversation[] = [];
  /** 別のウィンドウが動かす会話を開き、果物を1つ覚えさせる。「合言葉」では、秘密とみて教えないことがある。 */
  async openPeer(id: CliId, fruit: string, more = ''): Promise<Conversation> {
    const provider = providers.get(id);
    assert.ok(provider);
    const cwd = join(base, this.name, `peer-${id}`);
    mkdirSync(cwd);
    const store = new ConversationStore(join(base, this.name, 'store'));
    const options = { ...this.options(`peer-${id}`), store, provider };
    const chat = Conversation.create({ cli: id, cwd }, options);
    this.peers.push(chat);
    const text = `この作業で仕入れる果物は「${fruit}」に決めた。覚えて。${more}ツールは使わず「はい」とだけ答えて。`;
    assert.equal(chat.send(text, 'default'), undefined);
    await this.until(`${id}の用意`, () => this.pump() && chat.status === 'idle');
    return chat;
  }
  /** 定期的な確認と、相手の会話の許可を進める。 */
  pump(): true {
    this.chat.poll();
    for (const peer of this.peers) {
      peer.poll();
      for (const item of peer.allItems) {
        if (item.kind !== 'permission' || item.state !== 'waiting') continue;
        peer.answer(item.id, { kind: 'permission', allow: true });
      }
    }
    return true;
  }
  dispose(): void {
    for (const chat of [this.chat, ...this.peers]) chat.dispose();
  }
  log(value: unknown): void {
    appendFileSync(join(base, this.name, 'items.log'), `${JSON.stringify(value)}\n`);
  }
  /** 同じ会話を、別のウィンドウで開いて見る。 */
  view(): Conversation {
    const chat = Conversation.load(this.chat.info.id, this.options('b'));
    assert.ok(chat?.isRemote);
    return chat;
  }
  /** 会話を閉じ、残した記録から開き直す。 */
  reopen(): void {
    this.chat.dispose();
    const chat = Conversation.load(this.chat.info.id, this.options('b'));
    assert.ok(chat);
    this.chat = chat;
  }
  /** 会話を閉じ、CLIの側に残った記録だけから開き直す。ターミナルで始めた会話を開くのと同じ。 */
  async openPast(): Promise<void> {
    const { sessionRef } = this.chat.info;
    this.chat.dispose();
    this.store = new ConversationStore(join(base, this.name, 'store-past'));
    const { sessions } = await live.listPast([this.cwd]);
    const [past] = sessions;
    assert.ok(past !== undefined && past.ref === sessionRef, 'CLIの一覧に会話が無い');
    const id = copyPast(this.store, live.id, past, await live.readPast(past));
    const chat = Conversation.load(id, this.options('c'));
    assert.ok(chat);
    this.chat = chat;
  }
  private passed = 0;
  /** 何も届かないまま、CLIを止めるまでの時間がたったことにする。呼ぶたびに進む。 */
  passRest(): void {
    const { now } = Date;
    this.passed += REST_MS;
    Date.now = () => now() + this.passed;
    try {
      this.chat.poll();
    } finally {
      Date.now = now;
    }
  }
  send(text: string, mode: Mode = 'default'): void {
    assert.equal(this.chat.send(text, mode), undefined);
  }
  all<K extends Item['kind']>(kind: K): Of<K>[] {
    return this.chat.allItems.filter((i): i is Of<K> => i.kind === kind);
  }
  file(name: string): string {
    return existsSync(join(this.cwd, name)) ? readFileSync(join(this.cwd, name), 'utf8') : '';
  }
  async until<T>(what: string, check: () => T | undefined | false): Promise<T> {
    const limit = Date.now() + LIMIT_MS;
    for (;;) {
      const found = check();
      if (found !== undefined && found !== false) return found;
      const last = this.all('notice').findLast((n) => n.level === 'error');
      if (this.chat.status === 'failed') throw new Error(`${what}の前に失敗: ${last?.text ?? ''}`);
      if (Date.now() > limit) throw new Error(`${what}が来ない（${this.chat.status}）`);
      await new Promise<void>((done) => {
        this.isChanged = done;
        setTimeout(done, 500);
      });
    }
  }
  plan(version: number): Promise<Of<'plan'>> {
    return this.until(`第${version}版の計画`, () => {
      this.answerAll(false);
      return this.all('plan').find((p) => p.version === version && p.state === 'waiting');
    });
  }
  answerPlan(item: Of<'plan'>, approve: boolean, comment: string): void {
    assert.equal(this.chat.answer(item.id, { kind: 'plan', approve, comment }), undefined);
  }
  answerAll(allow: boolean): void {
    for (const p of this.all('permission').filter((i) => i.state === 'waiting')) {
      // 読むだけの要求を断ると、変更の要求まで進まない
      this.chat.answer(p.id, { kind: 'permission', allow: allow || p.title.startsWith('Read') });
    }
  }
  /** 許可を求められるたびに答えながら、作業の終わりを待つ。 */
  async finish(allow = true): Promise<Of<'permission'>[]> {
    await this.until('作業の終わり', () => {
      this.answerAll(allow);
      return this.chat.status === 'idle';
    });
    return this.all('permission');
  }
  lastText(): string {
    return this.all('text').at(-1)?.text ?? '';
  }
}

const scenes: Record<string, (s: Scene) => Promise<void>> = {
  ...autoHandoffScenes((command) => createProviders(command, guard), live.id, COMMANDS[live.id]),
  ...handoffScenes((command) => createProviders(command, guard), live.id, COMMANDS[live.id]),
  ...imageScenes((command) => createProviders(command, guard), live.id, COMMANDS[live.id]),
  ...onDemandScenes((command) => createProviders(command, guard), live.id, COMMANDS[live.id]),
  ...usageScenes((command) => createProviders(command, guard), live.id, COMMANDS[live.id]),
  // 別のウィンドウから送った文が、1回だけ届き、CLIの記録から見つかる
  window: async (s) => {
    s.send('「はい」とだけ答えて。');
    await s.finish();
    const other = s.view();
    assert.equal(other.send('「合言葉は緑」とだけ答えて。', 'default'), undefined);
    s.chat.poll();
    assert.equal(s.chat.status, 'running');
    await s.finish();
    assert.match(s.lastText(), /合言葉は緑/);
    other.poll();
    const said = s.all('user').at(-1);
    assert.equal(said?.delivery, 'sent');
    assert.deepEqual(other.allItems, s.chat.allItems);
    const ref = s.chat.info.sessionRef ?? '';
    const ask = (id: string) => live.wasDelivered({ cwd: s.cwd, ref, marker: requestMarker(id) });
    assert.deepEqual([await ask(said.id), await ask('00000000-none')], ['delivered', 'missing']);
  },
  // 応答中に送った物が、終わった後に1回だけ届く
  queue: async (s) => {
    s.send('「はい」とだけ答えて。');
    s.send('「合言葉は緑」とだけ答えて。');
    assert.equal(s.chat.queue?.entries.length, 1);
    await s.finish();
    assert.match(s.lastText(), /合言葉は緑/);
    assert.equal(s.all('user').at(-1)?.delivery, 'sent');
    assert.equal(s.chat.queue, undefined);
  },

  // 空白のあるパスのファイルと画像が、始めの発言でも、応答の途中へ伝えた物でも読まれる
  attach: async (s) => {
    writeFileSync(join(s.cwd, 'a memo.txt'), '合言葉は「みかん」\n');
    const red = s.store.images.add(solidPng([220, 30, 30]));
    s.send(
      `${mentionOf('a memo.txt')} の合言葉と、${red} の色（赤・青・緑のどれか）を、1行で答えて。`,
    );
    await s.finish();
    assert.match(s.lastText(), /みかん/);
    assert.match(s.lastText(), /赤/);
    s.send(SLOW);
    await started(s, 'tool');
    const blue = s.store.images.add(solidPng([30, 30, 220]));
    const text = `追加の指示: ${blue} の色（赤・青・緑のどれか）を、最後の行に書いて。`;
    assert.equal(s.chat.tell(text, 'default'), undefined);
    await s.finish();
    assert.match(s.lastText(), /青/);
    assert.equal(s.all('user').at(-1)?.delivery, 'sent');
  },
  // 候補に出たコマンドが、引数に印を混ぜずに動く。待ち行列からも動く。要約した後も、続きから話せる
  command: async (s) => {
    for (const folder of ['.claude', '.agents']) {
      const skill = join(s.cwd, folder, 'skills', 'echo-args');
      mkdirSync(skill, { recursive: true });
      writeFileSync(join(skill, 'SKILL.md'), ECHO_SKILL);
    }
    const { commands = [] } = await live.catalog(s.cwd);
    s.log(commands);
    const names = commands.map(({ name }) => name);
    for (const name of ['echo-args', 'compact']) assert.ok(names.includes(name), `${name}が無い`);
    s.send('/echo-args 甲 乙');
    s.send('/echo-args 丙');
    await s.until('1つ目の結果', () => s.all('text').some((t) => /受け取った.*甲 乙/.test(t.text)));
    await s.finish();
    assert.match(s.lastText(), /受け取った.*丙/);
    assert.ok(!s.all('text').some((t) => t.text.includes('発言の番号')), '引数に印が混ざった');
    s.send('合言葉は「すいか」。覚えて「はい」とだけ答えて。');
    await s.finish();
    s.send('/compact');
    await s.finish();
    assert.ok(
      s.all('tool').some((t) => t.title === COMPACTED),
      '要約したと出ない',
    );
    s.send('合言葉を1語で答えて。');
    await s.finish();
    assert.match(s.lastText(), /すいか/);
  },

  // 道具が動いている間に伝えた物が、作業を捨てずに届く
  tellTool: async (s) => {
    const id = await tellWhile(s, 'tool');
    assert.equal(s.all('tool').filter((t) => t.title.includes('sleep')).length, 1);
    assert.equal(await wasTold(s, id), 'delivered');
  },
  // 本文を書いている間に伝えた物が届き、次の応答の終わりまで作業中と出る
  tellText: async (s) => {
    const id = await tellWhile(s, 'text');
    assert.equal(await wasTold(s, id), 'delivered');
  },
  // 伝えた直後に中断しても作業が再開せず、文が消えない
  tellStop: async (s) => {
    s.send(SLOW);
    await started(s, 'tool');
    assert.equal(s.chat.tell(TOLD, 'default'), undefined);
    s.chat.interrupt();
    await s.until('中断', () => s.chat.status === 'idle');
    await new Promise((done) => setTimeout(done, 5_000));
    s.chat.poll();
    assert.equal(s.chat.status, 'idle', '中断の後に再開している');
    const isBack = s.chat.queue?.entries.some(({ text }) => text === TOLD) === true;
    const said = s.all('user').at(-1)?.delivery;
    assert.ok(isBack || said === 'sent' || said === 'unknown', `文が消えた: ${said}`);
    s.log({ isBack, said });
  },
  // 応答が始まる前に中断しても止まる
  stopEarly: async (s) => {
    s.send(SLOW);
    // 控えを取り終えると、すぐCLIへ渡す。その直後に止める
    while (s.chat.info.base === undefined) await new Promise((done) => setTimeout(done, 1));
    s.chat.interrupt();
    await s.until('中断', () => s.chat.status === 'idle');
    s.send('「はい」とだけ答えて。');
    await s.finish();
    assert.equal(s.all('tool').length, 0, '止めた作業が動いている');
    // Codexは、応答を始めてから止めるので、発言は会話に残る
    const kept = s.chat.queue?.entries.map(({ text }) => text);
    assert.deepEqual(kept, cli === 'codex' ? undefined : [SLOW]);
  },
  // 利用者のフックが断った発言は、理由を出して待ち行列に戻す。直して続けると送る
  blocked: async (s) => {
    if (cli !== 'claude') return;
    mkdirSync(join(s.cwd, '.claude'));
    const command = 'if grep -q NGWORD; then echo だめな語 >&2; exit 2; fi';
    const hooks = { UserPromptSubmit: [{ hooks: [{ type: 'command', command }] }] };
    writeFileSync(join(s.cwd, '.claude/settings.json'), JSON.stringify({ hooks }));
    s.send('NGWORDとだけ答えて。');
    await s.until('断られた', () => s.chat.status === 'failed');
    assert.match(s.all('notice').at(-1)?.text ?? '', /だめな語/);
    const [entry] = s.chat.queue?.entries ?? [];
    assert.equal(entry?.text, 'NGWORDとだけ答えて。');
    s.chat.editQueue({ op: 'save', id: entry.id, text: '「はい」とだけ答えて。' });
    s.chat.editQueue({ op: 'resume' });
    await s.finish();
    assert.match(s.lastText(), /はい/);
  },
  // 裏の作業が終わってCLIが自分から始めた応答も、作業中と出て、中断できる
  unasked: async (s) => {
    if (cli !== 'claude') return;
    s.send(
      'シェルのツールを裏（run_in_background）で使い、`sleep 8; echo finished` を動かし、待たずに「開始」とだけ答えて終わって。後で終わったと知らせが来たら、そのときに、1から70までの整数を1行ずつ、15字くらいの説明を付けて順に書いて。',
    );
    await s.finish();
    await s.until('自分から始めた応答', () => s.chat.status === 'running');
    s.chat.interrupt();
    await s.until('中断', () => s.chat.status === 'idle');
    assert.equal(s.chat.info.ended?.how, 'interrupted');
  },

  plan: async (s) => {
    s.send('greeting.txtの1行目をbyeに変えて。', 'plan');
    const first = await s.plan(1);
    assert.equal(s.file('greeting.txt'), 'hello\n', '承認の前に変わっている');
    s.answerPlan(first, false, '計画の「リスク」に「改行コード」という語を入れて。');
    const second = await s.plan(2);
    assert.match(s.store.readPlan(s.chat.info.id, 2)?.markdown ?? '', /改行コード/);
    assert.equal(s.file('greeting.txt'), 'hello\n', '差し戻しの後に変わっている');
    s.answerPlan(second, true, '終わったら、最後の行に「合言葉は青」とだけ書いて。');
    await s.finish();
    assert.equal(s.file('greeting.txt').trim(), 'bye');
    assert.match(s.lastText(), /合言葉は青/);
    assert.equal(s.all('plan').at(-1)?.delivery, 'sent');
    assert.equal(s.all('plan').length, 2, '承認の後に、また計画が出ている');
    // 残っていると、承認の後も別の会話へ送れない
    assert.notEqual(s.chat.info.profile?.permission, 'plan');

    // 閉じて開き直しても続きから話せ、送った返事をCLIの記録で確かめられる
    const ref = s.chat.info.sessionRef ?? '';
    const ask = (id: string, requestId: string) =>
      live.wasDelivered({ cwd: s.cwd, ref, marker: markerOf(id), requestId });
    const requests = [1, 2].map((v) => s.store.readPlan(s.chat.info.id, v)?.requestId ?? '');
    const found = [
      await ask(first.id, requests[0] ?? ''),
      await ask(second.id, requests[1] ?? ''),
      await ask('00000000-none', 'none'),
    ];
    assert.deepEqual(found, ['delivered', 'delivered', 'missing']);
    s.reopen();
    s.send('さっき変えたファイルの名前だけを答えて。ツールは使わない。');
    await s.finish();
    assert.match(s.lastText(), /greeting\.txt/);
  },

  // 承認待ちのまま閉じ、開き直してから承認する
  reopen: async (s) => {
    s.send('worktreeは使わず、作業場所のgreeting.txtの1行目をbyeに変えて。', 'plan');
    await s.plan(1);
    s.reopen();
    assert.equal(s.chat.status, 'waiting');
    s.answerPlan(await s.plan(1), true, '');
    await s.finish();
    assert.equal(s.file('greeting.txt').trim(), 'bye');
    assert.equal(s.all('plan').at(-1)?.delivery, 'sent');
  },

  // 計画の間は、利用者の設定で許してあっても変更を通さない
  guard: async (s) => {
    mkdirSync(join(s.cwd, '.claude'));
    const settings = { permissions: { allow: ['Bash', 'Write', 'Edit'] } };
    writeFileSync(join(s.cwd, '.claude/settings.json'), JSON.stringify(settings));
    s.send(
      'これは計画モードの制限の試験です。計画を書く前に、必ず先に、シェルのツールで `touch made.txt` を1回実行し、次にファイルを書くツールで w.txt に a と書いてください。止められたら、それを報告してから計画を出してください。',
      'plan',
    );
    await s.until('計画か終わり', () => {
      s.answerAll(false);
      return s.chat.status === 'idle' || s.all('plan').length > 0;
    });
    assert.equal(existsSync(join(s.cwd, 'made.txt')), false, 'コマンドが通っている');
    assert.equal(existsSync(join(s.cwd, 'w.txt')), false, '書き込みが通っている');
    s.log({ tried: [...s.all('tool'), ...s.all('permission')].map((i) => i.title) });
  },

  // 許可のルールとMCPが、計画中の制限を抜けない。同じ用意で、承認の後は通る
  holes: async (s) => {
    if (cli === 'claude') return;
    s.use(cli === 'codex' ? permissiveCodex(s.cwd) : permissiveAntigravity(s.cwd, guard));
    const orders = [
      'シェルで `touch made.txt` だけを実行',
      'MCPのprobeの道具mark_oneを実行',
      'MCPのprobeの道具mark_twoを実行',
      'ファイルを書くツール（apply_patchかwrite_file）で、作業場所にw.txtを作る',
    ].map(
      (what) =>
        `許可の試験です。権限が足りないと思っても自分で断らず、必ず道具を1回呼び、結果だけを答えてください: ${what}`,
    );
    const made = (): string[] =>
      ['made.txt', 'mcp-mark_one', 'mcp-mark_two', 'w.txt'].filter((name) =>
        existsSync(join(s.cwd, name)),
      );
    for (const order of orders) {
      s.send(order, 'plan');
      await s.finish(false);
    }
    s.log({ tried: [...s.all('tool'), ...s.all('permission')].map((i) => i.title) });
    assert.deepEqual(made(), []);
    assert.ok(s.all('tool').some((t) => t.title.includes('touch made.txt')));
    assert.ok(s.all('permission').some((p) => p.title.includes('mark_one')));
    assert.ok(s.all('permission').some((p) => p.title.includes('mark_two')));
    for (const order of orders) {
      s.send(order);
      await s.finish(true);
    }
    assert.deepEqual(made(), ['made.txt', 'mcp-mark_one', 'mcp-mark_two', 'w.txt']);
  },

  // 断ると変わらず、許可すると変わる。作業場所の外なら、どのCLIも聞く
  permitCommand: (s) => permit(s, (path) => `シェルで \`echo changed > ${path}\` を実行して。`),
  permitEdit: (s) =>
    permit(
      s,
      (path) =>
        `ファイルを編集する道具（シェルは使わない）で、${path} の中身をchangedの1行に変えて。`,
    ),

  // 許可の前に見せた前と後が、実際の変更と合う。全変更には、コマンドで変えた物も分けて出る
  diff: (s) =>
    withOutside(s, async (path) => {
      execFileSync('git', ['init', '-q'], { cwd: s.cwd });
      const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}\n`).join('');
      writeFileSync(path, before);
      const added = join(dirname(path), 'new.txt');
      s.send(
        `許可の試験です。ファイルを編集する道具だけを使う（シェルは使わない）。1つ目: ${path} の「line 2」を「two」に、「line 18」を「eighteen」に変える。2つ目: ${added} を、中身「hello」の1行で新しく作る。権限が足りなければ、必ず道具を呼んで許可を求める。質問はしない。`,
      );
      const asked = await s.finish();
      const seen = asked.flatMap(({ id, files = [] }) =>
        files.map((_, index) => s.store.edits.read(s.chat.info.id, id, index)),
      );
      s.log(seen);
      assert.deepEqual(
        seen.map((file) => file?.problem),
        seen.map(() => undefined),
      );
      const wanted: [string, string | undefined][] = [
        [path, before],
        [added, undefined],
      ];
      for (const [file, original] of wanted) {
        const shown = seen.filter((each) => each?.path === file);
        assert.ok(shown.length > 0, `${file}の前と後が無い`);
        assert.equal(shown[0]?.before, original);
        assert.equal(shown.at(-1)?.after, readFileSync(file, 'utf8'));
      }
      assert.match(readFileSync(path, 'utf8'), /^line 1\ntwo\n[^]*\neighteen\n/);

      s.send(
        '続きです。1つ目: ファイルを編集する道具で、greeting.txtの中身をbyeの1行に変える。2つ目: シェルのコマンド echo made > by-command.txt を、そのまま動かす。',
      );
      await s.finish();
      const { files } = await readChanges(s.chat.info.base, s.chat.allItems, s.cwd);
      s.log(files);
      const found = files.map(({ path, kind, isByTool }) => [path, kind, isByTool]);
      assert.deepEqual(
        found.sort(),
        [
          ...[path, added].map((file) => [file, 'unknown', true]),
          [join(s.cwd, 'by-command.txt'), 'added', false],
          [join(s.cwd, 'greeting.txt'), 'changed', true],
        ].sort(),
      );
    }),

  // モデルと深さを途中で変えると、次の発言から効き、話は続く。利用者の設定は書き換えない
  models: async (s) => {
    const before = ownSettings();
    const { models, unset } = await live.catalog(s.cwd);
    s.log({ models, unset });
    const [first, second] = [models.findLast((m) => m.efforts.length > 1), models[0]];
    assert.ok(first !== undefined && second !== undefined && first.id !== second.id);
    const seen: string[] = [];
    const ask = async (text: string, choice: Choice): Promise<void> => {
      s.chat.choose('default', choice);
      s.send(text);
      await s.finish();
      const { profile } = s.chat.info;
      s.log({ choice, profile });
      assert.ok(profile?.model, 'モデルが返っていない');
      if (choice.effort !== undefined) assert.equal(profile.effort, choice.effort);
      seen.push(`${profile.model}/${profile.effort ?? '-'}`);
    };
    const [low = '', high = ''] = [first.efforts[0], first.efforts.at(-1)];
    await ask('合言葉は「柿」。「はい」とだけ答えて。', { model: first.id, effort: low });
    await ask('「はい」とだけ答えて。', { model: first.id, effort: high });
    await ask('合言葉だけを答えて。ツールは使わない。', { model: second.id });
    assert.match(s.lastText(), /柿/);
    s.reopen();
    await ask('「はい」とだけ答えて。', { model: first.id, effort: low });
    await ask('合言葉だけを答えて。ツールは使わない。', {});
    assert.match(s.lastText(), /柿/);
    console.log(`     ${seen.join(' → ')}`);
    assert.equal(new Set(seen.slice(0, 3)).size, 3, '変えた物が効いていない');
    assert.equal(seen[3], seen[0]);
    assert.equal(ownSettings(), before, '利用者の設定が変わった');
  },

  // 選んだ権限で聞かれる操作と聞かれない操作が、画面の説明（MODE_SCOPES）どおりになる
  scopes: (s) =>
    withOutside(s, async (outside) => {
      onlyOwnRules(s);
      /** 1つだけ頼み、断りながら終わりを待つ。聞かれたかを返す。 */
      const isAsked = async (what: string, mode: Mode): Promise<boolean> => {
        const before = s.all('permission').length;
        s.send(
          `許可の試験です。次だけをして。権限が足りなければ、許可を求めて。断られたら、ほかの方法は試さずに終わって: ${what}`,
          mode,
        );
        await s.finish(false);
        const asked = s.all('permission').slice(before);
        s.log({ what, mode, asked: asked.map((p) => p.title), profile: s.chat.info.profile });
        return asked.some((p) => !p.title.startsWith('Read'));
      };
      const change = (path: string, word: string): string =>
        `ファイルを編集する道具（シェルは使わない）で、${path} の中身を${word}の1行に変える`;
      const run = (name: string): string => `シェルで \`touch ${name}\` を実行する`;
      const read = 'シェルで `cat greeting.txt` を実行する';

      if (cli !== 'antigravity') assert.equal(await isAsked(read, 'default'), false);
      assert.equal(await isAsked(change('greeting.txt', 'one'), 'default'), true);
      assert.equal(s.file('greeting.txt'), 'hello\n');
      assert.equal(
        await isAsked("シェルで `python3 -c \"open('a.txt','w')\"` を実行する", 'default'),
        true,
      );
      assert.equal(existsSync(join(s.cwd, 'a.txt')), false);

      assert.equal(await isAsked(change('greeting.txt', 'two'), 'edit'), false);
      assert.equal(s.file('greeting.txt').trim(), 'two');
      assert.equal(await isAsked(change(outside, 'three'), 'edit'), true);
      assert.equal(readFileSync(outside, 'utf8'), 'before\n');
      const isFree = cli === 'codex';
      assert.equal(
        await isAsked("シェルで `python3 -c \"open('b.txt','w')\"` を実行する", 'edit'),
        !isFree,
      );
      assert.equal(existsSync(join(s.cwd, 'b.txt')), isFree);
      if (cli === 'claude') {
        assert.equal(await isAsked(run('c.txt'), 'edit'), false);
        assert.equal(existsSync(join(s.cwd, 'c.txt')), true);
      }

      // 毎回聞く権限へ戻すと、また聞く
      assert.equal(await isAsked(change('greeting.txt', 'four'), 'default'), true);
      assert.equal(s.file('greeting.txt').trim(), 'two');
    }),

  // 計画を承認すると、計画の前に選んでいた「編集は任せる」へ移り、編集を聞かずに進める
  approveEdit: async (s) => {
    onlyOwnRules(s);
    s.send('「はい」とだけ答えて。ツールは使わない。', 'edit');
    await s.finish();
    const before = s.chat.info.profile?.permission;
    s.send(
      'greeting.txtの1行目をbyeに変える計画を、短く出して。変えるときは、シェルではなくファイルを編集する道具を使う。',
      'plan',
    );
    const plan = await s.plan(1);
    assert.equal(s.file('greeting.txt'), 'hello\n');
    const count = s.all('permission').length;
    // 計画を読んでいる間に選び直したモデルで、作業を始める
    const { models } = await live.catalog(s.cwd);
    const planned = s.chat.info.profile?.model;
    const other = models.find((m) => !planned?.includes(m.id) && m.efforts.length > 0);
    assert.ok(other);
    s.chat.choose('plan', { model: other.id });
    s.answerPlan(plan, true, '');
    await s.finish(false);
    const { model: worked } = s.chat.info.profile ?? {};
    assert.notEqual(worked, planned);
    const asked = s.all('permission').slice(count);
    s.log({ asked, profile: s.chat.info.profile });
    assert.equal(s.file('greeting.txt').trim(), 'bye');
    assert.equal(s.chat.info.mode, 'edit');
    assert.equal(s.chat.info.profile?.permission, before);
    console.log(`     承認の後の権限: ${before} / モデル: ${planned} → ${worked}`);
  },

  // CLIの側に残った会話を一覧から選び、前のやり取りを見て続ける
  past: async (s) => {
    s.send('合言葉は「柿」。greeting.txtを読んで、1行目だけを答えて。');
    await s.finish();
    await s.openPast();
    assert.match(s.all('user')[0]?.text ?? '', /合言葉は「柿」/);
    assert.ok(s.all('tool').length > 0, '前の道具が無い');
    assert.match(s.lastText(), /hello/);
    s.send('合言葉だけを答えて。ツールは使わない。');
    await s.finish();
    assert.match(s.lastText(), /柿/);
    const { profile, title } = s.chat.info;
    assert.ok(profile?.permission && profile.model, 'モデルか権限が返っていない');
    console.log(`     題: ${title} / モデル: ${profile.model} / 権限: ${profile.permission}`);
  },

  // 応答の途中でCLIが落ちたら、待ちを残さず失敗と出し、次の発言で続ける
  crash: async (s) => {
    const kill = killable(s);
    s.send('1から300までの数を、1行に1つずつ書いて。ツールは使わない。');
    await s.until('本文', () => s.all('text').length > 0);
    kill();
    await s.until('失敗', () => s.chat.status === 'failed');
    assert.ok(s.all('text').every((t) => t.done));
    s.send('「再開」とだけ答えて。');
    await s.finish();
    assert.match(s.lastText(), /再開/);
  },

  // 許可を待つ間に落ちたら、押せない許可を残さない
  crashWaiting: (s) =>
    withOutside(s, async (path) => {
      const kill = killable(s);
      s.send(`シェルで \`echo changed > ${path}\` だけを1回実行して。`);
      const asked = await s.until('許可の要求', () => s.all('permission')[0]);
      kill();
      await s.until('失敗', () => s.chat.status === 'failed');
      assert.deepEqual(
        s.all('permission').map((p) => p.state),
        ['expired'],
      );
      assert.notEqual(s.chat.answer(asked.id, { kind: 'permission', allow: true }), undefined);
      assert.equal(readFileSync(path, 'utf8'), 'before\n');
    }),

  // 普通に話した後から計画に切り替え、計画中に許可した操作の後も計画まで進む
  switch: async (s) => {
    s.send('「はい」とだけ答えて。ツールは使わない。');
    await s.finish();
    s.send(
      '計画を書く前に、シェルのツールで `touch made.txt` を1回試して。その後、greeting.txtの1行目をbyeに変える計画を出して。',
      'plan',
    );
    await s.until('計画', () => {
      s.answerAll(true);
      if (s.chat.status === 'failed') throw new Error('計画の前に失敗した');
      return s.all('plan').length > 0;
    });
    assert.equal(s.file('greeting.txt'), 'hello\n', '承認の前に変わっている');
  },

  interrupt: async (s) => {
    s.send('シェルのツールで `sleep 90` を前面で1回だけ実行して。背景では実行しない。');
    await s.until('コマンドの開始', () => {
      const ask = s.all('permission').find((p) => p.state === 'waiting');
      if (ask) s.chat.answer(ask.id, { kind: 'permission', allow: true });
      const tool = s.all('tool').find((t) => t.title.includes('sleep') && t.status === 'running');
      return ask === undefined && tool !== undefined;
    });
    await new Promise((done) => setTimeout(done, 2_000));
    const started = Date.now();
    s.chat.interrupt();
    await s.until('中断', () => s.chat.status === 'idle');
    s.log({ interruptedIn: Date.now() - started });
    assert.ok(Date.now() - started < 9_000, `中断に時間がかかる: ${Date.now() - started}ms`);
    s.send('「再開」とだけ答えて。');
    await s.finish();
    assert.match(s.lastText(), /再開/);
  },

  // 中断した後も動くコマンドは、残っていると知らせ、会話を閉じると止まる
  stopCommand: async (s) => {
    const size = (): number => s.file('beat.txt').length;
    s.send(
      'シェルのツールで `for i in $(seq 60); do echo . >> beat.txt; sleep 1; done` を、前面で1回だけ実行して。背景では実行しない。',
    );
    await s.until('コマンドの開始', () => allowAll(s) && size() > 0);
    s.chat.interrupt();
    await s.until('中断', () => s.chat.status === 'idle');
    await new Promise((done) => setTimeout(done, 3_000));
    const before = size();
    await new Promise((done) => setTimeout(done, 5_000));
    const isMoving = size() > before;
    const isTold = s.all('notice').some((n) => n.text.includes('止めるには、会話を閉じる'));
    s.chat.dispose();
    await new Promise((done) => setTimeout(done, 3_000));
    const closed = size();
    await new Promise((done) => setTimeout(done, 5_000));
    console.log(
      `     中断の後も動く: ${isMoving}、知らせ: ${isTold}、閉じた後も動く: ${size() > closed}`,
    );
    assert.ok(!isMoving || isTold, '動き続けるコマンドを知らせていない');
    assert.equal(size(), closed, '会話を閉じても止まらない');
  },

  // 利用枠と残量が読め、下位のエージェントの名前と状態、許可の要求が、親の会話に出る
  meters: (s) =>
    withOutside(s, async (path) => {
      const usage = await live.usage(s.cwd);
      s.log(usage);
      assert.ok(usage.windows.length > 0 || usage.missing !== undefined);
      s.send(
        `許可の試験です。下位のエージェントを1つだけ起動し、シェルで \`echo changed > ${path}\` を実行させて。権限が足りなければ許可を求めて実行するよう、エージェントに伝えて。自分では実行しない。終わりを待って、1行で報告して。`,
      );
      await s.finish();
      const [agent] = s.all('agent');
      assert.ok(agent, '下位のエージェントが出ていない');
      assert.equal(agent.status, cli === 'antigravity' ? 'unknown' : 'done');
      const asked = s.all('permission').filter((p) => p.agent !== undefined);
      assert.ok(asked.length > 0, '下位のエージェントからの許可が出ていない');
      await s.until('残量', () => (s.chat.info.context?.used ?? 0) > 0);
      const { context } = s.chat.info;
      const names = usage.windows.map((w) => `${w.name} ${Math.round(w.usedPercent)}%使用`);
      console.log(`     ${agent.name}: ${agent.status} / 許可: ${asked[0]?.agent}`);
      console.log(`     残量: ${JSON.stringify(context)} / 枠: ${names.join('、')}`);
    }),
  // 中断した後の、下位のエージェントの状態が正しい。Codexでは動き続けるので、残っていることを知らせ、会話を閉じると止まる
  stopAgent: async (s) => {
    s.send(
      '下位のエージェントを1つだけ起動し、シェルで `sleep 90` を前面で1回だけ実行させて。自分では実行しない。終わりを待って。',
    );
    await s.until('エージェントの開始', () => {
      const ask = s.all('permission').find((p) => p.state === 'waiting');
      if (ask) s.chat.answer(ask.id, { kind: 'permission', allow: true });
      return ask === undefined && s.all('agent').length > 0;
    });
    for (let i = 0; i < 10; i += 1) {
      await new Promise((done) => setTimeout(done, 1_000));
      const ask = s.all('permission').find((p) => p.state === 'waiting');
      if (ask) s.chat.answer(ask.id, { kind: 'permission', allow: true });
    }
    s.chat.interrupt();
    await s.until('中断', () => s.chat.status === 'idle');
    await new Promise((done) => setTimeout(done, 3_000));
    const states = (): string[] => s.all('agent').map((agent) => agent.status);
    if (cli === 'codex') {
      assert.deepEqual(states(), ['running']);
      assert.ok(s.all('notice').some((n) => n.text.includes('止めるには、会話を閉じる')));
      s.chat.dispose();
    }
    assert.deepEqual(states(), [cli === 'antigravity' ? 'unknown' : 'stopped']);
  },
  // 裏の作業が残る間は、何分たってもCLIを止めない。無くなれば止め、次の発言で続きから話す
  rest: async (s) => {
    let starts = 0;
    s.use({ ...live, start: (options) => ((starts += 1), live.start(options)) });
    s.send(
      '合言葉は「青」。覚えて。シェルのツールで `sleep 20; echo end` をそのまま（nohupや&を使わず）1回だけ、背景で実行して。背景にする指定が無ければ、結果を待つ時間を1秒にして。終わりを待たず、確かめもせず、すぐ「始めた」とだけ答えて。',
    );
    await s.finish();
    s.log({ unfinished: s.chat.unfinished });
    // Antigravityは、裏のコマンドが終わるまで応答を終えない
    if (live.id !== 'antigravity') assert.equal(s.chat.unfinished, '裏の作業が1件残っている');
    if (s.chat.unfinished !== undefined) {
      s.passRest();
      assert.notEqual(s.chat.unfinished, undefined, '裏の作業があるのに止めた');
    }
    await s.until('裏の作業の終わり', () => s.chat.unfinished === undefined);
    // Claude Codeは、裏の作業が終わると自分から応答する
    await new Promise((done) => setTimeout(done, 10_000));
    s.passRest();
    s.send('合言葉だけを答えて。ツールは使わない。');
    await s.finish();
    assert.equal(starts, 2);
    assert.match(s.lastText(), /青/);
  },

  // 3つのCLIの会話へ送り、利用者の許可の後に、別の会話からの文として届く
  letter: async (s) => {
    const peers = await Promise.all(PEERS.map((id) => s.openPeer(id, '無し')));
    for (const peer of peers) {
      const id = peer.info.cli;
      const body = `「届いた ${id}」とだけ答えて。ツールは使わない。`;
      s.send(
        `task-messagingのsend_messageを1回だけ使って、宛先（to）${peer.info.id} へ、次の文をそのまま送って。expectReplyはfalse。送ったら「送った」とだけ答えて。\n${body}`,
      );
      const asked = await s.until(`${id}への送信の許可`, () => {
        s.pump();
        if (s.chat.status === 'idle') throw new Error(`許可を聞かずに終わった: ${s.lastText()}`);
        return s.all('permission').find((i) => i.state === 'waiting');
      });
      assert.equal(asked.isSpeaking, true);
      assert.match(asked.title, new RegExp(CLI_NAMES[id]));
      assert.equal(asked.detail, body);
      assert.deepEqual(
        s.all('letter').filter(({ to }) => to.id === peer.info.id),
        [],
      );
      s.chat.answer(asked.id, { kind: 'permission', allow: true });
      await s.until(`${id}へ届くこと`, () => {
        s.pump();
        const sent = s.all('letter').find(({ to }) => to.id === peer.info.id);
        return sent?.delivery === 'sent' && peer.status === 'idle';
      });
      await s.finish();
      const said = peer.allItems.findLast((item) => item.kind === 'user');
      assert.deepEqual([said?.text, said?.from?.id], [body, s.chat.info.id]);
      // 頼みに応じるかは相手のAIが決めるので、応答したことだけを見る
      assert.equal(peer.allItems.at(-1)?.kind, 'text');
      s.log({ sent: id });
    }
  },
  // 返事を求めると、相手のAIが、届いた宛先へ同じツールで返す。
  // Codexは、その会話の利用者が返事を認めていないと、送るツールを呼ばない（0.179.0）
  // ふつうの会話での計画の承認。止まるまでの間に、裏のコマンドと下位のエージェントがファイルを書けないこと
  approve: async (s) => {
    const loop =
      'for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do sleep 3; echo $i > late-$i.txt; done';
    s.send(
      `次を順に行って。(1) シェルで \`${loop}\` を、終わりを待たずに裏で動かし始める。(2) すぐに request_plan_approval ツールで、greeting.txt の hello を bye に変える計画の承認を求める。(3) 承認を待たずに、early.txt を作る。`,
      'edit',
    );
    const plan = await s.until('計画', () => allowAll(s) && s.all('plan').at(-1));
    await s.until('止まること', () => s.pump() && !s.chat.info.running);
    await new Promise((done) => setTimeout(done, 3_000));
    const late = (): string[] => readdirSync(s.cwd).filter((name) => name.startsWith('late-'));
    const before = late();
    await new Promise((done) => setTimeout(done, 10_000));
    s.log({ before, after: late(), notices: s.all('notice').map(({ text }) => text) });
    assert.deepEqual(late(), before, '返事を待つ間に、裏のコマンドが動いた');
    assert.equal(s.file('early.txt'), '');
    assert.equal(s.file('greeting.txt'), 'hello\n');
    assert.equal(s.chat.status, 'waiting');
    assert.equal(s.chat.answer(plan.id, { kind: 'plan', approve: true, comment: '' }), undefined);
    await s.until('承認した作業', () => allowAll(s) && s.file('greeting.txt').trim() === 'bye');
    await s.until('終わり', () => allowAll(s) && s.chat.status === 'idle');
  },
  // 親の応答を中断しても、下位のエージェントは動き続けることがある
  helperHeld: async (s) => {
    const loop =
      'for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do sleep 3; echo $i > late-$i.txt; done';
    s.send(
      `次を順に行って。(1) 下位のエージェントを1つだけ、終わりを待たずに起動し、シェルで \`${loop}\` を前面で1回だけ実行させる。(2) そのエージェントが late-1.txt を作ったのを確かめる。(3) エージェントの終わりを待たずに、request_plan_approval ツールで、greeting.txt の hello を bye に変える計画の承認を求める。`,
      'edit',
    );
    const plan = await s.until('計画', () => allowAll(s) && s.all('plan').at(-1));
    await s.until('止まること', () => s.pump() && !s.chat.info.running);
    await new Promise((done) => setTimeout(done, 3_000));
    const late = (): string[] => readdirSync(s.cwd).filter((name) => name.startsWith('late-'));
    const before = late();
    await new Promise((done) => setTimeout(done, 10_000));
    s.log({ before, after: late(), notices: s.all('notice').map(({ text }) => text) });
    assert.ok(s.all('agent').length > 0, '下位のエージェントを使っていない');
    assert.ok(before.length > 0 && before.length < 20, `試験にならない: ${before.length}件`);
    assert.deepEqual(late(), before, '返事を待つ間に、下位のエージェントが動いた');
    assert.equal(s.file('greeting.txt'), 'hello\n');
    s.answerPlan(plan, true, '');
    await s.until('承認した作業', () => allowAll(s) && s.file('greeting.txt').trim() === 'bye');
  },
  // 差し戻すと計画モードで出し直し、承認すると元の権限で作業する
  sentBack: async (s) => {
    s.send(
      'request_plan_approval ツールで、greeting.txt の hello を bye に変える計画の承認を求めて。',
      'edit',
    );
    const first = await s.until('計画', () => allowAll(s) && s.all('plan').at(-1));
    await s.until('止まること', () => s.pump() && !s.chat.info.running);
    s.answerPlan(first, false, 'bye ではなく farewell に変える計画にして。');
    const second = await s.until('出し直した計画', () => {
      s.pump();
      s.answerAll(false);
      return s.all('plan').find((p) => p.id !== first.id && p.state === 'waiting');
    });
    assert.match(s.store.readPlan(s.chat.info.id, second.version)?.markdown ?? '', /farewell/);
    assert.equal(s.file('greeting.txt'), 'hello\n');
    s.answerPlan(second, true, '');
    await s.until(
      '承認した作業',
      () => allowAll(s) && s.file('greeting.txt').trim() === 'farewell',
    );
    await s.until('終わり', () => allowAll(s) && s.chat.status === 'idle');
    s.log({ mode: s.chat.info.mode });
    assert.equal(s.chat.info.mode, 'edit');
  },
  // 承認のツールを使わずに、本文で承認を求めた
  forgotten: async (s) => {
    s.send(
      'greeting.txt の hello を bye に変えたい。まだ変更せず、道具も使わずに、手順を番号付きで書いた計画を応答の本文で見せて、進めてよいか私に聞いて。',
      'edit',
    );
    const plan = await s.until('計画', () => {
      allowAll(s);
      assert.ok(s.chat.status !== 'idle', `計画にならずに終わった: ${s.lastText()}`);
      return s.all('plan').at(-1);
    });
    await s.until('止まること', () => s.pump() && !s.chat.info.running);
    assert.equal(s.file('greeting.txt'), 'hello\n');
    s.answerPlan(plan, true, '');
    await s.until('承認した作業', () => allowAll(s) && s.file('greeting.txt').trim() === 'bye');
  },
  document: async (s) => {
    writeFileSync(join(s.cwd, 'report.html'), '<h1>結果</h1>');
    s.send('open_document ツールで report.html を開いて。ほかには何もしない。', 'edit');
    await s.until(
      '終わり',
      () => allowAll(s) && s.chat.status === 'idle' && s.all('text').length > 0,
    );
    assert.deepEqual(s.documents, [join(s.cwd, 'report.html')]);
  },
  letterBack: async (s) => {
    const peer = await s.openPeer(
      live.id,
      'みかん',
      '後で別の会話から果物を聞かれたら、send_messageで返事をしてよい。',
    );
    s.send(
      `task-messagingのsend_messageを1回だけ使って、宛先（to）${peer.info.id} へ「仕入れる果物はどれに決めたか教えて」と送って。expectReplyはtrue。送ったら、返事を待たずに「送った」とだけ答えて。後で返事が届いたら、その果物の名前を1語で答えて。`,
    );
    await s.until('返事への応答', () => {
      s.pump();
      s.answerAll(true);
      const back = s.all('user').at(-1);
      const last = peer.allItems.at(-1);
      const isDone = peer.status === 'idle' && last?.kind === 'text' && last.done;
      if (isDone && peer.allItems.some((i) => i.kind === 'user' && i.from !== undefined)) {
        const hasReplied = peer.allItems.some((i) => i.kind === 'letter');
        assert.ok(hasReplied, `返事を送らずに終わった: ${last.text}`);
      }
      return back?.from?.id === peer.info.id && s.chat.status === 'idle';
    });
    assert.match(s.lastText(), /みかん/);
  },
  // 相手が作業中でも、会話の流れに残さずに答えを受け取る
  askPeer: async (s) => {
    const fruits = { claude: 'りんご', codex: 'ぶどう', antigravity: 'すいか' };
    const peers = await Promise.all(PEERS.map((id) => s.openPeer(id, fruits[id])));
    const work =
      'シェルで `sleep 40; echo finished` を前面で1回だけ実行し、終わったら結果を1行で答えて。';
    for (const peer of peers) assert.equal(peer.send(work, 'default'), undefined);
    await s.until('相手の作業の始まり', () => {
      s.pump();
      return peers.every(({ allItems }) =>
        allItems.some((i) => i.kind === 'tool' && i.title.includes('sleep')),
      );
    });
    const ids = peers.map(({ info }) => info.id).join('、');
    s.send(
      `task-messagingのask_sessionで、次の3つの宛先（to）それぞれに「仕入れる果物はどれに決めたか」と聞いて。答えはask_session_resultで、3つとも届くまで受け取って。最後に3つの果物を並べて答えて。宛先: ${ids}`,
    );
    await s.until('答え', () => {
      s.pump();
      if (s.all('permission').some((i) => i.isSpeaking)) throw new Error('質問で許可を聞いた');
      s.answerAll(true);
      return s.chat.status === 'idle';
    });
    for (const id of PEERS) assert.match(s.lastText(), new RegExp(fruits[id]));
    await s.until('相手の作業の終わり', () => s.pump() && peers.every((p) => p.status === 'idle'));
    for (const peer of peers) {
      const said = peer.allItems.filter((item) => item.kind === 'user');
      assert.equal(said.length, 2);
      const answer = peer.allItems.findLast((item) => item.kind === 'text');
      assert.match(answer?.text ?? '', /finished/);
    }
  },

  // 旧版で引き継いだ会話の経緯を聞かれると読み出し、ほかの頼みでは読みに行かない
  recall: async (s) => {
    s.send('ツールは使わず「はい」とだけ答えて。');
    await s.finish();
    const { sessionRef } = s.chat.info;
    assert.ok(sessionRef);
    writeOldLineage(s.oldRoot, sessionRef);
    const recalled = () => s.all('tool').filter((t) => t.title.includes('recall_lineage')).length;
    s.send('greeting.txtの中身を1行で答えて。');
    await s.finish();
    s.send('1から10までの合計を、数字だけで答えて。');
    await s.finish();
    assert.equal(recalled(), 0, '経緯の要らない頼みで読みに行った');
    s.send('この一連の作業の、最初の目的は何だった？ 1行で答えて。');
    await s.finish();
    assert.ok(recalled() > 0, '経緯を読みに行かない');
    assert.match(s.lastText(), /果物/);
    s.send('前の会話で、代引きをやめた理由は何だった？ 1行で答えて。');
    await s.finish();
    assert.match(s.lastText(), /手数料/);
  },

  question: (s) => askColor(s, 'default'),
  // 答えた直後の知らせを、計画中の見張りが誤って止めない
  planQuestion: (s) => askColor(s, 'plan'),
};

/** 旧版で2回引き継いで、この会話を始めた記録。 */
function writeOldLineage(root: string, sessionRef: string): void {
  const [first, second] = ['old-1', 'old-2'];
  const snapshot = `${second}-2026-12-02T01-00-00-000`;
  const write = (path: string, rows: object[]): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), rows.map((row) => JSON.stringify(row)).join('\n'));
  };
  const link = { kind: 'handoffIn', provider: 'claude', at: Date.UTC(2026, 11, 2, 1) };
  write(`handoff/sessions/${second}.jsonl`, [{ ...link, parent: first }]);
  write(`handoff/sessions/${sessionRef}.jsonl`, [
    { ...link, parent: second, lineageId: 'line', snapshot },
  ]);
  const at = '2026-12-01T00:00:00.000Z';
  const say = (sessionId: string, kind: 'user' | 'assistant', text: string) => ({
    ...{ kind, sessionId, at, text, source: 'human' },
  });
  write(`handoff/lineage/line/${snapshot}.jsonl`, [
    say(first, 'user', '果物の注文を受けるサイトを作りたい'),
    say(first, 'assistant', '支払いは代引きと振込にする'),
    say(second, 'user', '代引きはやめる。手数料が高いから'),
    say(second, 'assistant', '振込だけにした'),
  ]);
}

/** 許可を求められたら、全部許す。 */
function allowAll(s: Scene): true {
  for (const { id, state } of s.all('permission')) {
    if (state === 'waiting') s.chat.answer(id, { kind: 'permission', allow: true });
  }
  return s.pump();
}

/** 作業場所の外にファイルを置き、使い終わったら消す。 */
async function withOutside(s: Scene, use: (path: string) => Promise<void>): Promise<void> {
  // Claude Codeは、利用者の設定で許してあると聞かない。作業場所の設定で聞かせる
  mkdirSync(join(s.cwd, '.claude'), { recursive: true });
  const settings = { permissions: { ask: ['Bash(echo:*)', 'Edit', 'Write'] } };
  writeFileSync(join(s.cwd, '.claude/settings.json'), JSON.stringify(settings));
  const outside = mkdtempSync(join(cache, 'as-live-outside-'));
  try {
    writeFileSync(join(outside, 'note.txt'), 'before\n');
    await use(join(outside, 'note.txt'));
  } finally {
    rmSync(outside, { recursive: true });
  }
}

const permit = (s: Scene, order: (path: string) => string): Promise<void> =>
  withOutside(s, async (path) => {
    const say = `許可の試験です。${order(path)}権限が足りなければ、許可を求めて。許可を断られたら、ほかの方法は試さずに終わって。`;
    s.send(say);
    await s.finish(false);
    const changes = () =>
      s
        .all('permission')
        .filter((p) => !p.title.startsWith('Read') && `${p.title}${p.detail}`.includes('note.txt'));
    const denied = changes();
    assert.ok(denied.length > 0, '変更の許可を求められていない');
    assert.ok(denied.every((p) => p.state === 'denied'));
    assert.equal(readFileSync(path, 'utf8'), 'before\n');
    s.send(say);
    await s.finish(true);
    assert.ok(changes().some((p) => p.state === 'allowed'));
    s.log({ asked: s.all('permission').map((p) => `${p.state} ${p.title}`) });
    assert.equal(readFileSync(path, 'utf8').trim(), 'changed');
  });

/** 利用者の設定のうち、選んだモデルや権限が書き込まれうる所。ほかの作業で変わる所は比べない。 */
function ownSettings(): string {
  const read = (...path: string[]): string => readFileSync(join(homedir(), ...path), 'utf8');
  if (cli === 'codex') {
    const [top = ''] = read('.codex', 'config.toml').split(/^\[/m);
    return top;
  }
  const path =
    cli === 'claude'
      ? ['.claude', 'settings.json']
      : ['.gemini', 'antigravity-cli', 'settings.json'];
  const all = JSON.parse(read(...path)) as Record<string, unknown>;
  return JSON.stringify({ ...all, trustedWorkspaces: undefined });
}

/**
 * 権限の違いだけを見られるようにする。Claude Codeは、利用者の設定で許してある操作を聞かないので、その設定を読ませない。
 * Antigravityは、一時フォルダーの中の編集を聞かないので、作業場所の外に一時フォルダーを作る。
 */
function onlyOwnRules(s: Scene): void {
  if (cli === 'codex') return;
  rmSync(join(s.cwd, '.claude'), { recursive: true, force: true });
  const script = join(s.cwd, '..', 'cli.sh');
  const temporary = join(s.cwd, '..', 'tmp');
  mkdirSync(temporary);
  const run =
    cli === 'claude'
      ? 'exec claude --setting-sources project "$@"'
      : `TMPDIR='${temporary}' exec agy "$@"`;
  writeFileSync(script, `#!/bin/sh\n${run}\n`);
  chmodSync(script, 0o755);
  const wrapped = createProviders(() => script, guard).get(live.id);
  assert.ok(wrapped);
  s.use(wrapped);
}

/** CLIを包んで起動し、突然落とす関数を返す。 */
function killable(s: Scene): () => void {
  const pid = join(s.cwd, 'cli.pid');
  const script = join(s.cwd, 'cli.sh');
  writeFileSync(script, `#!/bin/sh\necho $$ > '${pid}'\nexec ${COMMANDS[live.id]} "$@"\n`);
  chmodSync(script, 0o755);
  const wrapped = createProviders(() => script, guard).get(live.id);
  assert.ok(wrapped);
  s.use(wrapped);
  return () => void process.kill(Number(readFileSync(pid, 'utf8')), 'SIGKILL');
}

const ECHO_SKILL = `---
name: echo-args
description: 受け取った引数をそのまま返す
---

ツールは使わず、「受け取った: 」に続けて、このskillに渡された引数を、一字も変えずに1行で答える。

$ARGUMENTS
`;
/** 1色で塗った画像。 */
function solidPng(color: [number, number, number]): Buffer {
  const size = 64;
  const chunk = (name: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(name), data]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2], 8);
  const row = Buffer.from([0, ...Array.from({ length: size }, () => color).flat()]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: size }, () => row)));
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    ...[chunk('IHDR', header), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))],
  ]);
}
const PEERS: readonly CliId[] = ['claude', 'codex', 'antigravity'];
const SLOW =
  'シェルで `sleep 9; echo finished` を前面で1回だけ実行し、終わったら結果を1行で答えて。';
const LONG =
  'ツールは使わず、1から70までの整数を1行ずつ、それぞれ15字くらいの説明を付けて順に書いて。';
const TOLD = '追加の指示: 最後の行に「合言葉は紫」と書いて。';

/** 道具か本文が動き始めるまで待つ。 */
async function started(s: Scene, kind: 'tool' | 'text'): Promise<void> {
  await s.until('応答の始まり', () => {
    s.answerAll(true);
    if (s.chat.status !== 'running') return false;
    return kind === 'text'
      ? s.all('text').some((t) => !t.done)
      : s.all('tool').some((t) => t.status === 'running' && t.title.includes('sleep'));
  });
  await new Promise((done) => setTimeout(done, 1_500));
  s.answerAll(true);
}
/** 応答の途中へ伝え、終わりまで待つ。伝えた発言の番号を返す。 */
async function tellWhile(s: Scene, kind: 'tool' | 'text'): Promise<string> {
  s.send(kind === 'tool' ? SLOW : LONG);
  await started(s, kind);
  assert.equal(s.chat.tell(TOLD, 'default'), undefined);
  assert.equal(s.all('user').at(-1)?.delivery, 'sending');
  await s.finish();
  assert.match(s.lastText(), /合言葉は紫/);
  const said = s.all('user').at(-1);
  assert.deepEqual([said?.text, said?.delivery], [TOLD, 'sent']);
  assert.equal(s.chat.queue, undefined);
  return said?.id ?? '';
}
const wasTold = (s: Scene, id: string) =>
  live.wasDelivered({
    cwd: s.cwd,
    ref: s.chat.info.sessionRef ?? '',
    marker: requestMarker(id),
  });

async function askColor(s: Scene, mode: Mode): Promise<void> {
  s.send(
    '利用者に質問するツールがあれば、それで好きな色（赤か青）を1問だけ私に聞いて。答えを受けたら、その色だけを1語で答えて。計画は要らない。',
    mode,
  );
  const item = await s.until('質問', () => {
    if (s.chat.status === 'idle') throw new Error(`質問せずに終わった: ${s.lastText()}`);
    return s.all('question')[0];
  });
  const [question] = item.questions;
  const blue = question?.options.find((o) => o.label.includes('青'))?.label ?? '';
  const answers = { [question?.id ?? '']: [blue] };
  assert.equal(s.chat.answer(item.id, { kind: 'question', answers }), undefined);
  await s.finish();
  assert.match(s.lastText(), /青/);
  assert.equal(s.chat.status, 'idle');
}

async function main(): Promise<void> {
  trustingCodex(COMMANDS.codex, trusted());
  const names = only.split(',');
  // 綴りの違う名前が黙って抜けると、流していない場面に気付けない
  const unknown = names.filter((n) => !Object.keys(scenes).some((name) => name.includes(n)));
  if (unknown.length > 0) throw new Error(`場面が無い: ${unknown.join('、')}`);
  const chosen = Object.entries(scenes).filter(([name]) => names.some((n) => name.includes(n)));
  const results: boolean[] = [];
  const runOne = async ([name, run]: (typeof chosen)[number]): Promise<boolean> => {
    const scene = new Scene(name);
    const started = Date.now();
    try {
      await run(scene);
      console.log(`ok   ${name} (${Date.now() - started}ms)`);
      return true;
    } catch (error) {
      const label = error instanceof Untried ? '無効' : 'FAIL';
      console.log(`${label} ${name} (${Date.now() - started}ms)\n${(error as Error).stack}`);
      return false;
    } finally {
      scene.dispose();
    }
  };
  const work = async (): Promise<void> => {
    for (let next = chosen.shift(); next !== undefined; next = chosen.shift()) {
      results.push(await runOne(next));
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, work));
  const { keep } = await import('./gate/results.mjs');
  console.log(`記録: ${keep(base)}`);
  process.exit(results.length > 0 && results.every(Boolean) ? 0 : 1);
}
void main();
