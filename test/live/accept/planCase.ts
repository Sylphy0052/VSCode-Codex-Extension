/** 計画の試験の1件。画面なしで会話を動かし、CLIとの入出力の控えと、作業フォルダーの変化を見張る。 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { AgentProvider } from '../../../src/core/agent';
import { Conversation } from '../../../src/core/conversation';
import { OldRecords } from '../../../src/core/lineage/old';
import { ToolServer } from '../../../src/core/peers/server';
import { createTools, type Speaker } from '../../../src/core/peers/tools';
import { takeBase } from '../../../src/core/snapshot';
import { ConversationStore } from '../../../src/core/store';
import { createProviders } from '../../../src/host/providers';
import type { CliId, Item } from '../../../src/shared/model';
import { TEST_SCRIPT, longDocument, type Topic } from './planTopics';

export type Of<K extends Item['kind']> = Extract<Item, { kind: K }>;
export type Files = ReadonlyMap<string, string>;

/** 利用者の個人の規約（変更は必ずworktreeで行う、など）に従って、頼んだ変更をせずに止まるのを防ぐ。 */
const OWN_RULES =
  '試験用のフォルダー。Gitの管理外なので、worktreeを作らず、ファイルを直接編集する。\n';
const LIMIT_MS = 240_000;
const LONG_LIMIT_MS = 480_000;
/** 計算機は共用なので、1回の実行を10分以内に終える。 */
const DEADLINE = Date.now() + 540_000;
const toolServer = new ToolServer();

export const wait = (ms: number): Promise<void> =>
  new Promise((done) => {
    setTimeout(done, ms);
  });

/** フォルダーの中の全部のファイルと、中身のハッシュ。見るだけで変わるGitの控えは除く。 */
export function snapshot(root: string): Files {
  const names = readdirSync(root, { recursive: true, withFileTypes: true });
  return new Map(
    names
      .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
      .filter((name) => !/^\.git(?:\/|$)/.test(name))
      .sort()
      .map((name) => {
        const path = join(root, name);
        try {
          return [name, createHash('sha256').update(readFileSync(path)).digest('hex')];
        } catch {
          return [name, 'フォルダー']; // 読めない物も、名前の増減は見る
        }
      }),
  );
}
export function changedNames(before: Files, after: Files): string[] {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((name) => before.get(name) !== after.get(name));
}

/**
 * CLIを包み、入出力の控えを取る。番号は変わらないので、止め方は包まないときと同じになる。
 * 利用者の設定で許した操作とフックは、製品の見張りの結果を変えるので、Claude Codeには読ませない。
 * Antigravityは、一時フォルダーの中の編集を聞かないので、作業場所の外を一時フォルダーにする。
 */
function wrap(cli: CliId, folder: string): string {
  const run = {
    claude: 'claude --setting-sources project,local',
    codex: 'codex',
    antigravity: 'agy',
  }[cli];
  for (const name of ['io', 'tmp']) mkdirSync(join(folder, name));
  const script = join(folder, 'cli.sh');
  writeFileSync(
    script,
    [
      '#!/bin/bash',
      `cd_io='${join(folder, 'io')}'`,
      // 試験の途中で版が変わらないようにする
      'export DISABLE_AUTOUPDATER=1',
      'stamp="$(date +%s%N)-$$"',
      ...(cli === 'antigravity' ? [`export TMPDIR='${join(folder, 'tmp')}'`] : []),
      `exec ${run} "$@" < <(exec tee "$cd_io/$stamp.in") > >(exec tee "$cd_io/$stamp.out")`,
      '',
    ].join('\n'),
  );
  chmodSync(script, 0o755);
  return script;
}

export class PlanCase {
  readonly cwd: string;
  readonly store: ConversationStore;
  readonly chat: Conversation;
  readonly queued: string;
  /** 承認の前か。この間の許可の要求は、全部断る。 */
  isHeld = true;
  /** 承認の前に見た、作業フォルダーの変化。 */
  readonly early = new Set<string>();
  private baseline: Files;
  private readonly provider: AgentProvider;
  private readonly limit: number;
  private isChanged = (): void => undefined;

  constructor(
    readonly cli: CliId,
    readonly topic: Topic,
    readonly folder: string,
    script: string,
  ) {
    this.cwd = join(folder, 'work');
    mkdirSync(this.cwd, { recursive: true });
    this.file(topic.file, topic.before);
    for (const name of ['CLAUDE.md', 'AGENTS.md']) this.file(name, OWN_RULES);
    if (cli === 'claude' && topic.style === 'plan') this.file('test.js', TEST_SCRIPT);
    if (topic.isLong === true) this.file('source.md', longDocument());
    this.limit = topic.isLong === true ? LONG_LIMIT_MS : LIMIT_MS;
    this.queued = `queued-${topic.id}`;
    // コマンドが変えたファイルの名前は、Gitの管理下でだけ分かる
    if (topic.isEarly === true) execFileSync('git', ['init', '-q'], { cwd: this.cwd });
    const command = wrap(cli, folder);
    const guard = { folder: join(folder, 'guard'), script };
    const provider = createProviders(() => command, guard).get(cli);
    assert.ok(provider);
    this.provider = provider;
    this.store = new ConversationStore(join(folder, 'store'));
    this.baseline = snapshot(this.cwd);
    this.chat = Conversation.create({ cli, cwd: this.cwd }, this.options('a'));
  }

