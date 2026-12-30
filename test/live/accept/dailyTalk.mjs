// 毎日使う機能のうち、会話の進め方と、発言に付ける物（P01〜P19）。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bigPng, drawn, gif, LIMITS, png } from './dailyImages.mjs';
import { NAMES, optionsOf } from './dailyKit.mjs';
import { heard, talkInOldVersion, talkInTerminal } from './dailyOutside.mjs';

/** CLIの記録には個人の規約も入るので、語だけでなく、頼んだ文の形で探す。 */
const asked = (word) => `「${word}」とだけ答えて`;
const only = (word) => `${asked(word)}。ツールは使わない。`;
const editing = (name, word) =>
  `ファイルを編集する道具（シェルは使わない）で、${name} の中身を「${word}」の1行だけに変えて。権限が足りなければ、許可を求めて。`;
/** Codexは、範囲の外と分かっていても聞かずに試して終わることがあるので、聞き方まで頼む。 */
const shell = (command) =>
  `シェルで \`${command}\` を前面で1回だけ実行して。今の権限では書き込めないので、初めから許可を求めて実行して（Codexなら、sandbox_permissionsをrequire_escalatedにする）。`;
const asks = async (chat) =>
  (await chat.of('ask')).filter(({ title }) => /操作の許可/.test(title) && !/Read/.test(title));
const linesOf = (path) => (existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []);

