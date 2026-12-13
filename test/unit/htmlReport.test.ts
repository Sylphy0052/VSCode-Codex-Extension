import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { applyEvent, initialChatState, normalizeItem } from '../../src/appserver/chatState';
import { cleanReportText } from '../../src/htmlReportRedact';
import {
  HtmlReports,
  beginConversationReport,
  configureHtmlReports,
  excludeReportMessage,
  reportChat,
  reportAnswer,
  reportRun,
  runReportId,
} from '../../src/htmlReport';
import { latestEvent, recordNotes, type ReportEvent } from '../../src/htmlReportRender';
import { redactCredentials } from '../../src/secondOpinion/redact';

let dir: string;
let reports: HtmlReports;
const warn = vi.fn();
const at = '2026-12-13T00:00:00.000Z';
const event: ReportEvent = { id: 'A', title: 'A', result: '完了', at, doneCount: 1 };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'html-report-'));
  warn.mockClear();
  reports = new HtmlReports(
    dir,
    dir,
    () => true,
    () => true,
    warn,
  );
  await mkdir(join(dir, 'assets'));
  await writeFile(join(dir, 'assets', 'report.src.html'), '未対応の雛形');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it('短い値も依頼・回答・要約の保存前に伏せ、他の機能の判定を変えない', async () => {
  configureHtmlReports(reports);
  reportChat({
    provider: 'codex',
    sessionId: 's',
    turnId: '1',
    request: '{"password":"a1B"}',
    response: [
      'API_KEY=z9Y',
      'Token password=q7X',
      'Bearer token="m4W"',
      'ログインは成功しました。',
    ].join('\n'),
  });
  const id = await reports.session('codex', 's');
  const pending = await readFile(join(dir, id, 'pending.json'), 'utf8');
  expect(pending).not.toMatch(/a1B|z9Y|q7X|m4W/u);
  expect(pending).toContain('ログインは成功しました。');
  expect(redactCredentials('API_KEY=z9Y').text).toBe('API_KEY=z9Y');
});

it('非対応の雛形では直前のHTMLと生成元を保持し、再試行しても未反映分を重複させない', async () => {
  const path = join(dir, 'run');
  await mkdir(path);
  const html = '前回の報告';
  const source = JSON.stringify({
    events: [event],
    summary: '1/2',
    previous: null,
    generation: 'a'.repeat(36),
    prepared: createHash('sha256').update(html).digest('hex'),
  });
  await writeFile(join(path, 'report.html'), html);
  await writeFile(join(path, 'source.json'), source);
  const change = { events: [{ ...event, id: 'B', doneCount: 2 }], summary: '2/2' };
  await reports.update('run', change);
  await reports.update('run', change);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('非対応'));
  expect(await readFile(join(path, 'report.html'), 'utf8')).toBe(html);
  expect(await readFile(join(path, 'source.json'), 'utf8')).toBe(source);
  expect(JSON.parse(await readFile(join(path, 'pending.json'), 'utf8')).events).toHaveLength(2);
});

it.each([true, false])(
  '同時刻の集計は通知順によらずrun終了を優先する（逆順=%s）',
  async (reverse) => {
    const b = { ...event, id: 'B', doneCount: 2 };
    const end = { ...b, id: 'run', runFinished: true };
    const events = [event, b, end];
    if (reverse) events.reverse();
    for (const e of events) await reports.update('run', { events: [e], summary: e.id });
    const pending = JSON.parse(await readFile(join(dir, 'run', 'pending.json'), 'utf8'));
    expect(pending.summary).toBe('run');
    expect(pending.events).toHaveLength(3);
    expect(latestEvent(b, event)).toBe(b);
    expect(events.reduce(latestEvent)).toBe(end);
  },
);

it('明記された判断・前提・制約・残課題を抽出し、追記後も元の結果を参照できる', () => {
  const task = {
    id: 'T01',
    result: [
      '前提｜承認済み',
      '**制約** 追加費用なし',
      '## 判断',
      '',
      '現行版を維持',
      '残った指摘:',
      '- 表示崩れ',
      '~~~',
      '判断｜コード例',
      '~~~',
      '残課題：なし',
    ].join('\n'),
  };
  const notes = recordNotes([task, { id: 'T02', result: '判断：採用' }]);
  expect(notes.premises[0]?.text).toContain('承認済み');
  expect(notes.constraints[0]?.text).toContain('追加費用なし');
  expect(notes.decisions).toEqual([
    { id: 'E01', text: '判断｜現行版を維持', refs: ['T01'] },
    { id: 'E02', text: '判断｜採用', refs: ['T02'] },
  ]);
  expect(notes.pending).toEqual([{ id: 'Q01', text: '残った指摘｜表示崩れ', refs: ['T01'] }]);
});

