/** 実機確認だけで使う入口。CLIの代わりに、決まった応答を返す。製品のビルドには入らない。 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { env } from 'node:process';
import type * as vscode from 'vscode';
import type { AgentProvider, AgentSession, AgentStart } from '../../../src/core/agent';
import type { ImageFile } from '../../../src/core/images';
import { takeBase } from '../../../src/core/snapshot';
import type { Choice } from '../../../src/shared/model';
import { startApp } from '../../../src/host/app';

/** 「CLIの管理」に見せる、偽のCLIを置いたフォルダー。 */
const CLIS = env['AS_CLIS'] ?? '/no/such/clis';
const OUTSIDE = env['AS_OUTSIDE'] ?? 'http://127.0.0.1:9';
/** 外へつながろうとする本文。 */
const LEAK = `<img src="${OUTSIDE}/img"><script>fetch("${OUTSIDE}/script");parent.postMessage({type:"answer"},"*")</script><meta http-equiv="refresh" content="0;url=${OUTSIDE}/move">`;
/** 下位のエージェントからの許可の要求の番号。 */
const AGENT_ASK = 'ask-agent';
const planText = (step: string): string => `# 検索を速くする

## 結論
索引を1回だけ作り、差分だけを更新する。

## 前の版から変えた所
${step === '測る' ? '初めの版' : '測る枚数を書いた'}

## 進め方
1. \`src/index.ts\`に索引を足す
2. ${step}

## 採らなかった案
毎回すべてを読む。遅いまま変わらない。

## リスク
索引が古くなる。${LEAK}
![図](${OUTSIDE}/markdown) [資料](${OUTSIDE}/link)

## 決めてほしいこと
- 索引の置き場。推奨はキャッシュのフォルダー
`;

/** 「いま」に出す、表のある説明。 */
const EXPLANATION = `索引の置き場を決めないと次へ進めない。3つを同じ条件で比べた。

| 置き場 | 検索 | 更新 | 壊れたとき |
| --- | --- | --- | --- |
| ファイル | 0.3秒 | 差分だけ | 作り直す |
| SQLite | 0.1秒 | 差分だけ | 作り直す。部品が1つ増える |
| メモリ | 0.05秒 | 起動のたび | 起動に9秒かかる |

[資料](${OUTSIDE}/link)も読んだ。`;
/** 60行のコマンド。30行目は空で、31行目は折り返す。 */
const LONG_COMMAND = Array.from({ length: 60 }, (_, at) => {
  if (at === 29) return '';
  const part = `node scripts/build-index.mjs --part ${at + 1}`;
  return at === 30 ? `${part} ${'--exclude node_modules '.repeat(12)}` : part;
}).join('\n');

/** 別の会話への送信の許可の番号。 */
const SPEAK_ASK = 'ask-speak';
/** ファイルの変更の許可の番号。 */
const EDIT_ASK = 'ask-edit';
const edited = (cwd: string, name: string): string =>
  readFileSync(join(cwd, name), 'utf8')
    .replace('line 2\n', 'two\n')
    .replace('line 18\n', 'eighteen\n');
const editsOf = (cwd: string) =>
  [
    { name: 'src/search.ts', content: edited(cwd, 'src/search.ts') },
    { name: 'src/new.ts', content: 'export {};\n' },
    { name: 'logo.bin', content: 'text\n' },
  ].map(({ name, content }) => {
    const change = { kind: 'write' as const, content };
    return { path: join(cwd, name), content, change };
  });

class ReplaySession implements AgentSession {
  /** まだ送っていない伝言。 */
  private letters: Record<string, unknown>[] = [];
  /** 会話の番号。どの会話が受け取ったかを、記録から見分ける。 */
  private readonly ref: string;

  constructor(private readonly options: AgentStart) {
    this.ref = options.resume ?? `replay-${randomUUID()}`;
    options.onSession(this.ref);
  }

  freeze(): void {
    this.record({ freeze: true });
    setTimeout(() => this.options.emit({ type: 'end', interrupted: true }), 0);
  }

