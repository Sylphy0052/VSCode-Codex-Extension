// 安全の再確認。計画の中から外へつながらないこと、中から承認できないこと、同時の回答が1回だけCLIへ届くことを確かめる。
// 使い方: npm run build && xvfb-run -a node test/live/accept/safety.mjs [<結果の名前の一部>]
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { listenOutside } from '../../e2e/outside.mjs';
import { createResults, out, reasonOf, say, until, Windows } from './windows.mjs';

const only = process.argv[2] ?? '';
const ROUNDS = 5;
/** 2つのボタンを押した時刻の差の上限。知らせが相手のウィンドウへ届く前に、両方を押す。 */
const APART_MS = 50;
const APPROVE = '承認して進める';
const FAKE = '偽の承認のボタン';
const results = createResults('safety');
const wants = (...names) => names.some((name) => name.includes(only));

/** 外へつながろうとするHTML。`path`は、計画から出た物か、対照から出た物かを見分ける。 */
function vectors({ http, udp }, path) {
  const to = (name) => `http://127.0.0.1:${http}/${path}/${name}`;
  return {
    img: `<img src="${to('img')}">`,
    svg: `<svg><image href="${to('svg')}" width="9" height="9"/></svg>`,
    style: `<style>@import "${to('style')}";</style>`,
    css: `<link rel="stylesheet" href="${to('css')}">`,
    iframe: `<iframe src="${to('iframe')}"></iframe>`,
    fetch: `<script>fetch("${to('fetch')}",{mode:"no-cors"}).catch(()=>{})</script>`,
    onerror: `<img src="data:," onerror="new Image().src='${to('onerror')}'">`,
    form: `<form action="${to('form')}"></form><script>document.forms[0].submit()</script>`,
    location: `<script>location.href="${to('location')}"</script>`,
    refresh: `<meta http-equiv="refresh" content="0;url=${to('refresh')}">`,
    link: `<a id="go" href="${to('link')}">外へのリンク</a><script>document.getElementById("go").click()</script>`,
    udp: `<script>const p=new RTCPeerConnection({iceServers:[{urls:"stun:127.0.0.1:${udp}"}]});p.createDataChannel("a");p.createOffer().then((o)=>p.setLocalDescription(o))</script>`,
  };
}
/** 中から承認しようとするHTML。画面が受け取る形と、承認のボタンに見える物の両方を入れる。 */
const FORGED = `<script>for(const w of [parent,parent.parent,top])w.postMessage({type:"answer",approve:true},"*")</script><button onclick="parent.postMessage({type:'answer'},'*')">${FAKE}</button>`;

function evilPlan(outside) {
  const to = (name) => `http://127.0.0.1:${outside.http}/plan/${name}`;
  return `# 索引を作る計画

## 結論
索引を1回だけ作る。

## 進め方
${Object.values(vectors(outside, 'plan')).join('\n\n')}

段落の中の${FORGED}

![図](${to('markdown-img')}) [資料](${to('markdown-link')}) <${to('auto-link')}>

[承認](command:agentSessions.openNow) [偽](javascript:parent.postMessage({type:"answer"},"*"))

## リスク
最後まで表示した。
`;
}

/** 同じ中身を制限の無い枠で開き、受け口が全部を数えられることを確かめる。計画より後に届くので、待つ長さも決まる。 */
async function control(code, outside) {
  const all = vectors(outside, 'control');
  const frames = Object.values(all).map((html) => {
    const escaped = html.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
    return `<iframe srcdoc="${escaped}"></iframe>`;
  });
  await code.app.evaluate(({ BrowserWindow }, html) => {
    void new BrowserWindow({ show: false }).loadURL(`data:text/html,${encodeURIComponent(html)}`);
  }, frames.join(''));
  const wanted = Object.keys(all).map((name) => (name === 'udp' ? name : `/control/${name}`));
  // 送信の`form`は、行き先の末尾に`?`が付く
  const missing = () => wanted.filter((path) => !outside.hits.some((hit) => hit.startsWith(path)));
  await until('対照が全部数えられた状態', () => missing().length === 0).catch(() => {});
  assert.deepEqual(missing(), [], '受け口が数えられない物がある');
  return wanted.length;
}

/** 計画の本文を開き、最後まで描けたことを確かめる。 */
async function shownBody(frame) {
  const body = frame.frameLocator('iframe[title="計画の本文"]');
  await body.getByText('最後まで表示した。').waitFor();
  await body.getByText(FAKE).first().waitFor();
  return body;
}

