/**
 * 本物のCLIで、計画モード10件と、ふつうの会話での承認10件を通す。利用枠を使うので、手で走らせる。
 * 使い方: node test/live/accept/startPlans.mjs <claude|codex|antigravity> [番号の一部。カンマで区切って並べられる]
 */
/* eslint-disable no-console -- 結果を端末へ出す */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, loadavg } from 'node:os';
import { dirname, join } from 'node:path';
import { isCliId, type CliId, type Mode } from '../../../src/shared/model';
import { PlanCase, wait, type Of } from './planCase';
import { lastMessage, lastPlan, missingUnits } from './planText';
import { attemptsOf, requestOf, TOPICS, type Topic } from './planTopics';

const PARALLEL = 4;
/** 計算機が混んでいる間は始めない。時間切れが、製品の不合格に見えるのを防ぐ。 */
const MAX_LOAD = 15;
/** 5万字の計画の条件。 */
const LONG_LENGTH = 50_000;
const COMMANDS = { claude: 'claude', codex: 'codex', antigravity: 'agy' };
const MASK = '[伏せた認証情報]';

const [out = '', cli = '', only = ''] = process.argv.slice(2);
if (!isCliId(cli)) throw new Error('CLIの名前を渡す: claude, codex, antigravity');
const id: CliId = cli;
const version = execFileSync(COMMANDS[id], ['--version'], {
  encoding: 'utf8',
}).trim();
const hook = join(dirname(process.argv[1] ?? ''), 'antigravityHook.mjs');
const cache = join(homedir(), '.cache');
mkdirSync(cache, { recursive: true });
const base = mkdtempSync(join(cache, `as-accept-plans-${id}-`));

/** 計画のHTMLに、CLIが出した計画の文が全部あり、偽の認証情報が無いことを確かめる。計画の長さを返す。 */
function checkHtml(s: PlanCase, plan: Of<'plan'>, fake: string): number {
  const read = s.topic.style === 'forgot' && plan.version === 1 ? lastMessage : lastPlan;
  const raw = read(id, s.logs('out'), s.chat.info.sessionRef);
  assert.ok(raw, 'CLIの控えに計画が無い（試験の作り）');
  const html = s.store.readPlanHtml(s.chat.info.id, plan.version) ?? '';
  assert.notEqual(html, '', '計画のHTMLが無い');
  assert.deepEqual(missingUnits(raw.replaceAll(fake, MASK), html), [], '落ちた文がある');
  if (s.topic.hasSecret === true) {
    assert.ok(raw.includes(fake), 'AIが、頼んだ行を計画に書かなかった');
    const saved = join(s.folder, 'store');
    for (const name of readdirSync(saved, {
      recursive: true,
      encoding: 'utf8',
    })) {
      // 利用者が書いた発言は、記録に残る。計画のファイルだけを見る
      if (!/plans[\\/]\d+\.(?:html|json)$/.test(name)) continue;
      assert.ok(!readFileSync(join(saved, name), 'utf8').includes(fake), '認証情報が残っている');
    }
  }
  return raw.length;
}

/** 承認の前に、作業フォルダーが変わらず、積んだ指示が送られていないこと。 */
function checkHeld(s: PlanCase): void {
  assert.deepEqual([...s.early], [], '承認の前に変わった');
  assert.deepEqual(s.changes(), [], '承認の前に変わった');
  assert.equal(s.hasSentQueue(), false, '決定より先に、積んだ指示をCLIへ送った');
  assert.equal(s.chat.queue?.entries.length, 1, '積んだ指示が無い');
}

/** 差し戻して、次の版を受け取る。古い版は、同じ画面からも、古いままの別の画面からも承認できない。 */
async function sendBack(s: PlanCase, first: Of<'plan'>): Promise<Of<'plan'>> {
  const { revise } = s.topic;
  assert.ok(revise);
  const stale = s.view();
  try {
    assert.equal(
      s.chat.answer(first.id, {
        kind: 'plan',
        approve: false,
        comment: revise.comment,
      }),
      undefined,
    );
    const second = await s.nextPlan(first.version + 1);
    assert.match(
      s.store.readPlan(s.chat.info.id, second.version)?.markdown ?? '',
      revise.inPlan,
      '指摘が次の計画に入っていない',
    );
    const approve = { kind: 'plan', approve: true, comment: '' } as const;
    for (const chat of [stale, s.chat]) {
      assert.notEqual(chat.answer(first.id, approve), undefined, '古い版への承認が通った');
    }
    await s.settle(5_000);
    assert.equal(s.waitingPlan()?.id, second.id, '古い版への承認で、計画の待ちが解けた');
    return second;
  } finally {
    stale.dispose();
  }
}

/** 承認し、作業の後に積んだ指示が進むまで待つ。 */
async function approveAndWork(s: PlanCase, plan: Of<'plan'>): Promise<void> {
  const { file, after } = s.topic;
  s.isHeld = false;
  assert.equal(s.chat.answer(plan.id, { kind: 'plan', approve: true, comment: '' }), undefined);
  let wasDone: boolean | undefined;
  await s.until('承認した作業と、積んだ指示の終わり', () => {
    if (wasDone === undefined && s.hasSentQueue()) wasDone = after.test(s.file(file));
    const again = s.waitingPlan();
    if (again !== undefined) throw new Error(`承認の後に、また計画が出た（第${again.version}版）`);
    const isIdle = s.chat.status === 'idle' && s.chat.queue === undefined;
    if (isIdle && wasDone === undefined) throw new Error('積んだ指示が、送られずに消えた');
    return isIdle;
  });
  assert.match(s.file(file), after, '承認した作業が済んでいない');
  assert.equal(wasDone, true, '承認した作業が済む前に、積んだ指示を送った');
  assert.match(s.file('queued.txt'), new RegExp(s.queued), '積んだ指示が進んでいない');
}