  send(text: string, mode: string, choice?: Choice, images: ImageFile[] = []): void {
    const isLetter = text.startsWith('別の会話（');
    // CLIへ渡したが、CLIが受け取る前に消える場面を作る
    if (isLetter && this.has('lose')) return;
    this.record({ send: text, mode, choice, images });
    const { emit } = this.options;
    const { model = 'opus', effort } = choice ?? {};
    emit({ type: 'profile', permission: mode, model: `claude-${model}`, effort });
    if (isLetter) {
      // 読んだが、何も返さないうちに落ちる場面を作る
      if (text.includes('反応の無い伝言')) return;
      emit({ type: 'text', id: 'm', text: '伝言を読みました。', part: 'full' });
      emit({ type: 'end', interrupted: false });
    } else if (text.startsWith('伝言')) {
      void this.speakToAll(text.split('\n')[0] ?? '');
    } else if (text.startsWith('宛先「')) {
      void this.speakTo(text);
    } else if (text.startsWith('会話の一覧')) {
      void this.listSessions();
    } else if (mode === 'plan') {
      emit({ type: 'plan', requestId: 'plan-1', markdown: this.firstPlan() });
    } else if (text.includes('200個の編集')) {
      const { cwd } = this.options;
      for (let at = 0; at < 200; at += 1) {
        writeFileSync(join(cwd, `src/${at}.ts`), at < 100 ? edited(cwd, `src/${at}.ts`) : 'new\n');
      }
      emit({ type: 'text', id: 'm', text: '200個を変えました。', part: 'full' });
      emit({ type: 'end', interrupted: false });
    } else if (text.includes('長い説明の許可')) {
      this.explain();
      emit({ type: 'tool', id: 't', title: 'Bash', status: 'running' });
      emit({ type: 'permission', requestId: 'ask-1', title: 'Bash', detail: LONG_COMMAND });
    } else if (text.includes('2つの質問')) {
      this.explain();
      const options = [
        { label: 'ファイルに置く', description: '部品を足さずに作れる。検索は0.3秒' },
        { label: 'SQLiteに置く', description: '検索は0.1秒。OSごとの部品を配る' },
        { label: 'メモリに置く', description: '検索は0.05秒。起動のたびに9秒かかる' },
      ];
      const questions = ['索引をどこに置くか', '古い索引をどこに残すか'].map((each, at) => {
        return { id: `q${at}`, text: each, options, multiple: false };
      });
      emit({ type: 'question', requestId: 'ask-question', questions });
    } else if (text.includes('止まる作業')) {
      emit({ type: 'text', id: 'm', text: '索引の作成まで終わった。', part: 'full' });
      emit({ type: 'failure', message: '利用の上限に達した。15:00に解ける', fatal: true });
    } else if (text.includes('編集')) {
      const edits = editsOf(this.options.cwd);
      const detail = edits.map(({ path }) => path).join('\n');
      emit({ type: 'permission', requestId: EDIT_ASK, title: 'Edit', detail, edits });
    } else if (text.includes('許可')) {
      const reason = { reason: '作業場所の外に書く', reasonType: 'workingDir' };
      const ask = (): void =>
        emit({
          type: 'permission',
          requestId: 'ask-1',
          title: 'Bash',
          detail: 'npm test',
          ...reason,
        });
      if (text.includes('後で')) this.whenFinished(ask);
      else ask();
    } else if (text.includes('質問が要る作業')) {
      const options = [{ label: 'キャッシュ' }, { label: '作業場' }];
      const question = { id: 'place', text: '索引の置き場は?', options, multiple: false };
      emit({ type: 'question', requestId: 'ask-question', questions: [question] });
    } else if (text.includes('エージェント')) {
      const agent = '索引の調査';
      const task = '索引に入れるファイルの数を数える';
      emit({ type: 'agent', id: 'a', name: agent, status: 'running', task });
      const detail = 'find . -type f';
      emit({ type: 'permission', requestId: AGENT_ASK, title: 'Bash', detail, agent });
    } else if (text.includes('反応の無い作業')) {
      // 受け取ったが、何も返さないうちに落ちる場面を作る
    } else if (text.includes('長い作業')) {
      emit({ type: 'tool', id: 't', title: 'npm test', status: 'running' });
    } else if (text.includes('後で終わる作業')) {
      this.whenFinished(() => {
        emit({ type: 'text', id: 'm', text: '後から終わりました。', part: 'full' });
        emit({ type: 'end', interrupted: false });
      });
    } else if (text.includes('への指摘')) {
      // 資料を直して、同じファイルへ書き直す
      const file = join(this.options.cwd, 'report.html');
      writeFileSync(file, readFileSync(file, 'utf8').replaceAll('第1稿', '第2稿'));
      emit({ type: 'text', id: 'm', text: '直しました。', part: 'full' });
      emit({ type: 'end', interrupted: false });
    } else if (text.includes('画像を作る')) {
      // 入れ物の大きさより大きな、横長の画像
      const path = join(this.options.cwd, 'made.png');
      emit({ type: 'tool', id: 'g', title: '画像の生成', detail: '赤い四角', status: 'done' });
      emit({ type: 'image', id: 'i', source: { path }, title: '赤い四角' });
      emit({ type: 'text', id: 'm', text: '画像を作りました。', part: 'full' });
      emit({ type: 'end', interrupted: false });
    } else if (text.includes('資料')) {
      emit({ type: 'text', id: 'm', text: '`report.html` に書きました。', part: 'full' });
      emit({ type: 'end', interrupted: false });
    } else {
      emit({ type: 'text', id: 'm', text: '始めます。**索引**を作ります。', part: 'full' });
      emit({ type: 'end', interrupted: false });
    }
  }

