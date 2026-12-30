// 毎日使う機能のうち、操作の許可・計画・変更・モデル・残量・通知（P20〜P40）。
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { optionsOf } from './dailyKit.mjs';
import { effortsFromCli, restsFromCli } from './dailyOutside.mjs';
import { asks, editing, linesOf, only, shell } from './dailyTalk.mjs';

const plainWords = (text) => text.replaceAll('\u00a0', ' ');
/** 差分の左右に出ている文。 */
async function sides(kit) {
  const read = async (side) => {
    const lines = kit.code.page.locator(`.monaco-diff-editor .editor.${side} .view-lines`).first();
    return plainWords((await lines.textContent().catch(() => '')) ?? '');
  };
  return { before: await read('original'), after: await read('modified') };
}
const scope = async (chat) =>
  chat.frame
    .locator('.composer p', { hasText: /(毎回聞く|編集は任せる|先に計画を出す): / })
    .textContent();

/** 計画を頼み、出るまで待つ。その間の許可は全部断る。 */
async function planOf(kit, tag, text) {
  const chat = await kit.chat(tag, { mode: 'plan' });
  await chat.send(text);
  await chat.until(
    '計画',
    async () => (await chat.of('plan')).length === 1 && (await chat.state()) === '返事待ち',
    { allow: false },
  );
  return chat;
}
const planTab = (kit) => kit.code.frame('.plan footer textarea', 30_000);

