// 隔離したVS Codeの画面で、計画の差し戻し→再起動→承認→過去の計画を開く、を本物のCLIで通す。
// 使い方: npm run build && xvfb-run -a node test/live/accept/planRestart.mjs <claude|codex|antigravity>
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { launch } from '../../e2e/harness.mjs';
import { cliOf, createResults, prepareWork, until, wrapCli } from './plansKit.mjs';

const LIMIT_MS = 170_000;
const cli = cliOf(process.argv[2]);
const results = createResults('plans', cli);
const wrapper = wrapCli(cli);
const settings = {
  [`agentSessions.${cli}.path`]: wrapper.path,
  'agentSessions.autoTitle': false,
};
let code = await launch({ settings });
const { dir, work } = code;
prepareWork(work);
const file = (name) =>
  existsSync(join(work, name)) ? readFileSync(join(work, name), 'utf8') : undefined;
const names = () => readdirSync(work, { recursive: true }).sort().join('\n');
const shot = (name) => code.page.screenshot({ path: results.shotPath(`restart-${name}`) });
/** 計画の画面に見えている、計画の全文。 */
const textOf = (frame) => frame.frameLocator('iframe').locator('body').innerText();
const planTab = (version) => code.page.locator('.tab', { hasText: `計画 第${version}版` });
/** CLIへ渡した文に、この語があるか。 */
const wasGiven = (word) => wrapper.pidOf(word) !== undefined;

async function firstPlan(before) {
  await code.command('Agent Sessions: 新しい会話');
  const chat = await code.frame('.composer textarea');
  await chat.getByLabel('使うCLI').selectOption(cli);
  await chat.getByLabel('権限').selectOption('plan');
  const box = chat.locator('.composer textarea');
  await box.fill('greeting.txtの1行目をbyeに変える計画を出して。質問はしない。');
  await box.press('Enter');
  await box.fill('queued.txtを作り、中身を「queued-ui」の1行だけにして。ほかは何もしない。');
  await chat.getByRole('button', { name: '待ち行列に入れる' }).click();
  await until('第1版', () => chat.locator('.msg.plan').first().isVisible(), LIMIT_MS);
  const plan = await code.frame('.plan textarea');
  await plan.frameLocator('iframe').locator('h1').waitFor();
  assert.equal(names(), before, '承認の前に、ファイルが増えた');
  await plan.locator('textarea').fill('byeではなくfarewellに変える計画にして。');
  await plan.getByRole('button', { name: '差し戻す' }).click();
  await until('第2版', () => planTab(2).isVisible(), LIMIT_MS);
  await planTab(2).click();
  const second = await code.frame('.plan textarea');
  await second.frameLocator('iframe').getByText('farewell').first().waitFor();
  const text = await textOf(second);
  // 古い版は、開けるが、承認できない
  await second.getByLabel('版').selectOption('1');
  await second.getByRole('button', { name: '最新の版を見る' }).waitFor();
  assert.equal(await second.getByRole('button', { name: '承認して進める' }).count(), 0);
  await second.getByRole('button', { name: '最新の版を見る' }).click();
  await second.getByRole('button', { name: '承認して進める' }).waitFor();
  return text;
}

/** 開き直した後、「いま」に出た同じ計画を承認する。 */
async function approveAfterRestart(text) {
  const status = code.page.locator('[id="Sylphy0052.vscode-codex-extension.agentSessions.status"]');
  await status.getByText('要対応 1').waitFor({ timeout: 60_000 });
  await status.click();
  const now = await code.frame('.now');
  await now.getByText('計画の第2版で進めてよいか').waitFor();
  assert.equal(await textOf(now), text, '再起動の後の計画が、前と違う');
  assert.equal(file('greeting.txt'), 'hello\n', '承認の前に変わった');
  assert.equal(wasGiven('queued-ui'), false, '決定より先に、積んだ指示を送った');
  await shot('now');
  await now.getByRole('button', { name: '承認して進める' }).click();
  await until(
    '承認した作業',
    async () => {
      const allow = now.getByRole('button', { name: '許可する', exact: true });
      const next = now.getByRole('button', { name: '次の1件へ' });
      if (await next.isVisible()) await next.click({ timeout: 2_000 }).catch(() => {});
      if (await allow.isVisible()) await allow.click({ timeout: 2_000 }).catch(() => {});
      return file('greeting.txt')?.trim() === 'farewell';
    },
    LIMIT_MS,
  );
  await until('作業の終わり', async () => /作業中 0/.test(await status.innerText()), LIMIT_MS);
}

/** 過去の計画から、承認した版を開く。承認したときと同じ中身が出る。 */
async function openPast(text) {
  await code.command('View: Close All Editors');
  await code.command('Agent Sessions: 過去の計画を開く');
  const plans = await code.frame('.plans .item');
  const second = plans.locator('.item', { hasText: '第2版' });
  await second.getByText('承認した').waitFor();
  await second.getByText('終わった').waitFor({ timeout: 60_000 });
  await plans.locator('.item', { hasText: '第1版' }).getByText('差し戻した').waitFor();
  await shot('past');
  await second.click();
  const plan = await code.frame('.plan header');
  await plan.getByText(/承認済み/).waitFor();
  await plan.frameLocator('iframe').getByText('farewell').first().waitFor();
  assert.equal(await textOf(plan), text, '過去の計画の中身が、承認したときと違う');
  await shot('opened');
}

let step = '差し戻し';
try {
  const text = await firstPlan(names());
  step = '再起動';
  await code.close();
  code = await launch({ dir, settings });
  step = '承認';
  await approveAfterRestart(text);
  step = '過去の計画';
  await openPast(text);
  results.save(
    'restart01',
    'ok',
    `差し戻し→再起動→承認→過去の計画。3回とも同じ${text.length}字が出た。古い版に承認のボタンは無い`,
  );
} catch (error) {
  await shot('fail').catch(() => {});
  const note = `${step}: ${error.message.replace(/\s+/g, ' ').slice(0, 400)}`;
  results.save('restart01', 'fail', note);
} finally {
  await code.close().catch(() => {});
  code.remove();
  wrapper.remove();
}
if (!results.finish()) process.exitCode = 1;
process.exit();