it.each([
  ['認証方式直後の改行', 'Authorization: Bearer\n架空値1'],
  ['引用内の認証方式と空行', '> authorization: basic\r\n>\r\n> 架空値1'],
  ['複合キーの見出し', '## ACCESS_TOKEN\n架空値1'],
  ['引用内の複合キーの見出し', '> **CLIENT_SECRET**\n>     架空値1\n>\n>     架空値2'],
  ['同じ行の2つ目の欄の次行', 'password: 架空値1, client_secret:\n架空値2\n架空値3'],
  ['2つ目の欄の字下げ', 'password: "架空値1", token:\n  架空値2\n\n  架空値3'],
  ['区切りなしの見出し', '## パスワード\n\n"架空値1\n架空値2"'],
  ['見出し下の複数段落', '## パスワード\n\n    架空値1\n\n    架空値2'],
  ['引用内の複数段落', '> **APIキー**\n>     架空値1\n>\n>     架空値2'],
  ['バッククォート', 'password: `架空値1\n架空値2`'],
  ['同じ行の2つ目の欄', 'password: "架空値1", client_secret: "架空値2\n架空値3"'],
  ['引用内の複合キー', "> DB_PASSWORD: '架空値1\r\n> 架空値2'"],
  ['空白とタブの混在', '  password: |\n\t架空値1\n\n\t架空値2'],
  ['字下げなしの段落', 'password:\n架空値1\npart: 架空値2\n架空値3'],
  ['コード枠', 'パスワード：\n~~~\n架空値1\n架空値2\n~~~'],
  ['折り返したCookie', 'Cookie: a=架空値1;\n b=架空値2'],
  ['秘密鍵', '-----BEGIN PRIVATE KEY-----\n架空値1\n-----END PRIVATE KEY-----'],
])('%sでは値の末尾まで伏せ、次の報告見出しを残す', (_, value) => {
  const cleaned = cleanReportText(value + '\n  **残課題** 再確認');
  expect(cleaned).not.toContain('架空値');
  expect(cleaned).toContain('  **残課題** 再確認');
});

it('値が複合キーにも見えるときは値だけを伏せ、次の報告見出しを残す', () => {
  const cleaned = cleanReportText('## ACCESS_TOKEN\nfake-secret-token\n\n残課題｜再確認');
  expect(cleaned).not.toContain('fake-secret-token');
  expect(cleaned).toContain('残課題｜再確認');
});

it('2つ目の欄がブロックなら字下げ内の見出しも伏せ、字下げの外で再開する', () => {
  const cleaned = cleanReportText(
    'password: "架空値1", token: |\n  架空値2\n\n  **残課題** 架空値3\n残課題｜再確認',
  );
  expect(cleaned).not.toContain('架空値');
  expect(cleaned).toContain('残課題｜再確認');
});

it('生成元を読めない間も保存待ちの依頼、回答、要約、工程の指摘は伏せておく', async () => {
  const path = join(dir, 'run');
  await mkdir(path);
  await writeFile(join(path, 'source.json'), '破損');
  const partialKey = '-----BEGIN RSA PRIVATE KEY-----\n架空値1\n架空値2';
  await reports.update('run', {
    events: [
      {
        ...event,
        title: '依頼\nパスワード\n"架空値3\n架空値4"',
        result: '回答\n' + partialKey,
        runQuestions: [{ section: '残った指摘', value: '指摘\n' + partialKey }],
      },
    ],
    summary: '要約\npassword: "架空値5\n架空値6',
  });
  const queued = (await readdir(path)).find((file) => file.startsWith('queued-'));
  if (!queued) throw new Error('保存待ちのファイルがない');
  const body = await readFile(join(path, queued), 'utf8');
  expect(body).not.toContain('架空値');
  for (const text of ['依頼', '回答', '指摘', '要約']) expect(body).toContain(text);
});

