import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HtmlReports, prepareFinish } from '../../src/htmlReport';
import * as render from '../../src/htmlReportRender';

let root: string;
let dir: string;
let reports: HtmlReports;
const warn = vi.fn();
const first = { id: '1', title: '完了', result: '結果', at: '2026-12-14' };
const change = { events: [first], summary: '初版' };
const figures = [{ title: '図', description: '採用済み' }];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'report-finish-'));
  dir = join(root, 'run');
  warn.mockClear();
  reports = new HtmlReports(
    root,
    root,
    () => true,
    () => false,
    warn,
  );
  await mkdir(join(root, 'assets'));
  await writeFile(join(root, 'assets', 'report.src.html'), '雛形');
  vi.spyOn(render, 'renderReport').mockImplementation((_template, events, summary, images) =>
    JSON.stringify({ events, summary, images }),
  );
  await reports.update('run', change);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

it('移行前、未反映分あり、外部編集では仕上げを開始しない', async () => {
  const path = join(dir, 'source.json');
  const source = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ ...source, redactionVersion: 1 }));
  await expect(prepareFinish(dir)).rejects.toThrow('移行');
  await reports.update('run', change);
  const job = await prepareFinish(dir);
  expect(await job.current()).toBe(true);
  await writeFile(join(dir, 'report.html'), '外部編集');
  await expect(job.current()).rejects.toThrow('外部編集');
  await reports.update('run', { ...change, events: [{ ...first, id: '2' }] });
  expect(await readFile(join(dir, 'report.html'), 'utf8')).toBe('外部編集');
  await writeFile(join(dir, 'report.html'), await readFile(join(job.folder, 'report.html')));
  await expect(prepareFinish(dir)).rejects.toThrow('更新');
});

it('同じ版の再依頼と追記後の古い候補を区別し、不正な候補でも採用済みの図と本文を保つ', async () => {
  const old = await prepareFinish(dir);
  const job = await prepareFinish(dir);
  expect(await old.current()).toBe(false);
  await writeFile(join(job.folder, 'finish.json'), JSON.stringify(figures));
  await reports.update('run');
  const html = () => readFile(join(dir, 'report.html'), 'utf8');
  expect(await html()).toContain('採用済み');
  const next = await prepareFinish(dir);
  const candidate = join(next.folder, 'finish.json');
  await writeFile(candidate, '{');
  await reports.update('run');
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('候補'));
  await reports.update('run', { events: [{ ...first, id: '2' }], summary: '追記' });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('報告が変わりました'));
  expect(await html()).toContain('追記');
  expect(await next.current()).toBe(false);
  await writeFile(candidate, JSON.stringify([{ title: '図', description: '古い候補' }]));
  await reports.update('run');
  expect(await html()).toContain('採用済み');
  expect(await html()).not.toContain('古い候補');
});

it('生成元だけの外部編集と送信待ちの控えの編集を検出する', async () => {
  const job = await prepareFinish(dir);
  await writeFile(join(job.folder, 'source.json'), '{}');
  expect(await job.current()).toBe(false);
  const file = join(dir, 'source.json');
  const source = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...source, summary: '外部編集' }));
  await expect(prepareFinish(dir)).rejects.toThrow('外部編集');
  await expect(job.current()).rejects.toThrow('外部編集');
  await reports.update('run');
  expect(await readFile(join(dir, 'report.html'), 'utf8')).not.toContain('外部編集');
});

it('画像の宣言に合わない候補では採用済みの図を置き換えない', async () => {
  const job = await prepareFinish(dir);
  const image =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  await writeFile(join(job.folder, 'finish.json'), JSON.stringify([{ ...figures[0], image }]));
  await reports.update('run');
  const next = await prepareFinish(dir);
  for (const invalid of ['data:image/png;base64,AAAA', image.replace('O+ip1s', 'O+jRZk')]) {
    warn.mockClear();
    await writeFile(
      join(next.folder, 'finish.json'),
      JSON.stringify([{ ...figures[0], image: invalid }]),
    );
    await reports.update('run');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('候補'));
    expect(await readFile(join(dir, 'report.html'), 'utf8')).toContain(image);
  }
});