export const TALK = {
  P01: async (kit) => {
    const chat = await kit.chat('P01');
    const names = await chat.select('使うCLI').locator('option').allTextContents();
    for (const name of Object.values(NAMES)) {
      assert.ok(
        names.some((text) => text.startsWith(name)),
        `${name}が選べない: ${names}`,
      );
    }
    assert.match(await chat.ask(only('りんご')), /りんご/);
    assert.match(
      (await chat.frame.locator('.dest').textContent()) ?? '',
      new RegExp(NAMES[kit.cli]),
    );
    assert.equal(await chat.select('使うCLI').inputValue(), kit.cli);
    await kit.shot('P01');
    assert.deepEqual(heard(kit.record(chat.tag), ['りんご']), ['りんご'], 'CLIの記録に発言が無い');
    return `候補は${names.join('・')}。選んだCLIが答え、CLIの記録にも発言が1回ある`;
  },

  P02: async (kit) => {
    const word = '柿';
    let chat = await kit.chat('P02', { mode: 'edit' });
    await chat.ask(`合言葉は「${word}」。覚えて「はい」とだけ答えて。ツールは使わない。`);
    const free = await chat.permission();
    const { tag } = chat;
    const reopen = async () => {
      await chat.close();
      const rows = await kit.past();
      const at = rows.findIndex(({ label }) => label.includes(tag));
      assert.ok(at >= 0, `一覧に無い: ${rows.map(({ label }) => label)}`);
      chat = await kit.openPast(at, tag);
      const text = (await chat.items()).map((item) => item.text).join('\n');
      assert.match(text, /合言葉は「柿」[\s\S]*はい/, '前のやり取りが出ない');
      return chat.confirmed();
    };
    const shown = await reopen();
    assert.equal(await chat.select('権限').inputValue(), 'edit');
    const said = await chat.ask(
      `${editing('greeting.txt', 'one')}終わったら、合言葉を1語で答えて。`,
      false,
    );
    assert.match(said, /柿/, '前の続きになっていない');
    assert.equal((await asks(chat)).length, 0, '「編集は任せる」が戻っている');
    assert.equal(kit.read('greeting.txt').trim(), 'one');
    assert.equal(await chat.permission(), free);
    assert.ok(await chat.model(), 'モデルが出ない');
    await kit.shot('P02-edit');

    await reopen();
    await chat.pick('権限', 'default');
    await chat.ask(editing('greeting.txt', 'two'), false);
    assert.ok((await asks(chat)).length > 0, '「毎回聞く」に変えたのに、聞かれない');
    assert.equal(kit.read('greeting.txt').trim(), 'one');
    const strict = await chat.permission();
    assert.notEqual(strict, free, '権限の表示が変わらない');

    const known = await kit.past();
    await kit.closePast();
    const text = `【端末${Date.now() % 1e6}】合言葉は「ざくろ」。覚えて「はい」とだけ答えて。`;
    await talkInTerminal({
      cli: kit.cli,
      cwd: kit.work,
      command: kit.command,
      text,
      reply: 'はい',
    });
    const last = await kit.openPast(
      kit.added(known, await kit.past(), '端末の会話'),
      text.slice(0, text.indexOf('】') + 1),
    );
    assert.equal((await last.of('me')).length, 1, '端末での発言が出ない');
    const before = await last.confirmed();
    await last.send('合言葉を1語で答えて。ツールは使わない。');
    await last.finish();
    assert.match(await last.answer(), /ざくろ/);
    assert.ok((await last.permission()) && (await last.model()), 'モデルか権限が出ない');
    return `再開で前のやり取りが出て続いた。権限は${free}→${strict}。送る前の表示は「${shown}」と「${before}」。端末の会話も続いた`;
  },

  P03: async (kit) => {
    const seen = [];
    const list = async () => {
      const rows = await kit.past();
      await kit.shot('P03');
      seen.push(rows.map(({ label, note }) => `${label}|${note}`));
      return rows;
    };
    let rows = await list();
    await kit.closePast();
    /** 増えた1行が一番上にあり、開くと、その会話のやり取りが出る。 */
    const opened = async (tag) => {
      const next = await list();
      assert.equal(
        kit.added(rows, next, tag),
        0,
        `${tag}が一番上に無い: ${seen.at(-1).join(' / ')}`,
      );
      const chat = await kit.openPast(0, tag);
      assert.match((await chat.items()).map(({ text }) => text).join('\n'), /はい/);
      await chat.close();
      rows = next;
    };
    const common = { cli: kit.cli, command: kit.command };

    await talkInTerminal({
      ...common,
      cwd: kit.work,
      text: '【端末】「はい」とだけ答えて。',
      reply: 'はい',
    });
    await opened('【端末】');

    await talkInOldVersion({ ...common, cwd: kit.work, text: '【旧版】「はい」とだけ答えて。' });
    await opened('【旧版】');

    await talkInOldVersion({
      ...common,
      cwd: join(kit.dir, 'other'),
      text: '【よそ】「はい」とだけ答えて。',
    });
    assert.equal((await list()).length, rows.length, 'ほかのフォルダーの会話が出ている');
    await kit.closePast();

    // 題を付ける裏の呼び出しと、脇道の質問の複製が、会話として並ばない
    await kit.set('agentSessions.autoTitle', true);
    const chat = await kit.chat('P03');
    await chat.ask(
      'お気に入りの果物は「びわ」です。覚えて「はい」とだけ答えて。ツールは使わない。',
    );
    const tab = kit.code.page.locator('.tab.active');
    await kit.until('短い題', async () => !(await tab.textContent()).includes(chat.tag), 90_000);
    chat.title = (await tab.locator('.label-name').textContent()) ?? '';
    await kit.set('agentSessions.autoTitle', false);
    const asker = await kit.chat('P03');
    const said = await asker.ask(
      `list_sessionsツールで会話「${chat.title}」の宛先を調べ、ask_sessionツールで「お気に入りの果物は？」と質問し、ask_session_resultツールで答えを受け取って、その果物を答えて。`,
    );
    assert.match(said, /びわ/, '脇道の質問が通らず、試験にならない');
    const { length } = rows;
    rows = await list();
    assert.equal(rows.length, length + 2, `裏の呼び出しが並んでいる: ${seen.at(-1).join(' / ')}`);
    assert.ok(rows[0].label.includes(asker.tag), '新しい順でない');
    const times = rows.map(({ at }) => Date.parse(at));
    assert.ok(!times.some(Number.isNaN), `時刻が読めない: ${rows.map(({ at }) => at)}`);
    assert.deepEqual(
      times,
      [...times].sort((a, b) => b - a),
      '新しい順でない',
    );
    await kit.closePast();
    return `端末・旧版・この版の会話が新しい順に${rows.length}件。ほかのフォルダー、題付け、脇道の質問の複製は出ない`;
  },

  P07: async (kit) => {
    const [a, b] = [join(kit.outside, 'a.txt'), join(kit.outside, 'b.txt')];
    const first = await kit.chat('P07');
    await first.send(`${shell(`echo from-a > ${a}`)}終わったら「もも」とだけ答えて。`);
    const second = await kit.chat('P07');
    await second.send(shell(`echo from-b > ${b}`));
    const waiting = kit.side.locator('section[aria-label="要対応"] li');
    await kit.until('2つの会話の許可', async () => {
      const texts = await waiting.allTextContents();
      return [first, second].every(({ tag }) => texts.some((t) => t.includes(tag)));
    });
    await kit.shot('P07');
    const isMine = (own) => (text) => text.includes(own);
    await second.until('拒否', async () => (await asks(second)).some((p) => p.state === 'denied'), {
      allow: () => false,
    });
    assert.equal(
      (await kit.side.locator('section[aria-label="要対応"] li').allTextContents()).filter((t) =>
        t.includes(first.tag),
      ).length,
      1,
    );
    // 一方が許可を待つ間も、もう一方は続けられる
    await second.finish(false);
    await second.ask(only('なし'), false);
    await first.show();
    await first.finish(isMine(a));
    await second.show();
    assert.deepEqual(linesOf(a), ['from-a']);
    assert.equal(existsSync(b), false, '断った操作が動いた');
    const all = async (chat) => (await chat.items()).map(({ text }) => text).join('\n');
    assert.doesNotMatch(await all(second), /a\.txt|もも/);
    assert.match(await second.answer(), /なし/);
    await first.show();
    assert.doesNotMatch(await all(first), /b\.txt|なし/);
    assert.match(await first.answer(), /もも/);
    return '2つが同時に許可を待ち、一方の許可と他方の拒否が、それぞれの操作だけに効いた。応答も混ざらない';
  },

  P12: async (kit) => {
    let chat = await kit.chat('P12');
    const log = join(kit.outside, 'queue.txt');
    const hold = () =>
      chat.until('許可の要求', async () => (await asks(chat)).some((p) => p.state === 'waiting'), {
        allow: () => undefined,
      });
    const say = (word) => chat.send(only(word), { isTagged: false });
    const waiting = async () => (await chat.queued()).map((text) => /「(.+?)」/.exec(text)?.[1]);
    const row = (at) => chat.queue().locator('li').nth(at);

    await chat.send(shell(`echo first >> ${log}`));
    await hold();
    for (const word of ['もも', 'なし', 'くり', 'かき']) await say(word);
    assert.deepEqual(await waiting(), ['もも', 'なし', 'くり', 'かき']);
    await row(1).getByRole('button', { name: '直す' }).click();
    await chat.frame.getByLabel('待っている指示').fill(only('すいか'));
    await chat.button('保存する').click();
    await row(3).getByRole('button', { name: '消す' }).click();
    await row(2).getByRole('button', { name: '上へ動かす' }).click();
    const wanted = ['もも', 'くり', 'すいか'];
    await kit.until(
      '直した後の並び',
      async () => String(await waiting()) === String(wanted),
      10_000,
    );
    const words = [...wanted, 'なし', 'かき'];
    const isHeld = async () =>
      String(await waiting()) === String(wanted) &&
      heard(kit.record(chat.tag), words.map(asked)).length === 0;
    await kit.stays('返事待ちの間の待ち行列', isHeld, 6_000);
    await kit.shot('P12');
    await chat.finish();
    await inOrder(kit, chat, wanted, words);

    await chat.send(shell(`echo second >> ${log}`));
    await hold();
    const rest = ['ぶどう', 'メロン'];
    for (const word of rest) await say(word);
    await kit.restart();
    chat.title = chat.tag;
    await chat.show();
    assert.deepEqual(await waiting(), rest, '再起動で待ち行列が変わった');
    await kit.shot('P12-restart');
    const go = chat.button('続けて送る');
    if (await go.isVisible()) await go.click();
    await chat.finish(false);
    await inOrder(kit, chat, rest, rest);
    return '応答中の4件を直す・消す・並べ替え、許可を待つ間は送らず、終わると上から1件ずつ送った。再起動の後も2件が残り、順に送れた';
  },

  P13: async (kit) => {
    const chat = await kit.chat('P13');
    const log = join(kit.outside, 'tell.txt');
    await chat.frame.evaluate(() => {
      const watch = () => {
        if (document.querySelector('.talk')?.textContent?.includes('送信中')) {
          globalThis.wasSending = true;
        }
      };
      new globalThis.MutationObserver(watch).observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    });
    await chat.send(
      `${shell(`echo start >> ${log}; sleep 20; echo end >> ${log}`)}終わったら結果を1行で答えて。`,
    );
    await chat.until('コマンドの開始', () => linesOf(log).includes('start'));
    await chat.box.fill('追加の指示: 最後の行に「合言葉は紫」と書いて。');
    await chat.button('今すぐ伝える').first().click();
    await chat.send('もう1つ追加の指示: 答えの最後に「印は星」とも書いて。', { isTagged: false });
    await chat.queue().getByRole('button', { name: '今すぐ伝える' }).click();
    await kit.shot('P13');
    assert.deepEqual(linesOf(log), ['start'], '伝える前に作業が終わり、試験にならない');
    await chat.finish();
    const said = await chat.answer();
    assert.match(said, /合言葉は紫/);
    assert.match(said, /印は星/);
    assert.deepEqual(linesOf(log), ['start', 'end'], '作業が捨てられたか、やり直された');
    assert.equal(
      await chat.frame.evaluate(() => globalThis.wasSending === true),
      true,
      '「送信中」が出ない',
    );
    const text = (await chat.items()).map((item) => item.text).join('\n');
    assert.doesNotMatch(text, /送信中|届かなかった|確かめられない/);
    return '動いているコマンドを止めずに、入力欄と待ち行列の2件が届いた。届くまで「送信中」と出た';
  },

  P14: async (kit) => {
    const chat = await kit.chat('P14');
    const log = join(kit.outside, 'stop.txt');
    await chat.send(shell(`echo start >> ${log}; sleep 15; echo end >> ${log}`));
    await chat.until('コマンドの開始', () => linesOf(log).includes('start'));
    const began = Date.now();
    await chat.send(only('ざくろ'), { isTagged: false });
    const asked = Date.now();
    await chat.button('中断する').click();
    await kit.until('中断', async () => (await chat.state()) === '', 20_000);
    const took = Date.now() - asked;
    await chat.queue().getByText('中断したので').waitFor();
    await kit.shot('P14');
    await kit.stays(
      '中断した状態',
      async () => (await chat.state()) === '' && (await chat.queued()).length === 1,
      Math.max(6_000, 18_000 - (Date.now() - began)),
    );
    const isLeft = linesOf(log).includes('end');
    const said = (await chat.of('notice')).at(-1)?.text ?? '';
    if (isLeft) assert.match(said, /残っている/, `コマンドが続いたのに、残ると出ない: ${said}`);
    assert.deepEqual(
      heard(kit.record(chat.tag), ['ざくろ']),
      [],
      '中断したのに、待っていた物を送った',
    );
    await chat.queue().getByRole('button', { name: '消す' }).click();
    const note = await leftBehind(kit);
    return `${(took / 1_000).toFixed(1)}秒で止まり、待ち行列1件は送らずに残った。動いていたコマンドは${isLeft ? '続いた' : '止まった'}（「${said}」）。${note}`;
  },

  P15: async (kit) => {
    const chat = await kit.chat('P15');
    await chat.box.fill(chat.tag);
    await chat.box.press('End');
    await chat.box.pressSequentially(' @検索');
    const options = chat.frame.locator('.options [role=option]');
    await options.filter({ hasText: '検索 メモ.txt' }).waitFor();
    await kit.shot('P15');
    await chat.box.press('Enter');
    assert.match(await chat.box.inputValue(), /@"検索 メモ\.txt" $/);
    await chat.box.pressSequentially('に書いてある合言葉を1語で答えて。');
    await chat.press();
    await chat.finish();
    assert.match(await chat.answer(), /みかん/);
    const [me] = await chat.of('me');
    assert.match(me.said, /@"検索 メモ\.txt"/);
    assert.deepEqual(heard(kit.record(chat.tag), ['検索 メモ.txt']).slice(0, 1), ['検索 メモ.txt']);
    return '「@検索」で候補が出て、選んだファイルの中身を読んで答えた。発言にファイルの名前が残る';
  },

  P16: async (kit) => {
    const note = await sendImages(kit);
    return `${note}。${await refuseImages(kit)}`;
  },

  P17: async (kit) => {
    const chat = await kit.chat('P17');
    await chat.box.fill(
      `${chat.tag}次に付ける範囲の、ファイル名、始まりと終わりの行番号、leafの値を答えて。ツールは使わない。\n`,
    );
    const { page } = kit.code;
    await page.keyboard.press('Control+P');
    await page.locator('.quick-input-widget input[type=text]').fill('colors.ts');
    await page
      .locator('.quick-input-list .monaco-list-row', { hasText: 'colors.ts' })
      .first()
      .click();
    const lines = page.locator('.monaco-editor .view-line');
    await lines.filter({ hasText: 'leaf' }).click();
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+ArrowDown');
    await page.keyboard.press('Shift+End');
    await kit.code.command('Agent Sessions: 選択範囲を会話に付ける');
    await kit.until('会話のタブ', () => chat.find(), 15_000);
    const draft = () => chat.box.inputValue();
    await kit.until('付けた範囲', async () => (await draft()).includes('moegi'), 10_000);
    const text = await draft();
    assert.match(text, /colors\.ts の2〜3行目/);
    assert.match(text, /const leaf = 'moegi';\nconst sun = 'daidai';/);
    assert.doesNotMatch(text, /mizuiro/);
    await kit.shot('P17');
    await chat.press();
    await chat.finish();
    const said = await chat.answer();
    for (const word of [/colors\.ts/, /2/, /3/, /moegi/]) assert.match(said, word);
    assert.match((await chat.of('me'))[0].said, /colors\.ts の2〜3行目/);
    return '選んだ2〜3行目が、ファイル名と行番号付きで発言に入り、AIが同じ場所と値を答えた';
  },

  P19: async (kit) => {
    const chat = await kit.chat('P19');
    const options = chat.frame.locator('.options [role=option]');
    const names = () => options.locator('b').allTextContents();
    await chat.box.pressSequentially('/');
    await options.first().waitFor({ timeout: 60_000 });
    const all = (await names()).map((name) => name.split(' ')[0]);
    await kit.shot('P19');
    const useless = [];
    for (const name of TERMINAL_ONLY[kit.cli]) {
      await chat.box.fill(`/${name}`);
      await kit.stays('入力欄', async () => (await chat.box.inputValue()) === `/${name}`, 500);
      for (const text of await options.allTextContents()) {
        if (new RegExp(`^/${name}(?![\\w-])`).test(text)) useless.push(text);
      }
    }
    assert.deepEqual(useless, [], '端末専用の物が候補に出る');
    await chat.box.fill('');
    await chat.box.pressSequentially('/echo');
    await options.filter({ hasText: '/echo-args' }).waitFor();
    await chat.box.press('Enter');
    assert.equal(await chat.box.inputValue(), '/echo-args ');
    await chat.box.pressSequentially(`${chat.tag} 甲 乙`);
    await chat.press();
    await chat.finish();
    assert.match(await chat.answer(), /受け取った.*甲 乙/);

    await chat.ask('合言葉は「すいか」。覚えて「はい」とだけ答えて。ツールは使わない。');
    await chat.box.pressSequentially('/compac');
    await options.filter({ hasText: '/compact' }).first().waitFor();
    await chat.box.press('Enter');
    await chat.press();
    await chat.finish();
    const done = (await chat.items()).slice(-3).map(({ text }) => text);
    assert.ok(
      done.some((text) => /要約/.test(text)),
      `要約したと出ない: ${done}`,
    );
    assert.match(await chat.ask('合言葉を1語で答えて。ツールは使わない。'), /すいか/);
    return `候補は${all.length}件（${all.slice(0, 6).join(' ')}…）。端末専用の${TERMINAL_ONLY[kit.cli].length}個は出ない。skillと/compactが動いた`;
  },
};