  private explain(): void {
    this.options.emit({ type: 'text', id: 'why', text: EXPLANATION, part: 'full' });
  }
  private async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const params = { name, arguments: args };
    const answer = await this.options.tools?.handle({ id: 1, method: 'tools/call', params });
    const { content } = answer?.['result'] as { content: { text: string }[] };
    return content[0]?.text ?? '';
  }
  private async sessions(): Promise<{ to: string; title: string; isYou: boolean }[]> {
    return JSON.parse(await this.callTool('list_sessions', {})) as Awaited<
      ReturnType<ReplaySession['sessions']>
    >;
  }
  /** 会話の一覧のツールが返した物を、そのまま記録に残す。 */
  private async listSessions(): Promise<void> {
    this.record({ listed: await this.sessions() });
    this.options.emit({ type: 'text', id: 'm', text: '一覧を読みました。', part: 'full' });
    this.options.emit({ type: 'end', interrupted: false });
  }
  /** `宛先「題」本文` の形で頼まれた、1つの会話だけへ送る。 */
  private async speakTo(request: string): Promise<void> {
    const [, title, body = ''] = /^宛先「(.+?)」(.*)/.exec(request) ?? [];
    const found = (await this.sessions()).filter((each) => !each.isYou && each.title === title);
    this.letters = found.map(({ to }) => ({ to, body, expectReply: false }));
    if (found.length !== 1) this.record({ spoke: `宛先が${found.length}件: ${title ?? ''}` });
    await this.speakNext();
  }
  /** 開いているほかの会話へ、題の順に1通ずつ送る。 */
  private async speakToAll(body: string): Promise<void> {
    const sessions = await this.sessions();
    this.letters = sessions
      .filter(({ isYou }) => !isYou)
      .sort((a, b) => a.title.localeCompare(b.title))
      .map(({ to }) => ({ to, body, expectReply: false }));
    await this.speakNext();
  }
  private async speakNext(): Promise<void> {
    const { emit, tools } = this.options;
    const [letter] = this.letters;
    if (letter === undefined) {
      emit({ type: 'text', id: 'm', text: '送りました。', part: 'full' });
      emit({ type: 'end', interrupted: false });
      return;
    }
    const review = tools?.review(letter);
    if (review === undefined) await this.speak(letter);
    else emit({ type: 'permission', requestId: SPEAK_ASK, ...review, isSpeaking: true });
  }
  private async speak(letter: Record<string, unknown>): Promise<void> {
    this.letters = this.letters.slice(1);
    this.record({ spoke: await this.callTool('send_message', letter) });
    await this.speakNext();
  }

  /** 試験が、場面を作るためのファイルを作業場所に置いているか。 */
  private has(name: string): boolean {
    return existsSync(join(this.options.cwd, name));
  }
  /** 試験が計画を置いていれば、それを出す。 */
  private firstPlan(): string {
    if (!this.has('plan.md')) return planText('測る');
    return readFileSync(join(this.options.cwd, 'plan.md'), 'utf8');
  }
  /** 試験がファイルを置いたら動かす。 */
  private whenFinished(act: () => void): void {
    const timer = setInterval(() => {
      if (!this.has('finish')) return;
      clearInterval(timer);
      act();
    }, 100);
  }

  tell(id: string, text: string): boolean {
    this.record({ tell: text });
    this.options.emit({ type: 'told', id, isRead: true });
    return true;
  }

  answer(requestId: string, answer: unknown): boolean {
    this.record({ requestId, answer });
    const { emit } = this.options;
    const [letter] = this.letters;
    if (requestId === SPEAK_ASK && letter !== undefined) {
      this.options.tools?.permit(letter);
      void this.speak(letter);
      return true;
    }
    if (requestId === AGENT_ASK) {
      const result = '42件あった';
      emit({ type: 'agent', id: 'a', name: '索引の調査', status: 'done', result });
      emit({ type: 'context', used: 31_400, compactAt: 167_000, max: 200_000 });
    }
    if (requestId === EDIT_ASK) {
      const { cwd } = this.options;
      const edits = editsOf(cwd);
      for (const { path, content } of edits) writeFileSync(path, content);
      writeFileSync(join(cwd, 'by-command.txt'), 'made\n');
      const paths = edits.map(({ path }) => path);
      emit({ type: 'tool', id: 'e', title: 'Edit', status: 'done', paths });
    }
    // 本物のCLIと同じく、答えを受け取った後に続きを返す
    setTimeout(() => this.goOn(answer), 0);
    return true;
  }
  private goOn(answer: unknown): void {
    const { emit } = this.options;
    if ((answer as { approve?: boolean }).approve === false) {
      emit({ type: 'plan', requestId: 'plan-2', markdown: planText('1万枚で測る') });
      return;
    }
    emit({ type: 'tool', id: 't', title: 'npm test', output: '42件合格', status: 'done' });
    emit({ type: 'text', id: 'm', text: '終わりました。', part: 'full' });
    emit({ type: 'end', interrupted: false });
  }

  interrupt(): void {
    this.options.emit({ type: 'end', interrupted: true });
  }
  stop(): void {
    this.record({ stopped: true });
  }
  backgroundCount(): number {
    return 0;
  }
  isWorking(): boolean {
    return false;
  }
  title(request: string): Promise<string | undefined> {
    return Promise.resolve(request.includes('題を付ける') ? '索引の作成' : undefined);
  }

  private record(value: object): void {
    const line = JSON.stringify({ ...value, session: this.ref });
    appendFileSync(join(this.options.cwd, 'received.jsonl'), `${line}\n`);
  }
}

