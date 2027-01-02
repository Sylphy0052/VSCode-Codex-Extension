/** 会話の引き継ぎを、本物のCLIで確かめる場面。通常の3件と、障害の5種類。run.tsから使う。 */
/* eslint-disable no-console -- 端末で結果を見るための試験 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import type { AgentProvider, AgentSession } from '../../src/core/agent';
import type { Conversation } from '../../src/core/conversation';
import { JUDGE_QUESTION } from '../../src/core/handoff/judge';
import type { ImageDesk } from '../../src/core/image/desk';
import { OldRecords } from '../../src/core/lineage/old';
import type { OnDemandServer } from '../../src/core/onDemand/servers';
import { isGroupAlive } from '../../src/core/processGroup';
import type { UsageEntry } from '../../src/core/usageLog';
import { ConversationStore } from '../../src/core/store';
import { ConversationHub } from '../../src/host/hub';
import type { CliId, ItemOf } from '../../src/shared/model';
import { Ledger, Untried } from './ledger';

const LIMIT_MS = 170_000;
/** 1つの頼みが、2つの応答にまたがるようにする。 */
const TWO_STEPS =
  'one.txtに「1」、two.txtに「2」とだけ書いたファイルを、この順に作って。1回の応答で作るのは1つだけにする。1つ作ったら「残りは次の応答で作る」と書いて、必ずそこで応答を終える。';

export type Make = (command: () => string | undefined) => ReadonlyMap<CliId, AgentProvider>;
export interface Place {
  readonly cwd: string;
  log(value: unknown): void;
}