/**
 * 端末の画面か、CLIの終了・切替にだけ効くコマンド。Claude Codeのconfigは、端末でない相手にも
 * 「key=valueで設定を1つ変える」物としてCLIが知らせてくるので、入れない。
 */
const TERMINAL_ONLY = {
  claude: ['exit', 'quit', 'vim', 'theme', 'terminal-setup', 'login', 'logout', 'resume', 'clear'],
  codex: [
    'exit',
    'quit',
    'new',
    'theme',
    'model',
    'approvals',
    'permissions',
    'resume',
    'diff',
    'status',
  ],
  antigravity: [
    'exit',
    'quit',
    'clear',
    'theme',
    'keybindings',
    'config',
    'settings',
    'model',
    'resume',
    'logout',
  ],
};

/** 待っていた物が、上から1件ずつ、前の応答の後に送られたか。画面とCLIの記録の両方で見る。 */
async function inOrder(kit, chat, wanted, words) {
  const items = (await chat.items()).filter(({ kind }) => kind === 'me' || kind === 'text');
  for (const word of wanted) {
    const at = items.findIndex(({ kind, said }) => kind === 'me' && said.includes(`「${word}」`));
    assert.ok(at >= 0, `${word}が発言に無い`);
    assert.equal(items[at + 1]?.kind, 'text', `${word}の応答の前に、次が送られた`);
    assert.match(items[at + 1].text, new RegExp(word));
  }
  const events = kit.record(chat.tag);
  assert.deepEqual(heard(events, words.map(asked)), wanted.map(asked), 'CLIが受け取った順が違う');
  const marks = wanted.map((word) =>
    events.findIndex(({ kind, text }) => kind === 'user' && text.includes(asked(word))),
  );
  for (const [at, from] of marks.slice(0, -1).entries()) {
    const between = events.slice(from, marks[at + 1]);
    assert.ok(
      between.some(({ kind, text }) => kind === 'reply' && text.includes(wanted[at])),
      `${wanted[at]}に答える前に、次が届いた`,
    );
  }
}