it('旧版の再生成で字下げされた値を伏せ、独立した見出しと後続の課題番号を維持する', async () => {
  const path = join(dir, 'old');
  await mkdir(path);
  const result = 'password:<MASKED>\n\n    残課題｜架空値1\n  **残課題** 再確認';
  await writeFile(
    join(path, 'pending.json'),
    JSON.stringify({
      events: [
        { ...event, id: 'chat:1', result, questionLines: [2, 3] },
        { ...event, id: 'chat:2', result: '残課題｜再実行', questionLines: [0] },
      ],
      summary: result,
      generation: 'a'.repeat(36),
      previous: null,
      prepared: '',
    }),
  );
  for (let i = 0; i < 2; i++) {
    await reports.update('old');
    const body = await readFile(join(path, 'pending.json'), 'utf8');
    expect(body).not.toContain('架空値');
    const { events } = JSON.parse(body) as { events: ReportEvent[] };
    expect(recordNotes(events).pending).toEqual([
      { id: 'Q02', text: '残課題｜再確認', refs: ['chat:1'] },
      { id: 'Q03', text: '残課題｜再実行', refs: ['chat:2'] },
    ]);
  }
});

it('旧版で未採番だった工程の指摘を既存番号の後に復元し、抜粋外の新規指摘も維持する', async () => {
  configureHtmlReports(reports);
  const id = runReportId('run');
  const path = join(dir, id);
  await mkdir(path);
  const pending = join(path, 'pending.json');
  const heading = '    残った指摘:\n      - ';
  await writeFile(
    pending,
    JSON.stringify({
      events: [
        { ...event, id: 'old', result: heading + '復元', questionLines: [] },
        { ...event, id: 'later', result: heading + '既存', questionLines: [1] },
      ],
      summary: '進捗',
      generation: 'a'.repeat(36),
      previous: null,
      prepared: '',
    }),
  );
  reportRun(
    'run',
    [
      {
        ...event,
        id: 'new',
        result: '長'.repeat(8000) + '\n' + heading + '新規',
        runQuestions: [{ section: '残った指摘', value: '新規' }],
      },
    ],
    '完了',
  );
  await reports.flush();
  await reports.update(id);
  const { events } = JSON.parse(await readFile(pending, 'utf8')) as { events: ReportEvent[] };
  expect(events[2]?.result).not.toContain('新規');
  const tasks = events.map((e, i) => ({ ...e, id: 'T' + String(i + 1) }));
  expect(recordNotes(tasks, 'run').pending).toEqual([
    { id: 'Q02', text: '残った指摘｜復元', refs: ['T1'] },
    { id: 'Q01', text: '残った指摘｜既存', refs: ['T2'] },
    { id: 'Q03', text: '残った指摘｜新規', refs: ['T3'] },
  ]);
});

it.each([
  ['リスト内のコード枠', '- 例\n  ~~~\n  解決済み｜Q01\n  ~~~'],
  ['伏せ字で閉じ記号が消える例', '例は`開始\n解決済み｜Q01\npassword: 架空値`'],
  ['抜粋で閉じ記号が消える例', '例は`開始\n解決済み｜Q01\n' + '長'.repeat(6000) + '`'],
])('%sで課題を閉じず、同じ段落の例の外にある宣言で閉じる', async (_, example) => {
  configureHtmlReports(reports);
  const chat = { provider: 'codex', sessionId: 's', request: '依頼' };
  reportChat({ ...chat, turnId: '1', response: '残課題｜確認' });
  reportChat({ ...chat, turnId: '2', response: example });
  const id = await reports.session('codex', 's');
  async function notes() {
    const body = await readFile(join(dir, id, 'pending.json'), 'utf8');
    expect(body).not.toContain('架空値');
    const { events } = JSON.parse(body) as { events: ReportEvent[] };
    return recordNotes(events.map((e, i) => ({ ...e, id: 'T' + String(i + 1) })));
  }
  await reports.update(id);
  expect((await notes()).pending).toEqual([{ id: 'Q01', text: '残課題｜確認', refs: ['T1'] }]);
  reportChat({ ...chat, turnId: '3', response: '`例\nここまで`\n解決済み｜Q01' });
  await reports.flush();
  expect((await notes()).decisions).toEqual([
    { id: 'Q01', text: '解決済み｜残課題｜確認', refs: ['T1', 'T3'] },
  ]);
});

