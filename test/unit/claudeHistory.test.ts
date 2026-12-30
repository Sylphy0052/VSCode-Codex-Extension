import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listClaude, readClaude } from '../../src/core/adapters/claudeHistory';
import { MAX_PAST } from '../../src/core/past';
import { temporaryDir } from './helpers';

// 行の形は、Claude Code 2.1.358の実際の記録から取った
type Raw = Record<string, unknown>;
let home: string;
beforeEach(() => {
  home = temporaryDir();
  vi.stubEnv('CLAUDE_CONFIG_DIR', home);
});
afterEach(() => void vi.unstubAllEnvs());

const CWD = '/work/my-app';
const FOLDER = '-work-my-app';
const refOf = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let count = 0;
/** 直前の行につながる行。 */
const row = (type: string, content: unknown, more: Raw = {}): Raw => {
  count += 1;
  const parentUuid = `u${count - 1}`;
  return { type, uuid: `u${count}`, parentUuid, cwd: CWD, message: { content }, ...more };
};
const first = (content: unknown, more: Raw = {}): Raw =>
  row('user', content, { parentUuid: null, ...more });
const reply = (text = 'はい', more: Raw = {}): Raw =>
  row('assistant', [{ type: 'text', text }], more);
/** 記録を置く。番号が大きいほど、新しく動いたことにする。 */
function save(n: number, rows: Raw[], folder = FOLDER, name = `${refOf(n)}.jsonl`): string {
  mkdirSync(join(home, 'projects', folder), { recursive: true });
  const path = join(home, 'projects', folder, name);
  writeFileSync(path, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  utimesSync(path, 1_000 + n, 1_000 + n);
  return refOf(n);
}
const titles = async () => (await listClaude([CWD])).sessions.map(({ title }) => title);

describe('Claude Codeの会話の一覧', () => {
  it('このフォルダーで始めた会話を、途中でworktreeへ移った物も含めて新しい順に出す', async () => {
    save(1, [first('古い依頼'), reply()]);
    save(3, [first('移った会話'), reply()], `${FOLDER}--claude-worktrees-fix`);
    save(2, [first('中の依頼'), reply()]);
    save(4, [first('worktreeで始めた', { cwd: `${CWD}/.claude/worktrees/fix` }), reply()]);
    save(5, [first('名前の似たフォルダー', { cwd: '/work/my/app' }), reply()]);
    save(6, [first('よそ'), reply()], '-work-other');
    const { sessions, hasMore } = await listClaude([CWD]);
    expect(sessions).toEqual([
      { ref: refOf(3), cwd: CWD, title: '移った会話', updatedAt: '1970-01-01T00:16:43.000Z' },
      { ref: refOf(2), cwd: CWD, title: '中の依頼', updatedAt: '1970-01-01T00:16:42.000Z' },
      { ref: refOf(1), cwd: CWD, title: '古い依頼', updatedAt: '1970-01-01T00:16:41.000Z' },
    ]);
    expect(hasMore).toBe(false);
  });

  it('裏の呼び出しと下位のエージェントは出さず、応答のある`/`の指示は出す', async () => {
    const usage = '<command-name>/usage</command-name><command-args></command-args>';
    const output = '<local-command-stdout>残り 40%</local-command-stdout>';
    save(1, [first(usage), row('user', output)]);
    save(2, [first('<task-notification>済み</task-notification>'), reply()]);
    save(3, [first('調べて', { isSidechain: true }), reply()]);
    save(4, [first('下位'), reply()], FOLDER, 'agent-1.jsonl');
    save(5, [{ type: 'custom-title', customTitle: '題だけ' }]);
    const skill =
      '<command-message>dev</command-message>\n<command-name>/dev</command-name>\n<command-args>#12</command-args>';
    save(6, [first(skill), reply()]);
    save(7, [first('まだ応答の無い依頼')]);
    expect(await titles()).toEqual(['まだ応答の無い依頼', '/dev #12']);
  });

  it('応答の無い`/`の指示は、後に長い出力が続いても出さない', async () => {
    const usage = '<command-name>/usage</command-name><command-args></command-args>';
    const output = `<local-command-stdout>${'x'.repeat(100_000)}</local-command-stdout>`;
    save(1, [first(usage), row('user', output)]);
    expect(await titles()).toEqual([]);
  });

  it('worktreeで始めた会話がどれだけ新しく多くても、このフォルダーの会話を押し出さない', async () => {
    save(1, [first('中の依頼'), reply()]);
    const away = { cwd: `${CWD}/.claude/worktrees/fix` };
    for (let n = 2; n < MAX_PAST + 10; n += 1) {
      save(n, [first('worktreeの依頼', away)], `${FOLDER}--claude-worktrees-fix`);
    }
    const { sessions, hasMore } = await listClaude([CWD]);
    expect([sessions.map(({ title }) => title), hasMore]).toEqual([['中の依頼'], false]);
  });

  it('会話が多すぎれば、新しい分だけを出して省いたと知らせる', async () => {
    const extra = 150;
    for (let n = 1; n <= MAX_PAST + extra; n += 1) save(n, [first(`依頼${n}`), reply()]);
    const { sessions, hasMore } = await listClaude([CWD]);
    expect([sessions.length, hasMore]).toEqual([MAX_PAST, true]);
    expect(sessions.at(-1)?.title).toBe(`依頼${extra + 1}`);
  });

  it('時刻は、題を付けた時でなく、最後のやり取りの時にする', async () => {
    const at = (timestamp: string): Raw => ({ timestamp });
    save(9, [
      first('依頼', at('1970-01-01T00:00:01.000Z')),
      reply('はい', at('1970-01-01T00:00:02.000Z')),
      { type: 'custom-title', customTitle: '題', ...at('1970-01-01T00:00:03.000Z') },
    ]);
    const { sessions } = await listClaude([CWD]);
    expect(sessions[0]?.updatedAt).toBe('1970-01-01T00:00:02.000Z');
    // 最後の行が長くて読み切れないときは、初めの依頼の時刻にしない
    save(9, [first('依頼', at('1970-01-01T00:00:01.000Z')), reply('x'.repeat(200_000))]);
    expect((await listClaude([CWD])).sessions[0]?.updatedAt).toBe('1970-01-01T00:16:49.000Z');
  });

  it.each<[string, Raw[]]>([
    ['種類の名前', [{ ...first('依頼'), type: 'human' }]],
    ['発言の置き場所', [{ type: 'user', cwd: CWD, body: '依頼' }]],
    ['発言の中身の名前', [{ ...first(''), message: { parts: '依頼' } }]],
  ])('%sが変わって1つも読めなければ、0件にせず失敗にする', async (_name, rows) => {
    save(1, rows);
    await expect(listClaude([CWD])).rejects.toThrow('形が変わっていて読めない');
    save(2, [first('読める依頼'), reply()]);
    expect(await titles()).toEqual(['読める依頼']);
  });

  it('1行目を書いている途中の記録だけなら、失敗にせず0件にする', async () => {
    save(1, []);
    const path = join(home, 'projects', FOLDER, `${refOf(1)}.jsonl`);
    writeFileSync(path, '{"type":"us');
    expect(await titles()).toEqual([]);
    writeFileSync(path, '読めない行\n');
    await expect(titles()).rejects.toThrow('形が変わっていて読めない');
  });

  it('題は、利用者が付けた物、CLIが付けた物、初めの依頼の順に選ぶ', async () => {
    const ai = { type: 'ai-title', aiTitle: 'CLIの題' };
    const padding = Array.from({ length: 40 }, () => reply('あ'.repeat(3_000)));
    save(1, [first('依頼1'), ai, { type: 'custom-title', customTitle: '自分の題' }, ...padding]);
    save(2, [first('依頼2'), ...padding, ai]);
    save(3, [first('<system-reminder>決まり</system-reminder>\n依頼3'), reply()]);
    expect(await titles()).toEqual(['依頼3', 'CLIの題', '自分の題']);
  });

  it('初めの依頼に大きな画像があっても、題を出す', async () => {
    const image = { type: 'image', source: { data: 'A'.repeat(300_000) } };
    save(1, [first([image, { type: 'text', text: 'この画面を直して' }]), reply()]);
    expect(await titles()).toEqual(['［画像］\nこの画面を直して']);
  });

  it('動いているCLIが開いている会話に、印を付ける', async () => {
    for (const n of [1, 2]) save(n, [first(`依頼${n}`), reply()]);
    mkdirSync(join(home, 'sessions'));
    const mark = (pid: number, n: number): void =>
      writeFileSync(join(home, 'sessions', `${pid}.json`), JSON.stringify({ sessionId: refOf(n) }));
    mark(process.pid, 1);
    mark(2 ** 30, 2);
    const { sessions } = await listClaude([CWD]);
    expect(sessions.map(({ isLive }) => isLive)).toEqual([undefined, true]);
  });

  it('記録がまだ無ければ0件、置き場所を読めなければ失敗にする', async () => {
    expect(await titles()).toEqual([]);
    writeFileSync(join(home, 'projects'), '');
    await expect(listClaude([CWD])).rejects.toThrow('ENOTDIR');
  });
});

describe('Claude Codeの前のやり取り', () => {
  const use = (id: string, name: string, input: Raw, more: Raw = {}): Raw => ({
    ...row('assistant', [{ type: 'tool_use', id, name, input }]),
    ...more,
  });
  const result = (id: string, content: unknown, more: Raw = {}): Raw =>
    row('user', [{ type: 'tool_result', tool_use_id: id, content }], more);

  it('依頼・応答・道具を古い順に出し、CLIが足した文は出さない', async () => {
    const ref = save(1, [
      first('直して'),
      row('user', '決まりの本文', { isMeta: true }),
      reply('調べます'),
      use('t1', 'Read', { file_path: `${CWD}/a.ts` }),
      result('t1', [{ type: 'text', text: '中身' }]),
      use('t2', 'ExitPlanMode', { plan: '# 計画' }),
      row('user', '[Request interrupted by user]'),
      use('t3', 'AskUserQuestion', { questions: [{ question: 'どちら？' }] }),
      result('t3', '甲'),
      row('user', '<task-notification>済み</task-notification>'),
      use('t4', 'Bash', { command: 'npm test' }),
    ]);
    expect(await readClaude(ref)).toEqual({
      hasMore: false,
      items: [
        { kind: 'user', text: '直して' },
        { kind: 'text', text: '調べます' },
        { kind: 'tool', title: 'Read: a.ts', output: '中身', status: 'done' },
        { kind: 'text', text: '# 計画' },
        { kind: 'tool', title: '質問: どちら？', output: '甲', status: 'done' },
        { kind: 'tool', title: 'Bash: npm test', detail: 'npm test', status: 'failed' },
      ],
    });
  });

  it('応答の途中で読まれた発言も、その場所に出す。ほかの会話やCLIからの知らせは出さない', async () => {
    const told = (prompt: unknown, more: Raw = {}): Raw => ({
      ...row('attachment', undefined),
      attachment: { type: 'queued_command', commandMode: 'prompt', prompt, ...more },
    });
    const ref = save(1, [
      first('直して'),
      use('t1', 'Bash', { command: 'npm test' }),
      result('t1', '成功'),
      told([{ type: 'image' }, { type: 'text', text: '色も変えて' }]),
      told('途中で書いた文'),
      told('別の会話からの文', { isMeta: true, origin: { kind: 'peer' } }),
      told('<task-notification>済み</task-notification>', { commandMode: 'task-notification' }),
      told('裏の作業が済んだ', { commandMode: 'task-notification' }),
      told('ほかの種類の控え', { type: 'todo' }),
      { ...told('種類の違う行'), type: 'system' },
      reply('変えました'),
    ]);
    const { items } = await readClaude(ref);
    const shown = items.map((i) => (i.kind === 'tool' ? i.output : i.text));
    expect(shown).toEqual([
      '直して',
      '成功',
      '［画像］\n色も変えて',
      '途中で書いた文',
      '変えました',
    ]);
  });

  it('同時に頼んだ道具を全部出し、巻き戻して捨てた枝は出さない', async () => {
    const parallel = (uuid: string, parentUuid: string, id: string): Raw => {
      const content = [{ type: 'tool_use', id, name: 'Grep', input: {} }];
      return { ...row('assistant', []), uuid, parentUuid, message: { id: 'm1', content } };
    };
    const ref = save(1, [
      first('始め', { uuid: 'root' }),
      row('user', '捨てた依頼', { uuid: 'x', parentUuid: 'root' }),
      reply('捨てた応答', { parentUuid: 'x' }),
      parallel('p1', 'root', 'a'),
      // 初めの道具の結果だけが、つながりから外れる
      parallel('p2', 'root', 'b'),
      result('a', '甲', { uuid: 'r1', parentUuid: 'p1' }),
      result('b', '乙', { uuid: 'r2', parentUuid: 'p2' }),
      reply('終わり', { parentUuid: 'r2' }),
    ]);
    const { items } = await readClaude(ref);
    const shown = items.map((i) => (i.kind === 'tool' ? i.output : i.text));
    expect(shown).toEqual(['始め', '甲', '乙', '終わり']);
  });

  it('要約の前のやり取りも出す', async () => {
    const ref = save(1, [
      first('前の依頼'),
      reply('前の応答'),
      { type: 'api-request', id: 'CLIの控え' },
      { type: 'system', uuid: 'c', parentUuid: null, logicalParentUuid: '記録に無い行' },
      row('user', '要約の文', { parentUuid: 'c', isCompactSummary: true }),
      reply('後の応答'),
    ]);
    const { items } = await readClaude(ref);
    expect(items.map((i) => 'text' in i && i.text)).toEqual(['前の依頼', '前の応答', '後の応答']);
  });

  it('記録が無いか、形が変わって読めなければ、理由を付けて失敗にする', async () => {
    save(1, [{ type: 'message', role: 'user', body: '新しい形' }]);
    await expect(readClaude(refOf(1))).rejects.toThrow('記録の形が変わった');
    await expect(readClaude(refOf(2))).rejects.toThrow('見つからない');
  });
});
