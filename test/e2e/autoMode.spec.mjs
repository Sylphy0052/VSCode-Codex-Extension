// Autoモードは、設定のファイルが外から書き換わっても、利用者が画面で確かめるまで働かない。
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const NAME = 'agentSessions.autoMode';
const settingsOf = (code) => join(code.dir, 'user/User/settings.json');
const read = (code) => JSON.parse(readFileSync(settingsOf(code), 'utf8'));
/** AIが動かしたスクリプトと同じく、VS Codeを通さずに書き換える。 */
const write = (code, value) =>
  writeFileSync(settingsOf(code), JSON.stringify({ ...read(code), [NAME]: value }));

/** 権限を「確認を省く」にした、新しい会話。 */
async function openTrusting(window) {
  await window.command('Agent Sessions: 新しい会話');
  const chat = await window.frame('.composer textarea');
  await chat.getByLabel('権限').selectOption('trust');
  return chat;
}
const auto = (chat) => chat.getByText('Autoモードなので');
const dialog = (window) =>
  window.page.locator('.monaco-dialog-box', { hasText: 'Autoモードをオンにする？' });
const press = (window, name) => dialog(window).getByRole('button', { name, exact: true }).click();
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

export default {
  '設定のファイルが書き換わると確かめ、断るとオフへ戻す。確かめると、2つのウィンドウで働く': async (
    open,
    shot,
  ) => {
    const one = await open({ replay: true, installed: true });
    const first = await openTrusting(one);
    const path = join(one.dir, 'other.code-workspace');
    writeFileSync(
      path,
      JSON.stringify({ folders: [{ path: 'work' }], settings: { [NAME]: true } }),
    );
    const other = await one.openWindow(path);
    const second = await openTrusting(other);
    await one.focus();

    write(one, true);
    await dialog(one).waitFor();
    await shot('auto-mode-ask');
    await pause(3_000);
    assert.equal((await auto(first).count()) + (await auto(second).count()), 0, '答える前に働いた');
    // 文を打っている間に出て、そのままEnterを押した場合
    await one.page.keyboard.press('Enter');
    await dialog(one).waitFor({ state: 'detached' });
    await pause(3_000);
    assert.notEqual(read(one)[NAME], true, '断っても、設定がオンのまま');
    assert.equal((await auto(first).count()) + (await auto(second).count()), 0, '断った後に働いた');

    write(one, true);
    await dialog(one).waitFor();
    await press(one, 'オンにする');
    await auto(first).waitFor();
    await auto(second).waitFor();
    assert.equal(await dialog(other).count(), 0, '2つめのウィンドウでも聞いた');

    write(one, false);
    await auto(first).waitFor({ state: 'detached' });
    await auto(second).waitFor({ state: 'detached' });
  },

  '開いたリポジトリの設定では、聞きもせず、働きもしない': async (open) => {
    const code = await open({ replay: true });
    mkdirSync(join(code.work, '.vscode'), { recursive: true });
    writeFileSync(join(code.work, '.vscode/settings.json'), JSON.stringify({ [NAME]: true }));
    const chat = await openTrusting(code);
    await pause(3_000);
    assert.equal(await dialog(code).count(), 0);
    assert.equal(await auto(chat).count(), 0);
  },
};