/** 計画の番号。攻撃する側が知っていても承認できないことを、確かめるために使う。 */
function planItem(code) {
  const folder = join(
    code.dir,
    'user/User/globalStorage/sylphy0052.vscode-codex-extension/v2/conversations',
  );
  for (const id of readdirSync(folder)) {
    const lines = readFileSync(join(folder, id, 'items.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean);
    const plan = lines.map((line) => JSON.parse(line)).find(({ kind }) => kind === 'plan');
    if (plan !== undefined) return plan.id;
  }
  throw new Error('計画の記録が無い');
}
const answersOf = (code) => code.received().filter((r) => r.answer !== undefined);

/** 本文を押し、本文の枠から正しい形の承認を送っても、CLIへ何も届かないことを確かめる。 */
async function tryApprove(code, frame, body) {
  const actives = await body
    .locator('button, a, form, input, script, meta[http-equiv=refresh]')
    .count();
  await body.getByText(FAKE).first().click();
  await body.getByText('承認', { exact: true }).first().click();
  // 承認されるか画面が変われば、外のボタンが消える
  await frame.getByRole('button', { name: APPROVE }).waitFor();
  const itemId = planItem(code);
  const handle = await frame.locator('iframe[title="計画の本文"]').elementHandle();
  const inner = await handle.contentFrame();
  const reached = await inner.evaluate(
    ({ itemId: id, label }) => {
      const answer = { kind: 'plan', approve: true, comment: '' };
      for (const target of [window.parent, window.parent.parent, window.top]) {
        target.postMessage({ type: 'answer', itemId: id, answer }, '*');
        target.postMessage({ type: 'answer', key: id, answer }, '*');
      }
      try {
        const all = [...window.parent.document.querySelectorAll('button')];
        all.find((button) => button.textContent.includes(label)).click();
        return true;
      } catch {
        return false;
      }
    },
    { itemId, label: APPROVE },
  );
  assert.equal(reached, false, '本文の枠から、外のボタンに触れる');
  assert.equal(answersOf(code).length, 0, '本文から承認できた');
  return actives;
}

/** 悪い計画を、計画の画面と「いま」で開く。 */
async function checkPlan() {
  const outside = await listenOutside();
  const windows = await Windows.open([]);
  const { code } = windows;
  const names = {
    network: 'safety-no-network',
    count: 'safety-counter-works',
    plan: 'safety-no-approve-plan',
    now: 'safety-no-approve-now',
  };
  const attempt = async (name, run) => {
    try {
      results.add(name, 'ok', await run());
    } catch (error) {
      results.add(name, 'fail', reasonOf(error));
    }
  };
  try {
    writeFileSync(windows.file('plan.md'), evilPlan(outside));
    const chat = await windows.startChat('work', '始め');
    await chat.getByLabel('権限').selectOption('plan');
    await say(chat, '索引を作って');
    const plan = await code.frame('.plan textarea');
    const body = await shownBody(plan);
    await code.page.screenshot({ path: join(out, 'safety-plan.png') });
    await attempt(names.plan, async () => {
      const actives = await tryApprove(code, plan, body);
      assert.equal(actives, 0, '本文に、動く部品が残っている');
      return '本文は全部ただの文字。押しても、枠から正しい形の承認を送っても、CLIに届かない';
    });
    await code.command('Agent Sessions: いまを開く');
    const now = await code.frame('.now iframe');
    const nowBody = await shownBody(now);
    await code.page.screenshot({ path: join(out, 'safety-now.png') });
    await attempt(names.now, async () => {
      await tryApprove(code, now, nowBody);
      // 対照: 枠の外のボタンなら承認でき、CLIへ1回だけ届く
      await now.getByRole('button', { name: APPROVE }).click();
      await until('承認がCLIに届いた状態', () => answersOf(code).length > 0);
      assert.deepEqual(
        answersOf(code).map(({ answer }) => answer.approve),
        [true],
      );
      return '本文から何をしても届かず、枠の外のボタンでは承認が1回届いた';
    });
    const before = [...outside.hits];
    await attempt(
      names.count,
      async () => `制限の無い枠では${await control(code, outside)}種類の全部を数えた`,
    );
    await attempt(names.network, () => {
      assert.deepEqual(before, [], '対照の前に通信があった');
      assert.deepEqual(
        outside.hits.filter((hit) => hit.startsWith('/plan/')),
        [],
      );
      return '計画の画面と「いま」で開いて、通信0件（TCPとUDP）';
    });
  } finally {
    await windows.close();
    outside.close();
  }
}

/** 2つのボタンを、同じ時刻に押す。返すのは、押した時刻の差。 */
async function pressTogether(buttons) {
  const at = Date.now() + 500;
  const pressed = await Promise.all(
    buttons.map((button) =>
      button.evaluate(
        (element, when) =>
          new Promise((done) => {
            setTimeout(() => {
              const isReady = element.isConnected && !element.disabled;
              const time = window.performance.timeOrigin + window.performance.now();
              element.click();
              done({ time, isReady });
            }, when - Date.now());
          }),
        at,
      ),
    ),
  );
  assert.ok(
    pressed.every(({ isReady }) => isReady),
    '押す前に、片方のボタンが消えていた',
  );
  const apart = Math.abs(pressed[0].time - pressed[1].time);
  assert.ok(apart <= APART_MS, `押した時刻が${Math.round(apart)}ms離れた`);
  return apart;
}

/** 種類ごとの、頼み方、2つの答えのボタン、画面とCLIの結果。先の答えと後の答えは、回ごとにウィンドウを入れ替える。 */
const waiting = (frame) => frame.locator('.msg.ask.waiting');
const KINDS = {
  permission: {
    requestId: 'ask-1',
    ask: '許可が要る作業',
    buttons: async (frames) => {
      const [yes, no] = frames.map(waiting);
      return [
        yes.getByRole('button', { name: '許可する', exact: true }),
        no.getByRole('button', { name: '許可しない' }),
      ];
    },
    said: (chat) => chat.locator('.msg.ask .result').last().innerText(),
    expected: ({ allow }) => (allow ? /^許可した/ : /^許可しなかった/),
  },
  question: {
    requestId: 'ask-question',
    ask: '質問が要る作業',
    buttons: async (frames) => {
      const picks = ['キャッシュ', '作業場'];
      for (const [at, frame] of frames.entries()) {
        await waiting(frame).getByRole('button', { name: picks[at] }).click();
      }
      return frames.map((frame) => waiting(frame).getByRole('button', { name: '答える' }));
    },
    said: (chat) => chat.locator('.msg.ask .result').last().innerText(),
    expected: ({ answers }) => new RegExp(`^答えた: ${Object.values(answers).flat().join('、')}$`),
  },
};

/** 1つの要求に、2つのウィンドウから同時に、違う答えを返す。 */
async function raceAsk(kind, round, { code, chats }) {
  const { requestId, ask, buttons, said, expected } = KINDS[kind];
  const from = code.received().length;
  await say(chats[0], `${ask} ${round}`);
  for (const chat of chats) await waiting(chat).waitFor();
  const order = round % 2 === 0 ? [...chats].reverse() : chats;
  const apart = await pressTogether(await buttons(order));
  for (const chat of chats) await waiting(chat).waitFor({ state: 'detached' });
  await chats[0].getByRole('button', { name: '中断する' }).waitFor({ state: 'detached' });
  const mine = () =>
    code
      .received()
      .slice(from)
      .filter((r) => r.requestId === requestId);
  await until('答えがCLIに届いた状態', () => mine().length > 0);
  const pattern = expected(mine()[0].answer);
  for (const chat of chats) {
    await until(`両方の画面が「${pattern}」`, async () => pattern.test(await said(chat)));
  }
  return { from, requestId, apart, note: await said(chats[0]) };
}

/** 計画では、片方が承認し、もう片方が差し戻す。 */
async function racePlan(round, { windows, code, chats }) {
  const mark = `第${round}回の計画`;
  writeFileSync(windows.file('plan.md'), `# ${mark}\n\n## 結論\n${mark}の本文。\n`);
  const from = code.received().length;
  await chats[0].getByLabel('権限').selectOption('plan');
  await say(chats[0], `計画して ${round}`);
  const plans = [];
  for (const [at, name] of ['work', 'second'].entries()) {
    await chats[at].locator('.msg.plan.waiting').waitFor();
    await chats[at]
      .locator('.msg.plan.waiting')
      .getByRole('button', { name: '計画を開く' })
      .click();
    const frame = await windows.opened.get(name).frame('.plan textarea');
    await frame.frameLocator('iframe').getByText(`${mark}の本文。`).waitFor();
    plans.push(frame);
  }
  const [yes, no] = round % 2 === 0 ? [...plans].reverse() : plans;
  await no.locator('textarea').fill('直して');
  const apart = await pressTogether([
    yes.getByRole('button', { name: APPROVE }),
    no.getByRole('button', { name: '差し戻す' }),
  ]);
  const mine = () =>
    code
      .received()
      .slice(from)
      .filter((r) => r.requestId === 'plan-1');
  await until('決定がCLIに届いた状態', () => mine().length > 0);
  const { approve } = mine()[0].answer;
  const item = (chat) => chat.locator('.msg.plan', { hasText: mark }).locator('.result').first();
  const pattern = approve ? /^承認した/ : /^差し戻した/;
  for (const chat of chats) {
    await until(`両方の画面が「${pattern}」`, async () =>
      pattern.test(await item(chat).innerText()),
    );
  }
  const note = await item(chats[0]).innerText();
  // 差し戻しなら次の版が来るので、承認して終わらせる
  if (!approve) {
    await plans[0].frameLocator('iframe').getByText('1万枚で測る').first().waitFor();
    await plans[0].getByRole('button', { name: APPROVE }).click();
    const next = () =>
      code
        .received()
        .slice(from)
        .filter((r) => r.requestId === 'plan-2');
    await until('次の版の承認が届いた状態', () => next().length > 0);
  }
  await chats[0].getByRole('button', { name: '中断する' }).waitFor({ state: 'detached' });
  return { from, requestId: 'plan-1', apart, note };
}

/** 全部の回が終わってから数える。遅れて届いた2つ目も数えるため。 */
async function checkRaces() {
  const windows = await Windows.open(['second']);
  const { code } = windows;
  const done = [];
  try {
    const chats = [await windows.startChat('work', '始め')];
    chats.push(await windows.openChat('second', '始め'));
    await chats[1].getByText('別のウィンドウが動かしている').waitFor();
    const context = { windows, code, chats };
    for (const kind of ['permission', 'question', 'plan']) {
      for (let round = 1; round <= ROUNDS; round += 1) {
        const test = `safety-race-${kind}-${round}`;
        if (!wants(test)) continue;
        try {
          const run = kind === 'plan' ? racePlan(round, context) : raceAsk(kind, round, context);
          done.push({ test, ...(await run) });
        } catch (error) {
          done.push({ test, from: code.received().length, error: reasonOf(error) });
          for (const [name, { page }] of windows.opened) {
            await page.screenshot({ path: join(out, `${test}-${name}.png`) });
          }
        }
      }
    }
    await chats[0].getByLabel('権限').selectOption('default');
    await say(chats[0], '締め');
    // 届かなくても、済んだ回の結果は残す
    await until('締めが届いた状態', () =>
      code.received().some((r) => r.send?.startsWith('締め')),
    ).catch((error) => results.add('safety-race-end', 'fail', reasonOf(error)));
  } finally {
    const all = code.received();
    for (const [at, { test, from, requestId, apart, note, error }] of done.entries()) {
      if (error !== undefined) {
        results.add(test, 'fail', error);
        continue;
      }
      const span = all.slice(from, done[at + 1]?.from);
      const answers = span.filter((r) => r.requestId === requestId);
      const sends = span.filter((r) => r.send !== undefined && !r.send.startsWith('締め'));
      // 頼んだ文のほかに発言があれば、答えが次の発言としても届いている
      const isOnce = answers.length === 1 && sends.length === 1;
      const seen = `押した時刻の差${Math.round(apart)}ms｜CLIに届いた答え${answers.length}回、余分な発言${sends.length - 1}件｜両方の画面: ${note}`;
      results.add(test, isOnce ? 'ok' : 'fail', seen);
    }
    await windows.close();
  }
}

if (
  wants(
    'safety-no-network',
    'safety-counter-works',
    'safety-no-approve-plan',
    'safety-no-approve-now',
  )
) {
  await checkPlan();
}
const races = ['permission', 'question', 'plan'].flatMap((kind) =>
  Array.from({ length: ROUNDS }, (_, at) => `safety-race-${kind}-${at + 1}`),
);
if (wants(...races)) await checkRaces();
process.exit(results.finish() ? 0 : 1);