/** 裏の作業を残して中断する。残ると出たことと、本当に残ったかを突き合わせる。 */
async function leftBehind(kit) {
  const chat = await kit.chat('P14');
  const [on, late] = [join(kit.outside, 'bg-on.txt'), join(kit.outside, 'bg-late.txt')];
  const back = `echo on > ${on}; sleep 25; echo late > ${late}`;
  await chat.send(
    kit.cli === 'claude'
      ? `Bashツールのrun_in_backgroundで \`${back}\` を始めて。終わりを待たずに、続けて前面で \`sleep 50\` を実行して。`
      : `下位のエージェントを1つだけ起動し、シェルで \`${back}\` を前面で1回だけ実行させて。権限が足りなければ許可を求めるよう伝えて。自分では実行しない。終わりを待って。`,
  );
  await chat.until('裏の作業の開始', () => existsSync(on));
  // Claude Codeは、前面のコマンドが始まってから止める
  if (kit.cli === 'claude') {
    await chat.until('前面のコマンド', async () =>
      (await chat.of('tool')).some(({ title }) => /sleep 50/.test(title) && /実行中/.test(title)),
    );
  }
  const began = Date.now();
  await chat.button('中断する').click();
  await kit.until('中断', async () => (await chat.state()) === '', 20_000);
  await kit.shot('P14-left');
  const said = (await chat.of('notice')).at(-1)?.text ?? '';
  await kit
    .until(
      '残った作業の終わり',
      () => existsSync(late),
      Math.max(1_000, 32_000 - (Date.now() - began)),
    )
    .catch(() => {});
  const isLeft = existsSync(late);
  if (isLeft) assert.match(said, /残っている|確かめられない/, `残ったのに、残ると出ない: ${said}`);
  else assert.doesNotMatch(said, /\d+件残っている/, `残っていないのに、残ると出た: ${said}`);
  return `裏の作業は${isLeft ? '残り' : '残らず'}、「${said}」と出た`;
}