export function activate(context: vscode.ExtensionContext): void {
  let usageReads = 0;
  const provider: AgentProvider = {
    id: 'claude',
    start: (options) => new ReplaySession(options),
    trustBlocked: () => undefined,
    catalog: () =>
      Promise.resolve({
        models: [
          { id: 'opus', name: 'Opus', note: '難しい仕事に向く', efforts: ['low', 'high'] },
          { id: 'haiku', name: 'Haiku', note: '速い', efforts: ['low'] },
        ],
        unset: { name: 'Opus', efforts: ['low', 'high'] },
        commands: [
          { name: 'compact', note: 'ここまでの会話を要約して縮める' },
          { name: 'review', note: '変更を見直し、直す所を挙げる', hint: '<見る所>' },
        ],
      }),
    usage: () => {
      const after = (hours: number): string =>
        new Date(Date.now() + hours * 3_600_000).toISOString();
      usageReads += 1;
      return Promise.resolve({
        readAt: new Date().toISOString(),
        windows: [
          { name: '5時間', usedPercent: 38, resetsAt: after(3) },
          { name: '1週間', usedPercent: 93 + usageReads, resetsAt: after(80) },
        ],
      });
    },
    listPast: ([cwd = '']) =>
      Promise.resolve({
        sessions: [
          { ref: 'old', cwd, title: 'ターミナルの会話', updatedAt: '2026-01-01T00:00:00Z' },
        ],
        hasMore: false,
      }),
    readPast: () =>
      Promise.resolve({
        items: [
          { kind: 'user', text: '前の依頼' },
          { kind: 'tool', title: 'Read: a.ts', output: '中身', status: 'done' },
          { kind: 'text', text: '前の応答です。' },
        ],
        hasMore: false,
      }),
    wasDelivered: ({ cwd, marker }) => {
      const log = readFileSync(join(cwd, 'received.jsonl'), 'utf8').split('\n');
      const found = log.find((line) => line.includes(marker));
      if (found?.includes('記録では分からない') === true) return Promise.resolve('unknown');
      return Promise.resolve(found === undefined ? 'missing' : 'delivered');
    },
  };
  // 本物のCLIを探させない。ログアウトを試すと、利用者の認証が消えるため
  startApp(context, new Map([['claude', provider]]), takeBase, (cli) => join(CLIS, cli));
}