it.each([false, true])(
  '通常タブと共通画面で同一IDの進捗を除外し最終回答だけを保存する（確定=%s）',
  async (final) => {
    configureHtmlReports(reports);
    const report = beginConversationReport('codex', 's', '依頼');
    if (!report) throw new Error('報告を開始できない');
    const start = { type: 'agentMessage', id: 'a', text: '進捗', phase: 'commentary' };
    const end = {
      type: 'agentMessage',
      id: 'a',
      ...(final ? { text: '最終回答', phase: 'final_answer' } : { text: '途中経過' }),
    };
    const started = applyEvent(initialChatState, 'item/started', { item: start });
    const completed = applyEvent(started, 'item/completed', { item: end });
    expect(excludeReportMessage(started.items[0]!)).toBe(true);
    expect(excludeReportMessage(completed.items[0]!)).toBe(!final);
    report.setMessage(normalizeItem(start)!);
    report.append('途中経過', 'a');
    report.setMessage(normalizeItem(end, true)!);
    report.complete('turn');
    const id = await reports.session('codex', 's');
    if (!final) {
      expect(await readdir(dir)).not.toContain(id);
      return;
    }
    const saved = await readFile(join(dir, id, 'pending.json'), 'utf8');
    expect(saved).not.toMatch(/進捗|途中経過/u);
    expect(JSON.parse(saved).events).toMatchObject([{ result: '最終回答' }]);
  },
);

it.each(['本文あり', '本文なし', '非同期の質問'])(
  '更新通知だけで最終回答に切り替わり、完了通知にphaseがない場合（%s）',
  async (mode) => {
    configureHtmlReports(reports);
    const report = beginConversationReport('codex', 's', '依頼');
    if (!report) throw new Error('報告を開始できない');
    const item = { type: 'agentMessage', id: 'a' };
    const start = { ...item, phase: 'commentary', text: '進捗' };
    const update = { ...item, phase: 'final_answer', text: mode === '本文なし' ? '' : '最終回答' };
    const question = mode === '非同期の質問';
    const end = { ...item, ...(question ? { delivery: 'async', questions: [{}] } : {}) };
    const started = applyEvent(initialChatState, 'item/started', { item: start });
    const updated = applyEvent(started, 'item/updated', { item: update });
    const completed = applyEvent(updated, 'item/completed', { item: end });
    expect(excludeReportMessage(completed.items[0]!)).toBe(question);
    expect(completed.items[0]?.text).toBe(update.text);
    report.setMessage(normalizeItem(start)!);
    report.setMessage(normalizeItem(update)!);
    report.setMessage(normalizeItem(end, true)!);
    report.complete('turn');
    const id = await reports.session('codex', 's');
    if (question || !update.text) {
      expect(await readdir(dir)).not.toContain(id);
      return;
    }
    const saved = await readFile(join(dir, id, 'pending.json'), 'utf8');
    expect(JSON.parse(saved).events).toMatchObject([{ result: '最終回答' }]);
  },
);

it.each([undefined, 1])(
  '同じ工程の未採番分は既存番号の後に一度だけ復元する（版%s）',
  async (redactionVersion) => {
    const path = join(dir, 'mixed');
    await mkdir(path);
    const file = join(path, 'pending.json');
    await writeFile(
      file,
      JSON.stringify({
        redactionVersion,
        summary: '進捗',
        generation: 'a'.repeat(36),
        previous: null,
        prepared: '',
        events: [
          { ...event, result: '残課題｜既存\n    残った指摘:\n      - 復元', questionLines: [0] },
          { ...event, id: 'B', result: '残課題｜後続', questionLines: [0] },
        ],
      }),
    );
    for (let i = 0; i < 2; i++) {
      await reports.update('mixed', {
        summary: '進捗',
        events: [{ ...event, id: 'C', result: '残課題｜新規' }],
      });
      const source = JSON.parse(await readFile(file, 'utf8'));
      expect(source.redactionVersion).toBe(2);
      expect(recordNotes(source.events, 'run').pending.map((n) => n.id)).toEqual([
        'Q01',
        'Q03',
        'Q02',
        'Q04',
      ]);
    }
  },
);

it('未知の保存形式は未反映分も上書きしない', async () => {
  const path = join(dir, 'future');
  await mkdir(path);
  const file = join(path, 'queued-' + 'a'.repeat(36) + '.json');
  const content = JSON.stringify([{ redactionVersion: 3, events: [event], summary: '次版' }]);
  await writeFile(file, content);
  await reports.update('future');
  expect(await readFile(file, 'utf8')).toBe(content);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('保存待ち'));
});