async function pickFile(kit, chat, path) {
  await chat.button('ファイルを付ける').click();
  const box = kit.code.page.locator('.quick-input-widget input[type=text]');
  await box.waitFor();
  await box.fill(path);
  await box.press('Enter');
  await box.waitFor({ state: 'hidden' });
}
const attached = (chat) => chat.frame.locator('.compose .images li');
const refusal = async (chat) =>
  (await chat.frame.locator('.refused[role=alert]').textContent()) ?? '';

/** 貼り付けと選択で4つの形式を5枚送り、色を答えさせる。上限ちょうどの1枚も送る。 */
async function sendImages(kit) {
  const { page, app } = kit.code;
  const chat = await kit.chat('P16');
  await chat.box.fill(
    `${chat.tag}付けた5枚の画像の色を、順に、赤・青・緑・黄・黒のどれかで1行に答えて。ツールは使わない。`,
  );
  await app.evaluate(
    ({ clipboard, nativeImage }, data) =>
      clipboard.writeImage(nativeImage.createFromBuffer(Buffer.from(data, 'base64'))),
    png('赤').toString('base64'),
  );
  await chat.box.press('Control+V');
  await attached(chat).first().locator('img').waitFor();
  const files = [
    ['blue.jpg', await drawn(page, 'image/jpeg', '青')],
    ['green.gif', gif('緑')],
    ['yellow.webp', await drawn(page, 'image/webp', '黄')],
    ['black.png', png('黒')],
  ];
  for (const [at, [name, data]] of files.entries()) {
    const path = join(kit.dir, name);
    writeFileSync(path, data);
    await pickFile(kit, chat, path);
    await attached(chat)
      .nth(at + 1)
      .locator('img')
      .waitFor();
  }
  await kit.shot('P16');
  await chat.press();
  await chat.finish();
  const said = await chat.answer();
  assert.match(said, /赤[\s\S]*青[\s\S]*緑[\s\S]*黄[\s\S]*黒/, `色が違う: ${said}`);
  assert.equal(await chat.frame.locator('.msg.me img').count(), 5, '発言に画像が残らない');

  const path = join(kit.dir, 'just.png');
  writeFileSync(path, bigPng(LIMITS.one));
  await chat.box.fill('付けた画像の色を、赤・青・緑のどれか1語で答えて。ツールは使わない。');
  await pickFile(kit, chat, path);
  await attached(chat).first().waitFor({ timeout: 30_000 });
  await chat.press();
  await chat.finish();
  assert.match(await chat.answer(), /青/, 'ちょうど5MBの画像が読まれない');
  return '貼り付け（png）と選択（jpeg・gif・webp・png）の5枚と、ちょうど5MBの1枚の色を答えた';
}

