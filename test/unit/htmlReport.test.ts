import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HtmlReports, configureHtmlReports, reportChat } from '../../src/htmlReport';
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