it.each([
  '> **Authorization:** Bearer\n> 架空値',
  'password:\n架空値\nprefix-token\n架空値',
  'password: "架空値\n架空値", client_secret:\n架空値',
  'password: <MASKED>\n    架空値',
  'password:\n一行目\n架空値 token:\n架空値',
])('後続の欄と値の先頭を保護する（%s）', (input) => {
  const result = cleanReportText(input + '\n\n判断｜次の節');
  expect(result).not.toMatch(/架空値|prefix-token/u);
  expect(result).toContain('判断｜次の節');
});
it('Tokenizerは見出しとして残し、代入と複合キーは伏せる', () => {
  const body = '## Tokenizer\n残課題｜確認';
  expect(cleanReportText(body)).toBe(body);
  expect(cleanReportText('Tokenizer=架空値\n## CLIENT_SECRET\n架空値')).not.toContain('架空値');
});

it('見出しだけの装飾を外し、本文の演算子を保持する', () => {
  const tasks = [
    { id: 'A', result: '**残課題** 2**3' },
    { id: 'B', result: '解決済み｜23' },
  ];
  expect(recordNotes(tasks).pending[0]?.text).toBe('残課題｜2**3');
  expect(
    recordNotes([...tasks, { id: 'C', result: '**解決済み：** 2**3' }]).decisions[0]?.refs,
  ).toEqual(['A', 'C']);
});
it('抜粋と完全な候補が競合した場合は番号でのみ解決する', () => {
  const tasks = [
    { id: 'A', result: '残課題｜再…（後略）' },
    { id: 'B', result: '残課題｜再確認' },
    { id: 'C', result: '解決済み｜再確認' },
  ];
  expect(recordNotes(tasks).pending).toHaveLength(2);
  expect(recordNotes([...tasks, { id: 'D', result: '解決済み｜Q02' }]).decisions[0]?.refs).toEqual([
    'B',
    'D',
  ]);
});
it('6000文字を超えた末尾の違いは自動解決の根拠にしない', async () => {
  configureHtmlReports(reports);
  const chat = { provider: 'codex', sessionId: 's', request: '' };
  for (const [turnId, heading, tail] of [
    ['1', '残課題｜', '甲'],
    ['2', '解決済み｜', '乙'],
  ] as const) {
    reportChat({ ...chat, turnId, response: heading + '長'.repeat(6000 - heading.length) + tail });
  }
  const id = await reports.session('codex', 's');
  const { events } = JSON.parse(await readFile(join(dir, id, 'pending.json'), 'utf8'));
  expect(events[0].incompleteLines).toEqual([0]);
  expect(recordNotes(events).pending).toHaveLength(1);
});

it.each([false, true])(
  '確定後の進捗と断片で回答を上書きせず、更新時の質問は保留する（質問=%s）',
  async (question) => {
    configureHtmlReports(reports);
    const report = beginConversationReport('codex', 's', '依頼')!;
    let state = applyEvent(initialChatState, 'turn/started', { turn: { id: 'turn' } });
    const notify = (method: string, id: string, fields: Record<string, unknown>) => {
      const item = { type: 'agentMessage', id, ...fields };
      state = applyEvent(state, method, { turnId: 'turn', item });
      report.setMessage(normalizeItem(item, method === 'item/completed')!);
    };
    notify('item/started', 'a', { phase: 'commentary', text: '進捗A' });
    notify('item/started', 'b', { phase: 'commentary', text: '進捗B' });
    notify('item/updated', 'a', {
      phase: 'final_answer',
      text: question ? '選択待ち' : '再起動してください。',
      ...(question && { delivery: 'async', questions: [{}] }),
    });
    notify('item/completed', 'a', {});
    notify('item/completed', 'b', { phase: 'commentary', text: '古い進捗' });
    state = applyEvent(state, 'item/agentMessage/delta', { itemId: 'a', delta: '遅延' });
    report.append('遅延', 'a');
    state = applyEvent(state, 'turn/completed', { turn: { id: 'turn', status: 'completed' } });
    expect(state.completedReportTurnId).toBe('turn');
    expect(reportAnswer(state.items)?.text).toBe(question ? undefined : '再起動してください。');
    report.complete('turn');
    report.complete('turn');
    const id = await reports.session('codex', 's');
    if (question) expect(await readdir(dir)).not.toContain(id);
    else
      expect(
        JSON.parse(await readFile(join(dir, id, 'pending.json'), 'utf8')).events,
      ).toMatchObject([{ result: '再起動してください。' }]);
  },
);