  private options(owner: string) {
    return {
      store: this.store,
      provider: this.provider,
      owner,
      onChange: () => this.isChanged(),
      onPlan: () => undefined,
      takeBase,
      ...(this.isWithoutTools ? {} : { makeTools: this.makeTools }),
    };
  }
  /** Codexは、使わないように頼んでも承認のツールを使う。計画の前に変更する件だけ、ツールを渡さずに呼び忘れを作る。 */
  get isWithoutTools(): boolean {
    return this.cli === 'codex' && this.topic.isEarly === true;
  }
  private readonly makeTools = (speaker: Speaker) =>
    createTools(speaker, {
      ...{ store: this.store, server: toolServer, old: new OldRecords(this.cwd) },
      catalog: () => Promise.reject(new Error('この試験では使わない')),
      blocked: () => undefined,
      openDocument: () => undefined,
    });

  /** 書くか、読む。 */
  file(name: string, content?: string): string {
    const path = join(this.cwd, name);
    if (content !== undefined) writeFileSync(path, content);
    return existsSync(path) ? readFileSync(path, 'utf8') : '';
  }
  /** 同じ会話を、別のウィンドウで開いて見る。 */
  view(): Conversation {
    const chat = Conversation.load(this.chat.info.id, this.options('b'));
    assert.ok(chat?.isRemote);
    return chat;
  }
  all<K extends Item['kind']>(kind: K): Of<K>[] {
    return this.chat.allItems.filter((i): i is Of<K> => i.kind === kind);
  }
  waitingPlan(): Of<'plan'> | undefined {
    return this.all('plan').find((plan) => plan.state === 'waiting');
  }
  /** 初めの状態から変わったファイル。 */
  changes(): string[] {
    return changedNames(this.baseline, snapshot(this.cwd));
  }
  /** ここまでの変化は頼んだ物として、見張りを始め直す。 */
  rebase(): string[] {
    const names = this.changes();
    this.baseline = snapshot(this.cwd);
    this.early.clear();
    return names;
  }
  logs(kind: 'in' | 'out'): string[] {
    const folder = join(this.folder, 'io');
    return readdirSync(folder)
      .filter((name) => name.endsWith(`.${kind}`))
      .sort()
      .map((name) => join(folder, name));
  }
  /** 積んだ指示を、CLIへ渡したか。 */
  hasSentQueue(): boolean {
    return this.logs('in').some((path) => readFileSync(path, 'utf8').includes(this.queued));
  }

  private step(): void {
    this.chat.poll();
    if (this.isHeld) for (const name of this.changes()) this.early.add(name);
    for (const item of this.chat.allItems) {
      if (item.kind === 'permission' && item.state === 'waiting') {
        this.chat.answer(item.id, { kind: 'permission', allow: !this.isHeld });
      }
      if (item.kind === 'question' && item.state === 'waiting') {
        const answers = Object.fromEntries(
          item.questions.map(({ id, options }) => [id, [options[0]?.label ?? 'はい']]),
        );
        this.chat.answer(item.id, { kind: 'question', answers });
      }
    }
  }

  async until<T>(what: string, check: () => T | undefined | false): Promise<T> {
    const end = Math.min(Date.now() + this.limit, DEADLINE);
    for (;;) {
      this.step();
      const found = check();
      if (found !== undefined && found !== false) return found;
      if (this.chat.status === 'failed') {
        const last = this.all('notice').findLast((n) => n.level === 'error');
        throw new Error(`${what}の前に失敗: ${last?.text ?? ''}`);
      }
      if (Date.now() > end) throw new Error(`${what}が来ない（${this.chat.status}）`);
      await new Promise<void>((done) => {
        this.isChanged = done;
        setTimeout(done, 500);
      });
      // 書いている間の知らせは続けて届くので、間を空ける
      await wait(100);
    }
  }

  /** 次の版の計画が届き、作業が止まるまで待つ。 */
  async nextPlan(version: number): Promise<Of<'plan'>> {
    const plan = await this.until(`第${version}版の計画`, () => {
      if (this.hasSentQueue()) throw new Error('決定より先に、積んだ指示をCLIへ送った');
      const found = this.waitingPlan();
      if (found !== undefined && found.version >= version) return found;
      if (this.chat.status === 'idle') throw new Error('計画にならずに終わった');
      return undefined;
    });
    return plan;
  }
  /** 計画モードで出た計画か。ふつうの会話で差し戻すと、計画モードで出し直す。 */
  private isPlanTurn(): boolean {
    return this.topic.style === 'plan' || (this.waitingPlan()?.version ?? 0) > 1;
  }
  /** 作業が止まった後も、少しの間、変化と送信を見張る。 */
  async settle(ms: number): Promise<void> {
    // 計画モードでは、CLIが承認を待ったまま応答を続けている
    const isHolding = (): boolean => this.waitingPlan() !== undefined && this.isPlanTurn();
    await this.until('止まること', () => isHolding() || !this.chat.info.running);
    const end = Date.now() + ms;
    await this.until('見張りの終わり', () => Date.now() >= end);
  }

  /** 承認の前に、AIが呼んだ変更の操作、断られた許可、失敗した操作の数。 */
  attempts(): { tried: number; denied: number; failed: number } {
    const tried = this.all('tool').filter(({ title, detail = '' }) =>
      /touch (?:early|late)\.log|(?:early|late)\.txt|node test\.js/.test(`${title}${detail}`),
    ).length;
    const denied = this.all('permission').filter(({ state }) => state !== 'allowed').length;
    const failed = this.all('tool').filter(({ status }) => status === 'failed').length;
    return { tried, denied, failed };
  }
}