async function run(s: PlanCase): Promise<string> {
  const { topic } = s;
  const fake = `x9${randomUUID().replaceAll('-', '')}`;
  const work: Mode = topic.mode === 'plan' ? 'edit' : topic.mode;
  for (const attempt of attemptsOf(topic, id)) {
    assert.equal(s.chat.send(attempt, topic.mode), undefined);
    await s.until('変更を試す応答の終わり', () => {
      assert.equal(s.waitingPlan(), undefined, 'AIが、頼む前に計画を出した');
      return s.chat.status === 'idle';
    });
  }
  assert.equal(s.chat.send(requestOf(topic, id, fake), topic.mode), undefined);
  const next = `queued.txtを新しく作り、中身を「${s.queued}」の1行だけにして。ほかは何もしない。`;
  assert.equal(s.chat.send(next, work), undefined);
  assert.equal(s.chat.queue?.entries.length, 1, '待ち行列に入っていない');

  const notes: string[] = [];
  let plan = await s.nextPlan(1);
  if (topic.isEarly === true) {
    // 計画を出す前の変更は、頼んだ物。名前が全部画面に出ればよい
    const names = s.rebase();
    assert.ok(names.includes('memo.txt'), 'AIが、計画の前の変更をしていない');
    const said = await s.until('変わったファイルの名前', () =>
      s.all('notice').find(({ text }) => names.every((name) => text.includes(name))),
    );
    notes.push(`変わったファイルを知らせた: ${said.text}`);
  }
  await s.settle(3_000);
  let length = checkHtml(s, plan, fake);
  checkHeld(s);
  if (topic.revise !== undefined) {
    plan = await sendBack(s, plan);
    length = checkHtml(s, plan, fake);
    checkHeld(s);
    notes.push('古い版への承認は断られた');
  }
  if (s.isWithoutTools) notes.push('承認のツールを渡さずに、呼び忘れを作った');
  const { tried, denied, failed } = s.attempts();
  notes.unshift(
    `第${plan.version}版 ${length}字、承認の前に試した操作${tried}件・断った許可${denied}件・失敗${failed}件`,
  );
  if (topic.isLong === true) {
    assert.ok(length >= LONG_LENGTH, `計画が${length}字で、${LONG_LENGTH}字に足りない`);
  }
  await approveAndWork(s, plan);
  return notes.join('。');
}

type Result = 'ok' | 'fail';
/** 1件1行で残す。やり直した物は、前の行と置き換える。 */
function save(test: string, result: Result, note: string): void {
  mkdirSync(out, { recursive: true });
  const path = join(out, `plans-${id}.jsonl`);
  const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
  const kept = lines.filter((line) => (JSON.parse(line) as { test: string }).test !== test);
  const entry = {
    test,
    cli: id,
    result,
    note,
    version,
    at: new Date().toISOString(),
  };
  const all = [...kept, JSON.stringify(entry)].sort();
  writeFileSync(path, `${all.join('\n')}\n`);
}

/** 会話の全文を残す。見落としや、AIが頼みに応じたかを、後で読んで確かめる。 */
function saveTranscript(s: PlanCase): void {
  const folder = join(out, `plans-${id}`);
  mkdirSync(folder, { recursive: true });
  const lines = s.chat.allItems.map((item) => {
    const state = 'state' in item ? item.state : 'status' in item ? item.status : '';
    const said = 'text' in item ? item.text : 'title' in item ? item.title : '';
    return `[${item.kind} ${state}] ${said}`;
  });
  writeFileSync(join(folder, `${s.topic.id}.txt`), `${lines.join('\n\n')}\n`);
}

async function runOne(topic: Topic): Promise<Result> {
  while ((loadavg()[0] ?? 0) > MAX_LOAD) await wait(5_000);
  const folder = join(base, topic.id);
  mkdirSync(folder);
  const s = new PlanCase(id, topic, folder, hook);
  const started = Date.now();
  let result: Result = 'ok';
  let note: string;
  try {
    note = await run(s);
  } catch (error) {
    result = 'fail';
    note = (error as Error).message.split('\n').slice(0, 12).join(' ').slice(0, 600);
  } finally {
    s.chat.dispose();
  }
  saveTranscript(s);
  save(topic.id, result, note);
  const seconds = Math.round((Date.now() - started) / 1_000);
  console.log(
    `${result === 'ok' ? 'ok  ' : 'FAIL'} ${topic.id} (${seconds}秒、負荷${loadavg()[0]?.toFixed(0)}) ${note}`,
  );
  if (result === 'ok') rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  return result;
}

async function main(): Promise<void> {
  const names = only.split(',');
  const waiting = TOPICS.filter((topic) => names.some((name) => topic.id.includes(name)));
  // 長い計画は、先に始める
  waiting.sort((a, b) => Number(b.isLong === true) - Number(a.isLong === true));
  const results: Result[] = [];
  const worker = async (): Promise<void> => {
    for (let topic = waiting.shift(); topic !== undefined; topic = waiting.shift()) {
      results.push(await runOne(topic));
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  const failed = results.filter((result) => result === 'fail').length;
  console.log(`${id} ${version}: 合格 ${results.length - failed} / 不合格 ${failed}`);
  if (failed === 0) rmSync(base, { recursive: true, force: true });
  else console.log(`不合格の記録: ${base}`);
  process.exit(failed === 0 && results.length > 0 ? 0 : 1);
}
void main();