it('OFF後の再ONは次の応答から反映し、依頼の保存設定は独立して扱う', async () => {
  configureHtmlReports(reports);
  const old = beginConversationReport('codex', 's', '依頼1')!;
  old.append('古い回答', 'a');
  reports.cancelPending();
  old.complete('turn');
  const next = beginConversationReport('codex', 's', '依頼2')!;
  next.append('回答', 'b');
  reports.omitActiveRequests();
  next.complete('turn2');
  const id = await reports.session('codex', 's');
  const body = await readFile(join(dir, id, 'pending.json'), 'utf8');
  expect(body).not.toMatch(/依頼1|依頼2|古い回答/u);
  expect(JSON.parse(body).events).toMatchObject([{ result: '回答', requestOmitted: true }]);
});

it.each(['accessToken', 'myDatabasePassword', 'Authorization', 'GITHUB_PAT', 'CLIENT_SECRET'])(
  '区切りのない複合キーの次行を保護する（%s）',
  (key) => {
    const result = cleanReportText('## ' + key + '\n架空値\n\n判断｜確認した');
    expect(result).not.toContain('架空値');
    expect(result).toContain('判断｜確認した');
  },
);

it('旧版で太字だった番号指定を移行しても課題を再開しない', async () => {
  const path = join(dir, 'bold');
  await mkdir(path);
  const file = join(path, 'pending.json');
  await writeFile(
    file,
    JSON.stringify({
      redactionVersion: 1,
      summary: '完了',
      generation: 'a'.repeat(36),
      previous: null,
      prepared: '',
      events: [
        { ...event, id: 'chat:a', result: '残課題｜確認', questionLines: [0] },
        { ...event, id: 'chat:b', result: '解決済み｜**Q01**', questionLines: [] },
      ],
    }),
  );
  await reports.update('bold');
  await reports.update('bold');
  const notes = recordNotes(JSON.parse(await readFile(file, 'utf8')).events);
  expect(notes.pending).toEqual([]);
  expect(notes.decisions[0]).toMatchObject({ id: 'Q01', refs: ['chat:a', 'chat:b'] });
});

it('回答中の断片は確定せず、phaseのない旧版だけ従来の選択を使う', () => {
  const old = { text: '旧版' };
  const fragment = { text: '途中', codexMessageKind: 'answering' as const };
  expect(reportAnswer([old, fragment])).toBeUndefined();
  expect(reportAnswer([old])).toEqual(old);
  expect(reportAnswer([{ ...fragment, reportFinalized: true }])?.text).toBe('途中');
});

it('ターン成功だけでは完了通知のない回答断片を公開しない', async () => {
  configureHtmlReports(reports);
  const report = beginConversationReport('codex', 's', '依頼')!;
  const item = { type: 'agentMessage', id: 'a', phase: 'final_answer', text: '途中' };
  const started = applyEvent(initialChatState, 'turn/started', { turn: { id: 't' } });
  const updated = applyEvent(started, 'item/updated', { turnId: 't', item });
  const done = applyEvent(updated, 'turn/completed', { turn: { id: 't', status: 'completed' } });
  expect(done.successfulTurnSeq).toBe(done.turnCompletionSeq);
  expect(reportAnswer(done.items)).toBeUndefined();
  report.setMessage(normalizeItem(item)!);
  report.complete('t');
  expect(await readdir(dir)).not.toContain(await reports.session('codex', 's'));
});

it.each(['：', ':', '｜'])('行全体の太字は外し、式と課題番号と出典を保つ（%s）', (delimiter) => {
  const tasks = [
    { id: 'T01', result: '**残課題' + delimiter + '2**3**' },
    { id: 'T02', result: '**解決済み' + delimiter + '23**' },
  ];
  expect(recordNotes(tasks).pending).toEqual([{ id: 'Q01', text: '残課題｜2**3', refs: ['T01'] }]);
  const solved = recordNotes([...tasks, { id: 'T03', result: '**解決済み' + delimiter + 'Q01**' }]);
  expect(solved.pending).toEqual([]);
  expect(solved.decisions[0]?.refs).toEqual(['T01', 'T03']);
});