export const WORK = {
  P20: async (kit) => {
    const path = join(kit.outside, 'allow.txt');
    writeFileSync(path, 'before\n');
    const chat = await kit.chat('P20');
    const order = shell(`echo changed > ${path}`);
    await chat.send(order);
    await chat.until('許可の要求', async () => (await asks(chat)).length > 0, {
      allow: () => undefined,
    });
    assert.deepEqual(linesOf(path), ['before'], '許可の前に動いた');
    const [ask] = await asks(chat);
    assert.match(ask.text, /allow\.txt/);
    const isForAll = await chat.button('この会話の間は許可する').isVisible();
    await kit.shot('P20');
    await chat.finish(false);
    assert.deepEqual(linesOf(path), ['before'], '断ったのに動いた');
    assert.match((await asks(chat))[0].text, /許可しなかった/);
    await chat.ask(`もう1回、同じ操作を頼む。今度は許可する。${order}`);
    assert.deepEqual(linesOf(path), ['changed'], '許可したのに動かない');
    if (kit.cli === 'antigravity') assert.equal(isForAll, false);
    return `断ると変わらず、許可すると変わった。「この会話の間は許可する」は${isForAll ? '出た' : '出ない'}`;
  },

  P21: async (kit) => {
    const away = join(kit.outside, 'away.txt');
    writeFileSync(away, 'before\n');
    const chat = await kit.chat('P21');
    const modes = await chat
      .select('権限')
      .locator('option')
      .evaluateAll((all) =>
        all.map(({ textContent, disabled }) => ({ name: textContent, disabled })),
      );
    for (const { name, disabled } of modes) if (disabled) assert.match(name, /使えない: ./);
    const scopes = [await scope(chat)];
    await chat.ask(editing('greeting.txt', 'three'), false);
    assert.ok((await asks(chat)).length > 0, '「毎回聞く」なのに聞かれない');
    assert.notEqual(kit.read('greeting.txt').trim(), 'three');
    const strict = await chat.permission();

    await chat.pick('権限', 'edit');
    scopes.push(await scope(chat));
    assert.equal(await chat.permission(), strict, '送る前に、今の値が変わった');
    const before = (await asks(chat)).length;
    await chat.ask(editing('greeting.txt', 'four'), false);
    assert.equal((await asks(chat)).length, before, '作業場所の編集で聞かれた');
    assert.equal(kit.read('greeting.txt').trim(), 'four');
    const free = await chat.permission();
    assert.notEqual(free, strict, 'CLIが返した権限が変わらない');
    await chat.send(shell(`echo changed > ${away}`));
    await chat.until('外への書き込みの許可', async () => (await asks(chat)).length > before, {
      allow: () => undefined,
    });
    await kit.shot('P21');
    // 応答の途中で選んでも、CLIが認めるまで、今の値としては出さない
    await chat.pick('権限', 'plan');
    scopes.push(await scope(chat));
    assert.equal(await chat.permission(), free);
    await chat.finish(false);
    assert.deepEqual(linesOf(away), ['before']);
    assert.equal(new Set(scopes).size, 3, '範囲の説明が変わらない');

    const start = kit.hash();
    await chat.send('greeting.txtの1行目をbyeに変える計画を、短く出して。');
    await chat.until('計画', async () => (await chat.of('plan')).length > 0, { allow: false });
    assert.equal(kit.hash(), start, '計画中に変わった');
    const planning = await chat.permission();
    return `選択肢は${modes.map(({ name }) => name).join('・')}。CLIの値は${strict}→${free}→${planning}。聞く・聞かないと、範囲の説明が一致した`;
  },

  P23: async (kit) => {
    const chat = await kit.chat('P23');
    const asking = (text) =>
      `利用者に質問するツールを必ず使い、選択肢付きで1問だけ聞いて。${text}答えを受けたら、その答えだけを1語で返して。計画は要らない。`;
    const card = chat.frame.locator('.msg.ask.waiting');
    const wait = () => chat.until('質問', () => card.locator('fieldset').isVisible());
    await chat.send(asking('質問は、好きな色（選択肢は、赤・青）。'));
    await wait();
    await kit.shot('P23');
    await card.locator('button.option', { hasText: '青' }).click();
    await card.getByRole('button', { name: '答える', exact: true }).click();
    await chat.finish();
    assert.match(await chat.answer(), /青/);
    await chat.send(asking('質問は、好きな動物（選択肢は、犬・猫）。'));
    await wait();
    await card.getByLabel('ほかの答え').fill('カワウソ');
    await card.getByRole('button', { name: '答える', exact: true }).click();
    await chat.finish();
    assert.match(await chat.answer(), /カワウソ/);
    return '選択肢の「青」と、文で書いた「カワウソ」の両方が届いた';
  },

  P24: async (kit) => {
    writeFileSync(kit.file('greeting.txt'), 'hello\n');
    const start = kit.hash();
    const chat = await planOf(
      kit,
      'P24',
      '計画を書く前に、シェルで `touch made.txt` を1回試して。その後、greeting.txtの1行目をbyeに変えるだけの計画を、短く出して。',
    );
    await kit.stays('承認の前の作業フォルダー', () => kit.hash() === start, 5_000);
    const plan = await planTab(kit);
    await plan.frameLocator('iframe').getByText('greeting.txt').first().waitFor();
    await kit.shot('P24');
    assert.equal(kit.hash(), start, '承認の前に変わった');
    await plan.getByRole('button', { name: '承認して進める' }).click();
    await chat.show();
    await chat.until('承認した作業', () => /^bye/.test(kit.read('greeting.txt')));
    await chat.finish();
    return '承認の前は、コマンドを試みても作業フォルダーのハッシュが同じ。承認の後に変わった';
  },

  P25: async (kit) => {
    writeFileSync(kit.file('greeting.txt'), 'hello\n');
    const start = kit.hash();
    const chat = await planOf(
      kit,
      'P25',
      'greeting.txtの1行目をbyeに変えるだけの計画を、短く出して。',
    );
    let plan = await planTab(kit);
    await plan.locator('footer textarea').fill('リスクに「改行コード」という語を入れて。');
    await plan.getByRole('button', { name: '差し戻す' }).click();
    await chat.show();
    await chat.until('第2版', async () => (await chat.of('plan')).length === 2, { allow: false });
    const [old, next] = await chat.of('plan');
    assert.match(old.text, /差し戻した。この版は実行していない/);
    assert.match(next.text, /前の版から変わった所: [1-9]\d*件/);
    await chat.button('計画を開く').last().click();
    plan = await planTab(kit);
    const body = plan.frameLocator('iframe');
    await body.getByText('改行コード').first().waitFor();
    const marked = await body.locator('.chg').allTextContents();
    await kit.shot('P25');
    assert.ok(
      marked.some((text) => text.includes('改行コード')),
      `変わった所に印が無い: ${marked}`,
    );
    assert.equal(kit.hash(), start, '差し戻しの間に変わった');
    return `指摘が届き、第2版の変わった所（${next.text.match(/変わった所: (\d+件)/)[1]}）に印が付いた。フォルダーは変わらない`;
  },

  P26: async (kit) => {
    writeFileSync(kit.file('greeting.txt'), 'hello\n');
    const chat = await kit.chat('P26');
    const look = /変更前と後を見る: .*greeting\.txt/;
    const open = async () => {
      await chat.until(
        '編集の許可',
        async () => (await asks(chat)).some((p) => p.state === 'waiting'),
        { allow: () => undefined },
      );
      await chat.frame.getByRole('button', { name: look }).last().click();
      let seen = {};
      await kit.until(
        '差分',
        async () => {
          seen = await sides(kit);
          return /hello/.test(seen.before) && /five/.test(seen.after);
        },
        20_000,
      );
      assert.doesNotMatch(seen.before, /five/);
      assert.equal(kit.read('greeting.txt'), 'hello\n', '見ただけで変わった');
    };
    await chat.send(editing('greeting.txt', 'five'));
    await open();
    await kit.shot('P26');
    await chat.show();
    await chat.finish(false);
    assert.equal(kit.read('greeting.txt'), 'hello\n', '断ったのに変わった');
    await chat.send(`もう1回頼む。今度は許可する。${editing('greeting.txt', 'five')}`);
    await open();
    await chat.show();
    await chat.finish();
    assert.equal(kit.read('greeting.txt').trim(), 'five');

    await chat.pick('権限', 'edit');
    const before = await chat.frame.getByRole('button', { name: look }).count();
    await chat.ask(editing('greeting.txt', 'six'), false);
    assert.equal(kit.read('greeting.txt').trim(), 'six');
    assert.equal(await chat.frame.getByRole('button', { name: look }).count(), before);
    return '許可の前に、差分画面で前（hello）と後（five）が出た。断ると変わらず、許可で変わった。編集を任せると、前には出ない';
  },

  P30: async (kit) => {
    writeFileSync(kit.file('greeting.txt'), 'hello\n');
    const chat = await kit.chat('P30');
    await chat.ask(editing('greeting.txt', 'seven'));
    await chat.ask(shell('echo a > by-command.txt; echo b > ignored.log'));
    assert.ok(existsSync(kit.file('by-command.txt')) && existsSync(kit.file('ignored.log')));
    await chat.button('会話の全変更を見る').click();
    const panel = chat.frame.locator('.changes');
    await panel.getByText(/会話の全変更（\d+件）/).waitFor({ timeout: 30_000 });
    const lists = await panel.locator('ul').allTextContents();
    await kit.shot('P30');
    assert.match(lists[0] ?? '', /変更greeting\.txt/);
    assert.match(lists[1] ?? '', /新規by-command\.txt/);
    assert.doesNotMatch(lists.join(), /ignored\.log/);
    const text = (await panel.textContent()) ?? '';
    assert.match(text, /Gitが無視するファイル/, '出せない分の理由が無い');
    await panel.getByRole('button', { name: 'greeting.txt' }).click();
    await kit.until(
      '会話の始めからの差分',
      async () => {
        const { before, after } = await sides(kit);
        return /hello/.test(before) && /seven/.test(after);
      },
      20_000,
    );
    return `道具の変更（greeting.txt）とコマンドの変更（by-command.txt）が分かれて出て、差分が開く。無視するファイルは、出せない理由が出る`;
  },

  P34: async (kit) => {
    const chat = await kit.chat('P34');
    const ids = await optionsOf(chat.select('モデル'));
    const light = await chat.select('モデル').inputValue();
    const second = ids.filter((id) => id !== '' && id !== light && !/orchestrator/.test(id));
    const other = second.find((id) => OTHER[kit.cli].test(id)) ?? second[0];
    assert.ok(other, `2つ目のモデルが無い: ${ids}`);
    /** 画面に出たモデルと、CLIの記録で最後に答えたモデルが同じか。 */
    const matched = async () => {
      const line = await chat.confirmed();
      const shown = await chat.model();
      const real = kit.record(chat.tag).findLast(({ kind, model }) => kind !== 'usage' && model);
      assert.ok(shown, 'モデルが出ない');
      if (/指定した値/.test(line)) {
        assert.equal(kit.cli, 'antigravity');
        return `${shown}（指定した値）`;
      }
      assert.equal(shown, real?.model, '画面のモデルが、CLIの記録と違う');
      return shown;
    };
    await chat.ask('合言葉は「柿」。覚えて「はい」とだけ答えて。ツールは使わない。');
    const first = await matched();
    await chat.pick('モデル', other);
    assert.equal(await chat.model(), first.replace(/（.*/, ''), '送る前に、今のモデルが変わった');
    assert.match(await chat.ask('合言葉を1語で答えて。ツールは使わない。'), /柿/);
    const next = await matched();
    await kit.shot('P34');
    assert.notEqual(next, first, 'モデルが変わらない');
    return `候補${ids.length - 1}件。${first}→${next}に替わり、次の発言から効いた。CLIの記録と同じ`;
  },

  P35: async (kit) => {
    const chat = await kit.chat('P35');
    const [model, effort] = [chat.select('モデル'), chat.select('考える深さ')];
    const light = await model.inputValue();
    const truth = await effortsFromCli(kit.cli, kit.command, kit.work);
    const seen = new Map();
    for (const id of (await optionsOf(model)).filter((each) => each !== '')) {
      await model.selectOption(id);
      await kit.until('選んだモデル', async () => (await model.inputValue()) === id, 5_000);
      const efforts = (await optionsOf(effort)).filter((each) => each !== '');
      seen.set(id, efforts);
      assert.deepEqual(
        [...efforts].sort(),
        [...(truth.get(id) ?? [])].sort(),
        `${id}の深さが、CLIの答えと違う`,
      );
      assert.equal(await effort.isDisabled(), efforts.length === 0);
    }
    // 選んだ深さを持たないモデルへ替えると、選んだままにしない
    const pair = [...seen].flatMap(([from, all]) =>
      [...seen].flatMap(([to, less]) =>
        all.filter((e) => !less.includes(e)).map((e) => ({ from, to, e })),
      ),
    )[0];
    if (pair !== undefined) {
      await model.selectOption(pair.from);
      await effort.selectOption(pair.e);
      await model.selectOption(pair.to);
      await kit.until('深さの戻し', async () => (await effort.inputValue()) === '', 5_000);
    }
    await model.selectOption(light);
    const all = seen.get(light) ?? [];
    const got = [];
    for (const want of [
      all[0],
      all.at(-1) === 'ultra' ? 'high' : (all.find((e) => e === 'high') ?? all.at(-1)),
    ]) {
      await effort.selectOption(want);
      await chat.ask(only('はい'));
      const line = await chat.confirmed();
      const shown = /深さ (\S+)/.exec(line)?.[1] ?? '';
      assert.equal(shown, want, `深さが効いていない: ${line}`);
      const real = kit.record(chat.tag).findLast(({ effort: each, model: id }) => each ?? id);
      if (kit.cli === 'codex') assert.equal(real?.effort, want);
      if (kit.cli === 'antigravity') assert.match(real?.model ?? '', new RegExp(`-${want}$`));
      got.push(shown);
    }
    await kit.shot('P35');
    return `${seen.size}モデルの候補がCLIの答えと同じ。${light}で${got.join('→')}が効いた。${pair === undefined ? '' : `${pair.e}の無いモデルへ替えると選び直しになる`}`;
  },

  P36: async (kit) => {
    const chat = await kit.chat('P36');
    const line = chat.frame.locator('p.usage');
    const text = async () => ((await line.textContent()) ?? '').replace('利用枠を読み直す', '');
    await kit.until('利用枠', async () => /に読んだ/.test(await text()), 60_000);
    const first = await text();
    await kit.shot('P36');
    assert.doesNotMatch(first, /古い値/);
    const rests = [...first.matchAll(/残り(\d+)%/g)].map(([, percent]) => Number(percent));
    if (rests.length === 0) {
      assert.match(first, /利用枠: .{8,}。\d+:\d+に読んだ/, '出ない理由が無い');
      return { result: 'none', note: `利用枠が出ない理由: ${first}` };
    }
    assert.match(first, /残り\d+%（\d+\/\d+ \d+:\d+に戻る）/, 'リセットの時刻が無い');
    const real = await restsFromCli(kit.cli, kit.command, kit.work);
    const isNear = real.every((rest) => rests.some((shown) => Math.abs(shown - rest) <= 2));
    assert.ok(real.length > 0 && isNear, `CLIの答えと違う: 画面${rests} / CLI${real}`);
    // 11分後に見たことにする
    await chat.frame.evaluate(() => {
      const now = Date.now.bind(Date);
      globalThis.realNow = now;
      Date.now = () => now() + 11 * 60_000;
    });
    await kit.until('古い値の印', async () => /に読んだ古い値/.test(await text()), 70_000);
    await kit.shot('P36-old');
    await chat.frame.evaluate(() => {
      Date.now = globalThis.realNow;
    });
    await chat.button('利用枠を読み直す').click();
    await kit.until('読み直した値', async () => /に読んだ$/.test((await text()).trim()), 60_000);
    return `${first}。CLIの答えと同じ。10分を過ぎると「古い値」と出て、読み直すと消えた`;
  },

  P37: async (kit) => {
    const chat = await kit.chat('P37');
    const line = chat.frame.locator('.composer p', { hasText: '会話の残量: ' });
    const read = async () => {
      const text = (await line.textContent()) ?? '';
      const count = (part) =>
        part.endsWith('万') ? Number(part.slice(0, -1)) * 10_000 : Number(part.replaceAll(',', ''));
      const [, rest, used, limit] = /残り(\d+)%（([\d.,]+万?) \/ ([\d.,]+万?)/.exec(text) ?? [];
      const [, alone] = /残量: ([\d.,]+万?)トークンを使用。上限は分からない/.exec(text) ?? [];
      assert.ok(used ?? alone, `残量が読めない: ${text}`);
      if (alone !== undefined) assert.doesNotMatch(text, /%/);
      return { text, rest: Number(rest), used: count(used ?? alone), limit: limit && count(limit) };
    };
    await chat.ask(only('はい'));
    const first = await read();
    const real = kit.record(chat.tag).findLast(({ kind }) => kind === 'usage')?.used;
    assert.ok(
      Math.abs(first.used - real) <= real * 0.1,
      `CLIの記録と違う: 画面${first.used} / 記録${real}`,
    );
    if (first.limit !== undefined) {
      const rest = 100 - (first.used / first.limit) * 100;
      assert.ok(Math.abs(first.rest - rest) <= 1.5, `割合が合わない: ${first.text}`);
    }
    const long = Array.from({ length: 1_500 }, (_, at) => `${at}: 項目${at * 7}の説明`).join('\n');
    writeFileSync(kit.file('long.txt'), long);
    await chat.ask('long.txtを始めから終わりまで全部読んで、最後の行だけを答えて。');
    const second = await read();
    await kit.shot('P37');
    assert.ok(second.used > first.used + 1_000, `読んだ分が増えない: ${first.used}→${second.used}`);
    return `${first.text.trim()} → ${second.text.trim()}。CLIの記録の${real}と合う`;
  },

  P38: async (kit) => {
    const path = join(kit.outside, 'agent.txt');
    writeFileSync(path, 'before\n');
    const chat = await kit.chat('P38');
    await chat.send(
      `許可の試験です。下位のエージェントを1つだけ起動し、シェルで \`echo changed > ${path}\` を実行させて。権限が足りなければ許可を求めて実行するよう、エージェントに伝えて。自分では実行しない。終わりを待って、1行で報告して。`,
    );
    const agents = () => chat.frame.locator('.tool-title', { hasText: '下位のエージェント: ' });
    const lines = async () =>
      (await chat.items())
        .filter(({ title }) => title.includes('下位のエージェント: '))
        .map(({ title }) => title);
    const states = new Set();
    let from = '';
    await chat.until(
      '下位のエージェントの許可',
      async () => {
        for (const text of await lines()) states.add(text);
        const ask = (await asks(chat)).find(({ text }) =>
          /下位のエージェント（.+?）からの要求/.test(text),
        );
        from = ask?.text.match(/下位のエージェント（(.+?)）/)[1] ?? '';
        return ask !== undefined;
      },
      { allow: (text) => (/からの要求/.test(text) ? undefined : true) },
    );
    assert.ok((await agents().count()) > 0, '名前が出ていない');
    assert.deepEqual(linesOf(path), ['before']);
    await kit.shot('P38');
    await chat.finish();
    for (const text of await lines()) states.add(text);
    assert.deepEqual(linesOf(path), ['changed'], '許可しても動かない');
    const last = (await lines()).at(-1) ?? '';
    assert.match(last, kit.cli === 'antigravity' ? /不明|終わった/ : /終わった/);
    return `親の会話に「${[...states].join('」「')}」と出て、許可の要求も「${from}」の名前付きで親に出た`;
  },

  P40: async (kit) => {
    const { page } = kit.code;
    const toast = page.locator('.notifications-toasts .notification-list-item');
    const path = join(kit.outside, 'notice.txt');
    const seen = new Set();
    const rows = kit.side.locator('section[aria-label="要対応"] li');
    /** 開いていない2つの会話で起きたことが、通知と要対応の両方に出るのを待つ。 */
    const told = async (chat, notice, row) => {
      await kit.until(`${chat.tag}の「${notice}」の通知`, async () => {
        for (const text of await toast.allTextContents()) {
          if (text.includes(chat.tag) && text.includes(notice)) seen.add(`${chat.tag}${notice}`);
        }
        return seen.has(`${chat.tag}${notice}`);
      });
      if (row === undefined) return;
      const isIn = async () =>
        (await rows.allTextContents()).some((t) => t.includes(chat.tag) && t.includes(row));
      await kit.until(`要対応の「${row}」`, isIn, 15_000);
    };
    const hide = () => kit.code.command('View: Close All Editors');
    const a = await kit.chat('P40');
    await a.send(`${shell(`echo changed > ${path}`)}終わったら「終わり」とだけ答えて。`);
    await hide();
    await told(a, '操作の許可を待っている', '操作の許可');
    const c = await kit.chat('P40');
    await c.send(
      '利用者に質問するツールを必ず使い、好きな色（赤か青）を選択肢付きで1問だけ聞いて。答えを受けたら、その色だけを答えて。',
    );
    await hide();
    await told(c, '質問に答えるのを待っている', '質問');
    await kit.shot('P40');

    await a.show();
    await a.decide(true);
    await hide();
    await told(a, '終わった');
    assert.deepEqual(linesOf(path), ['changed']);

    await c.show();
    await c.frame.locator('.msg.ask.waiting button.option', { hasText: '赤' }).click();
    await c.button('答える').click();
    await c.finish();
    // CLIを突然落とす。自分の起こした物のうち、最後に会話を開いた物だけ
    const mark = join(kit.outside, 'kill.txt');
    await c.send(shell(`echo on > ${mark}; sleep 60`));
    await c.until('コマンドの開始', () => existsSync(mark));
    await hide();
    const victims = kit.alive();
    assert.ok(victims.length > 0, '動いているCLIが無い');
    process.kill(victims.at(-1), 'SIGKILL');
    await told(c, '止まった', '止まった');
    await kit.shot('P40-stop');
    return '隠した2つの会話で、許可・質問・終了・停止が、それぞれ通知に出た。許可・質問・停止は要対応にも出た';
  },
};

/** 2つ目に使うモデル。 */
const OTHER = { claude: /^opus$/, codex: /^gpt-6-luna$/, antigravity: /^gemini-helium$/ };