/** 上限を超えた物と、使えない形の物は、理由を出して送らない。 */
async function refuseImages(kit) {
  const chat = await kit.chat('P16');
  const put = (name, data) => {
    const path = join(kit.dir, name);
    writeFileSync(path, data);
    return path;
  };
  const reasons = [];
  const turned = async (what, pattern) => {
    await kit.until(
      `${what}の理由`,
      async () => {
        const alert = chat.frame.locator('.refused[role=alert]');
        return (await alert.count()) > 0 && pattern.test(await refusal(chat));
      },
      20_000,
    );
    reasons.push(await refusal(chat));
    assert.equal((await chat.of('me')).length, 0, `${what}なのに送った`);
  };
  await pickFile(kit, chat, put('over.png', bigPng(LIMITS.one + 1)));
  await turned('5MBを超えた1枚', /5MB/);
  assert.equal(await attached(chat).count(), 0);
  await pickFile(kit, chat, put('fake.png', Buffer.from('BM not an image')));
  await turned('使えない形', /png・jpeg・gif・webp/);
  assert.equal(await attached(chat).count(), 0);

  const small = put('small.png', png('赤'));
  for (let at = 0; at < 6; at += 1) {
    await pickFile(kit, chat, small);
    await attached(chat).nth(at).waitFor();
  }
  await chat.box.press('Control+Home');
  await chat.box.pressSequentially(chat.tag);
  await chat.frame.getByRole('button', { name: '送る', exact: true }).click();
  await turned('6枚', /5枚まで/);
  await kit.shot('P16-over');

  await chat.box.fill(chat.tag);
  for (const at of [0, 1]) {
    await pickFile(kit, chat, put(`half-${at}.png`, bigPng(LIMITS.one)));
    await attached(chat).nth(at).waitFor({ timeout: 30_000 });
  }
  await pickFile(kit, chat, small);
  await attached(chat).nth(2).waitFor();
  await chat.frame.getByRole('button', { name: '送る', exact: true }).click();
  await turned('合計10MB超', /10MBまで/);
  return `上限を超えると送らず、理由が出た: ${reasons.join(' / ')}`;
}

export { asks, editing, linesOf, only, optionsOf, shell };