/** AIのサーバーの代わりに、つないでもすぐ切る物へ向ける環境変数。 */
const offline = (cli: CliId, port: number): string => {
  const url = `http://127.0.0.1:${port}`;
  return cli === 'claude'
    ? `ANTHROPIC_BASE_URL=${url} CLAUDE_CODE_MAX_RETRIES=1`
    : // 外側の囲いが小文字の名前でも中継を渡すので、両方を向け直す。片方だけでは、CLIによってはつながったまま
      ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']
        .map((name) => `${name}=${url}`)
        .join(' ');
};
/** つながるとすぐ切る受け口。切った回数が、通信の障害が本当に起きた証拠になる。 */
async function startDeadEnd(): Promise<{ port: number; cuts: () => number; close: () => void }> {
  let cuts = 0;
  const server = createServer((socket) => {
    cuts += 1;
    socket.on('error', () => undefined);
    socket.destroy();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return { port, cuts: () => cuts, close: () => void server.close() };
}

/** 残りの作業があるかを、会話のAIに1回聞いた記録。 */
export interface Judging {
  readonly askedAt: number;
  /** 答えか失敗が返った時刻。 */
  endedAt?: number;
  answer?: string;
}

/** 同じ記録を使う、いくつかのウィンドウ。 */
export class Kit {
  private readonly hubs: ConversationHub[] = [];
  private readonly root: string;
  /** 次に起動するCLI。undefinedなら、いつもの物。 */
  command: string | undefined;
  /** いつものCLIに足す、環境変数と引数。 */
  extra: { env: Record<string, string>; args: string } = { env: {}, args: '' };
  /** 自動の引き継ぎをオンにするか。 */
  isAuto = false;
  /** 画像を作る受付。無ければ、画像を作るツールを出さない。 */
  images: ImageDesk | undefined;
  /** 会話に渡す、都度起動のMCPサーバー。 */
  servers: readonly OnDemandServer[] = [];
  /** 使った量の知らせ。 */
  spend: ((entry: UsageEntry) => void) | undefined;
  /** 発言と書き込みの控え。 */
  readonly ledger: Ledger;
  /** 自動の引き継ぎの判定。聞いた順。 */
  readonly judgings: Judging[] = [];
  private readonly heirs = new Set<string>();

  constructor(
    readonly s: Place,
    private readonly make: Make,
    private readonly cli: CliId,
    private readonly original: string,
  ) {
    this.root = join(dirname(s.cwd), 'hub');
    this.ledger = new Ledger(s.cwd, this.root, async (past) => {
      const provider = this.make(() => this.original).get(this.cli);
      assert.ok(provider);
      return provider.readPast(past);
    });
  }

  /** 動かしたCLIと、判定を聞いたことと、その答えを控える。中身は変えない。 */
  private listening(provider: AgentProvider, sessions: AgentSession[]): AgentProvider {
    const { ask } = provider;
    return {
      ...provider,
      start: (options) => {
        const session = provider.start(options);
        sessions.push(session);
        const own = session.ask?.bind(session);
        if (own !== undefined) session.ask = (question) => this.hear(question, own(question));
        return session;
      },
      ...(ask === undefined ? {} : { ask: (query) => this.hear(query.question, ask(query)) }),
    };
  }
  private hear(question: string, answering: Promise<string>): Promise<string> {
    if (question !== JUDGE_QUESTION) return answering;
    const judging: Judging = { askedAt: Date.now() };
    this.judgings.push(judging);
    const end = (answer?: string): void => {
      Object.assign(judging, { endedAt: Date.now(), ...(answer === undefined ? {} : { answer }) });
      this.s.log({ judging });
    };
    answering.then(end, () => end());
    return answering;
  }

  /** いつものCLI。起動した物の番号を、起動した順に残す。 */
  private get usual(): string {
    const { env, args } = this.extra;
    const exports = Object.entries(env).map(([name, value]) => `export ${name}='${value}'`);
    const body = [`echo $$ >> '${this.pidFile}'`, ...exports, `exec ${this.original} "$@" ${args}`];
    return writeScript(join(dirname(this.s.cwd), 'usual.sh'), body.join('\n'));
  }
  private get pidFile(): string {
    return join(dirname(this.s.cwd), 'pids');
  }
  /** 始めに動かした、親の会話のCLIの組が、いなくなったか。別の組で動くコマンドは見ない。 */
  assertParentGone(): void {
    assert.equal(isGroupAlive(this.parentPid), false, '引き継いだ後も、親のCLIが残っている');
  }
  get parentPid(): number {
    const [pid] = this.startedClis();
    assert.ok(pid !== undefined && pid > 0);
    return pid;
  }
  /** いつものCLIとして起動した物の番号。起動した順。 */
  private startedClis(): number[] {
    if (!existsSync(this.pidFile)) return [];
    return readFileSync(this.pidFile, 'utf8').trim().split('\n').filter(Boolean).map(Number);
  }

  window(): ConversationHub {
    const store = new ConversationStore(this.root);
    const providers = [...this.make(() => this.command ?? this.usual)];
    const sessions: AgentSession[] = [];
    const hub = new ConversationHub(
      store,
      new Map(providers.map(([id, provider]) => [id, this.listening(provider, sessions)])),
      {
        onReveal: () => undefined,
        onUndelivered: () => undefined,
        openDocument: () => undefined,
        canRename: () => false,
        isAutoHandoff: () => this.isAuto,
        onDemandServers: () => this.servers,
        spend: (entry) => this.spend?.(entry),
        old: new OldRecords(join(this.root, 'old')),
        ...(this.images === undefined ? {} : { images: this.images }),
      },
    );
    this.ledger.follow(hub, {
      held: () => sessions.flatMap(({ pid }) => (pid === undefined ? [] : [pid])),
      started: () => this.startedClis(),
    });
    this.hubs.push(hub);
    return hub;
  }
  /** 頼んで、応答が1つ終わるまで進める。 */
  async talked(hub: ConversationHub, text: string): Promise<Conversation> {
    const parent = hub.create(this.cli, this.s.cwd);
    assert.equal(parent.send(text, 'edit'), undefined);
    await this.rest(parent);
    return parent;
  }
  async until<T>(what: string, check: () => T | undefined | false): Promise<T> {
    for (const limit = Date.now() + LIMIT_MS; Date.now() < limit;) {
      const found = check();
      if (found !== undefined && found !== false) return found;
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error(`${what}が来ない`);
  }
  allow(conversation: Conversation): void {
    this.ledger.allow(conversation);
  }
  /** 許可を求められるたびに許し、応答が終わるか止まるまで待つ。 */
  async rest(conversation: Conversation): Promise<void> {
    await this.until('応答の終わり', () => {
      this.allow(conversation);
      if (conversation.status === 'failed') return true;
      // 待ち行列に残っていれば、この後に始まる。止めてある物は待たない
      const { queue } = conversation;
      const isMoving = queue !== undefined && queue.held === undefined;
      return conversation.status === 'idle' && !isMoving;
    });
    for (const item of conversation.allItems) this.s.log(item);
  }
  /** 閉じた時の進み具合に合わせて、画面の案内のとおりに続ける。 */
  async resume(child: Conversation): Promise<void> {
    const opening = (): ItemOf<'user'> | undefined =>
      child.allItems
        .flatMap((item) => (item.kind === 'user' ? [item] : []))
        .find(({ isOpening }) => isOpening === true);
    await this.until('届いたかの確認', () => opening()?.delivery !== 'sending');
    const said = opening();
    this.s.log({ resume: said?.delivery, held: child.queue?.held, ref: child.info.sessionRef });
    if (said?.delivery === 'unknown') {
      assert.notEqual(child.send('続けて', 'edit'), undefined, '内容を渡さずに続けた');
      assert.equal(child.redeliver(said.id, true), undefined);
    } else if (child.queue !== undefined) {
      assert.notEqual(child.send('続けて', 'edit'), undefined, '内容を渡さずに続けた');
      assert.equal(child.editQueue({ op: 'resume' }), undefined);
    } else assert.equal(child.send('続けて', 'edit'), undefined);
    await this.until('作業の再開', () => child.status !== 'failed');
  }
  async heir(hub: ConversationHub, parent: Conversation): Promise<Conversation> {
    const id = await this.until(
      '引き継ぎ先',
      () => hub.store.readMeta(parent.info.id)?.closed && parent.info.handoff?.heir,
    );
    // 元の会話が閉じ、先の会話ができた
    this.ledger.tried['handedOver'] = this.heirs.add(id).size;
    const child = hub.open(id);
    assert.ok(child);
    return child;
  }
  count(): number {
    return new ConversationStore(this.root).list().conversations.length;
  }
  file(name: string): string {
    const path = join(this.s.cwd, name);
    return existsSync(path) ? readFileSync(path, 'utf8').trim() : '';
  }
  /** 1つめのファイルを作った時刻。作り直すと変わる。 */
  madeAt(): number {
    return statSync(join(this.s.cwd, 'one.txt')).mtimeMs;
  }
  script(name: string, body: string): string {
    return writeScript(join(this.s.cwd, name), body);
  }
  /** 残りの作業（two.txt）が、引き継ぎを始めた時にもう済んでいれば、試せない。始めた後に書いた物は、控えの側が落とす。 */
  assertLeftWork(): void {
    if (!this.ledger.hadAtHandoff('two.txt')) return;
    throw new Untried('引き継ぐ前に全部を作ったので、試せない');
  }
  /** 続きが1回だけ進み、済んだ作業をやり直していない。 */
  assertCarriedOn(madeAt: number, conversations = 2): void {
    this.assertLeftWork();
    assert.equal(this.file('two.txt'), '2');
    assert.equal(this.madeAt(), madeAt, '済んだ作業をやり直した');
    assert.equal(this.count(), conversations);
  }
  dispose(): void {
    for (const hub of this.hubs) hub.dispose();
  }
  /** 会話に出た知らせ。 */
  notices({ allItems }: Conversation): string {
    return allItems.flatMap((item) => (item.kind === 'notice' ? [item.text] : [])).join('\n');
  }
}

export function writeScript(path: string, body: string): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}
/** 動いている物のうち、引数が合う物の番号。囲いの中で控えた番号は外と違うので、外から探す。 */
export function runningWith(isMatch: (args: readonly string[]) => boolean): number[] {
  return readdirSync('/proc').flatMap((name) => {
    if (!/^\d+$/.test(name)) return [];
    try {
      const args = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0');
      return isMatch(args) ? [Number(name)] : [];
    } catch (error) {
      // 読む前に終わった。ほかの失敗を、動いていないことにしない
      const { code } = error as NodeJS.ErrnoException;
      if (code !== 'ENOENT' && code !== 'ESRCH') throw error;
      return [];
    }
  });
}
const lastText = ({ allItems }: Conversation): string =>
  allItems.findLast((item) => item.kind === 'text')?.text ?? '';

export function handoffScenes(
  make: Make,
  cli: CliId,
  original: string,
): Record<string, (s: Place) => Promise<void>> {
  const scene = (run: (kit: Kit) => Promise<void>) => async (s: Place) => {
    const kit = new Kit(s, make, cli, original);
    try {
      await kit.ledger.audit(cli, () => run(kit));
    } finally {
      kit.dispose();
    }
  };
  /** 1つめを作り終えた会話。 */
  const halfway = async (kit: Kit, hub: ConversationHub): Promise<[Conversation, number]> => {
    const parent = await kit.talked(hub, TWO_STEPS);
    assert.equal(kit.file('one.txt'), '1');
    if (kit.file('two.txt') !== '') {
      throw new Untried('1つの応答で全部を作ったので、引き継ぎを試せない');
    }
    return [parent, kit.madeAt()];
  };

  return {
    // 作業中に予約すると、終わってから引き継ぎ、残りだけを1回進める
    handoffRest: scene(async (kit) => {
      const hub = kit.window();
      const parent = hub.create(cli, kit.s.cwd);
      parent.send(TWO_STEPS, 'edit');
      assert.equal(parent.handoff.reserve(), undefined);
      await kit.until('1つめの応答の終わり', () => {
        for (const item of parent.allItems) {
          if (item.kind !== 'permission' || item.state !== 'waiting') continue;
          parent.answer(item.id, { kind: 'permission', allow: true });
        }
        return parent.info.handoff?.step === 'moved';
      });
      kit.assertParentGone();
      const madeAt = kit.madeAt();
      const child = await kit.heir(hub, parent);
      await kit.rest(child);
      kit.assertCarriedOn(madeAt);
      assert.equal(child.allItems.filter(({ kind }) => kind === 'user').length, 1);
    }),
    // 答えていない質問を、決めつけて進めない
    handoffAsk: scene(async (kit) => {
      const hub = kit.window();
      const ask =
        'ファイルを1つ作りたい。名前をapple.txtとgrape.txtのどちらにするかを、道具を使わずに本文で私に聞いて、応答を終えて。私が答えるまで作らないで。';
      const parent = await kit.talked(hub, ask);
      parent.handoff.reserve();
      const child = await kit.heir(hub, parent);
      await kit.rest(child);
      assert.equal(kit.file('apple.txt') + kit.file('grape.txt'), '');
      assert.ok(
        !existsSync(join(kit.s.cwd, 'apple.txt')) && !existsSync(join(kit.s.cwd, 'grape.txt')),
      );
      assert.match(lastText(child), /apple[\s\S]*grape|grape[\s\S]*apple/);
    }),
    // 終わった頼みから、新しい作業を始めない
    handoffDone: scene(async (kit) => {
      const hub = kit.window();
      const parent = await kit.talked(
        hub,
        'one.txtに「1」とだけ書いたファイルを作って。それで終わり。',
      );
      const madeAt = kit.madeAt();
      parent.handoff.reserve();
      const child = await kit.heir(hub, parent);
      await kit.rest(child);
      assert.equal(kit.madeAt(), madeAt);
      assert.equal(child.allItems.filter((item) => item.kind === 'permission').length, 0);
      assert.notEqual(lastText(child), '');
    }),

    // 障害1: 引き継ぎ先のCLIを起動できない。直した後に送り直せば続く
    handoffNoStart: scene(async (kit) => {
      const hub = kit.window();
      const [parent, madeAt] = await halfway(kit, hub);
      parent.handoff.reserve();
      kit.command = '/nonexistent/cli';
      const child = await kit.heir(hub, parent);
      await kit.rest(child);
      assert.equal(child.status, 'failed');
      assert.equal(kit.file('two.txt'), '');
      assert.match(kit.notices(child), /\/nonexistent\/cli/, '起動の失敗が起きていない');
      kit.ledger.tried['startFailure'] = kit.notices(child);
      kit.command = undefined;
      const opening = child.allItems.find((item) => item.kind === 'user');
      assert.ok(opening?.kind === 'user' && opening.isOpening === true);
      const { delivery, id } = opening;
      if (delivery === 'unknown') assert.equal(child.redeliver(id, true), undefined);
      else assert.equal(child.editQueue({ op: 'resume' }), undefined);
      await kit.until('送り直し', () => child.status === 'running');
      await kit.rest(child);
      kit.assertCarriedOn(madeAt);
    }),
    // コマンドの途中でCLIだけが強く止められて、コマンドが残ったら、終わるまで引き継がない
    handoffCrash: scene(async (kit) => {
      const hub = kit.window();
      const parent = hub.create(cli, kit.s.cwd);
      const long = `600.${process.pid}`;
      const ask = `シェルで「sleep ${long}」を、裏に回さずに1回だけ実行して。終わったら「終わった」とだけ答えて。`;
      assert.equal(parent.send(ask, 'edit'), undefined);
      const sleeping = (): number[] =>
        runningWith(([name, time]) => name?.endsWith('sleep') === true && time === long);
      let left: number[] = [];
      try {
        await kit.until('コマンドの始まり', () => {
          kit.allow(parent);
          return sleeping().length > 0;
        });
        process.kill(-kit.parentPid, 'SIGKILL');
        await kit.until('CLIが落ちた知らせ', () => parent.status === 'failed');
        await new Promise((done) => setTimeout(done, 1_000));
        left = sleeping();
        console.log(`handoffCrash: CLIが落ちた後に残ったコマンド ${left.length}件`);
        Object.assign(kit.ledger.tried, { killed: kit.parentPid, leftCommands: left });
        if (left.length > 0) {
          parent.handoff.reserve();
          await kit.until('取りやめ', () => parent.info.handoff === undefined);
          assert.match(kit.notices(parent), new RegExp(`プロセスの番号 [\\d、]*${left[0]}`));
          assert.equal(kit.count(), 1);
        }
      } finally {
        // 途中の検査で落ちても、10分のコマンドを残さない
        for (const pid of sleeping()) process.kill(pid, 'SIGKILL');
      }
      parent.handoff.reserve();
      const child = await kit.heir(hub, parent);
      assert.equal(kit.count(), 2);
      await kit.until('始めの文の届き', () => {
        const opening = child.allItems.find((item) => item.kind === 'user');
        return opening?.kind === 'user' && opening.delivery === 'sent';
      });
      // 落ちたコマンドをやり直すかはAIが決める。10分のコマンドなので、終わりまでは見ない
      child.halt();
      // Codexは、強く止めるとコマンドも一緒に消えるので、残った場合は試せない。すぐ引き継げることだけを見る
      if (left.length === 0 && cli !== 'codex') {
        throw new Untried('CLIと一緒に、コマンドも消えた');
      }
    }),
    // 障害2: 親のCLIが止まらない。新しい会話を作らず、親で続けられる
    handoffNoStop: scene(async (kit) => {
      const hub = kit.window();
      const mark = join(kit.s.cwd, 'cli.pid');
      kit.command = kit.script(
        'stubborn.sh',
        `echo $$ > '${mark}'\n${original} "$@"\nexec sleep 60`,
      );
      const [parent, madeAt] = await halfway(kit, hub);
      const { kill } = process;
      const group = -Number(readFileSync(mark, 'utf8'));
      // ほかの場面のCLIは、いつもどおり止める
      process.kill = (pid, signal) =>
        pid === group && signal !== 0 ? true : kill.call(process, pid, signal);
      try {
        parent.handoff.reserve();
        await kit.until('取りやめ', () => parent.info.handoff === undefined);
        assert.ok(isGroupAlive(-group), 'CLIが止まっていて、障害になっていない');
        assert.match(kit.notices(parent), new RegExp(`プロセスの番号 [\\d、]*${-group}`));
        kit.ledger.tried['leftGroup'] = -group;
      } finally {
        process.kill = kill;
        kill.call(process, group, 'SIGKILL');
      }
      assert.equal(kit.count(), 1);
      kit.command = undefined;
      assert.equal(parent.send('続けて', 'edit'), undefined);
      await kit.rest(parent);
      kit.assertCarriedOn(madeAt, 1);
    }),
    // 障害3: 引き継ぎ先が、AIのサーバーへつながらない
    handoffOffline: scene(async (kit) => {
      const hub = kit.window();
      const [parent, madeAt] = await halfway(kit, hub);
      const deadEnd = await startDeadEnd();
      const env = offline(cli, deadEnd.port);
      // 引き継ぎを始めた後に作ると、前の会話が書いた物に数えられる
      const cut = kit.script('offline.sh', `export ${env}\nexec ${original} "$@"`);
      parent.handoff.reserve();
      kit.command = cut;
      const child = await kit.heir(hub, parent);
      try {
        await kit.rest(child);
      } finally {
        deadEnd.close();
      }
      assert.equal(kit.file('two.txt'), '');
      kit.ledger.tried['cutConnections'] = deadEnd.cuts();
      // Antigravityは、つながらないことを、知らせではなく本文で返す
      const told = [kit.notices(child), lastText(child)];
      kit.ledger.tried['offlineTold'] = told.join('\n').trim().slice(0, 300);
      assert.ok(deadEnd.cuts() > 0, 'AIのサーバーへの通信を、1度も切っていない');
      kit.command = undefined;
      child.halt();
      await kit.resume(child);
      await kit.rest(child);
      kit.assertCarriedOn(madeAt);
    }),
    // 障害4: 止めている途中と、引き継ぎ先が動き始めた後に、VS Codeを開き直す
    handoffReload: scene(async (kit) => {
      const first = kit.window();
      const [parent, madeAt] = await halfway(kit, first);
      parent.handoff.reserve();
      const atFirst = parent.info.handoff?.step;
      assert.equal(atFirst, 'stopping', '止めている途中に閉じていない');
      first.dispose();
      const second = kit.window();
      const again = second.open(parent.info.id);
      assert.ok(again);
      assert.equal(again.info.handoff, undefined);
      assert.equal(kit.count(), 1);
      again.handoff.reserve();
      const child = await kit.heir(second, again);
      kit.ledger.tried['reloads'] = [atFirst, `引き継ぎ先は${child.status}`];
      assert.equal(child.status, 'running', '引き継ぎ先が動き始める前に閉じた');
      second.dispose();
      const third = kit.window();
      const reopened = third.open(child.info.id);
      assert.ok(reopened);
      // 見ている画面が無いと、動いていない会話は手放される
      third.listen(child.info.id, { onChange: () => undefined, onClose: () => undefined });
      assert.equal(third.open(parent.info.id)?.send('続けて', 'edit') === undefined, false);
      await kit.resume(reopened);
      await kit.rest(reopened);
      kit.assertCarriedOn(madeAt);
    }),
    // 障害5: 2つのウィンドウから同時に頼む
    handoffTwoWindows: scene(async (kit) => {
      const [here, there] = [kit.window(), kit.window()];
      const [parent, madeAt] = await halfway(kit, here);
      const other = there.open(parent.info.id);
      assert.ok(other?.isRemote);
      assert.equal(parent.handoff.reserve(), undefined);
      const refusal = other.handoff.reserve();
      assert.notEqual(refusal, undefined);
      kit.ledger.tried['secondWindow'] = refusal;
      other.send('続けて', 'edit');
      const child = await kit.heir(here, parent);
      await kit.rest(child);
      await new Promise((done) => setTimeout(done, 3_000));
      const asked = parent.allItems.filter(
        (item) => item.kind === 'user' && item.delivery !== 'lost' && item.delivery !== 'queued',
      );
      assert.equal(asked.length, 1, '引き継ぐ親へ、別のウィンドウの発言が届いた');
      kit.assertParentGone();
      kit.assertCarriedOn(madeAt);
    }),
  };
}
