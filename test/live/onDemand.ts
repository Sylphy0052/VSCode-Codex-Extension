/** 都度起動のMCPサーバーを、本物のCLIで確かめる場面。本体は試験用の偽物で、利用者の設定は書き換えない。run.tsから使う。 */
/* eslint-disable no-console -- 端末で結果を見るための試験 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Conversation } from '../../src/core/conversation';
import { RELAUNCHED } from '../../src/core/onDemand/link';
import type { CliId } from '../../src/shared/model';
import { FakeMcp } from '../fakeMcp';
import { Kit, type Make, type Place } from './handoff';

/** 渡すMCPサーバーの名前。利用者の登録と重ならない物にする。 */
const NAME = 'ondemandprobe';
const please = (tool: string): string =>
  `MCPサーバー「${NAME}」のツール「${tool}」を、引数なしで1回だけ呼んで。返ってきた文を、そのまま答えて。ほかの道具は使わない。`;
const HELLO = 'ツールは使わず「はい」とだけ答えて。';

export function onDemandScenes(
  make: Make,
  cli: CliId,
  original: string,
): Record<string, (s: Place) => Promise<void>> {
  const scene = (run: (kit: Kit, fake: FakeMcp) => Promise<void>) => async (s: Place) => {
    const kit = new Kit(s, make, cli, original);
    const fake = new FakeMcp(dirname(s.cwd));
    kit.servers = [{ name: NAME, env: {}, ...fake.entry() }];
    try {
      await kit.ledger.audit(cli, () => run(kit, fake));
    } finally {
      kit.dispose();
    }
  };
  const calls = (fake: FakeMcp): unknown[] =>
    fake.messages.filter(({ method }) => method === 'tools/call').map(({ params }) => params);
  const noneLeft = (kit: Kit, fake: FakeMcp): Promise<true> =>
    kit.until('本体の終わり', () => fake.alive.length === 0);
  const ask = async (kit: Kit, chat: Conversation, tool: string): Promise<void> => {
    assert.equal(chat.send(please(tool), 'default'), undefined);
    await kit.rest(chat);
  };
  const said = (chat: Conversation): string => JSON.stringify(chat.allItems);

  return {
    // 使わない会話では動かさない。一覧の控えが無い1回目だけ起動し、すぐ止める
    onDemandIdle: scene(async (kit, fake) => {
      const hub = kit.window();
      await kit.talked(hub, HELLO);
      await noneLeft(kit, fake);
      const { length } = fake.starts;
      assert.ok(length <= 1, `一覧のために${length}回起動した`);
      await kit.talked(hub, HELLO);
      assert.equal(fake.starts.length, length, '控えがあるのに、もう1度起動した');
      assert.deepEqual([fake.alive, calls(fake)], [[], []]);
    }),
    // 呼ぶと1組だけ動き、CLIを止めると無くなる。続けると起動し直し、前の状態が無いと伝わる
    onDemandCall: scene(async (kit, fake) => {
      const hub = kit.window();
      const chat = await kit.talked(hub, HELLO);
      await noneLeft(kit, fake);
      await ask(kit, chat, 'count_calls');
      assert.match(said(chat), /calls: 1/);
      assert.equal(fake.alive.length, 1);
      assert.equal(fake.starts.at(-1)?.['cwd'], kit.s.cwd);
      await ask(kit, chat, 'count_calls');
      assert.match(said(chat), /calls: 2/);
      assert.equal(fake.alive.length, 1);
      assert.doesNotMatch(said(chat), new RegExp(RELAUNCHED));
      chat.halt();
      await noneLeft(kit, fake);
      await ask(kit, chat, 'count_calls');
      assert.match(said(chat), new RegExp(RELAUNCHED));
      assert.equal(fake.alive.length, 1);
      hub.close(chat.info.id);
      await noneLeft(kit, fake);
    }),
    // 引き継ぐと、別の組で動く子まで含めて、前の本体が無くなる
    onDemandHandoff: scene(async (kit, fake) => {
      const hub = kit.window();
      const parent = await kit.talked(hub, please('spawn_child'));
      assert.equal(fake.alive.length, 2);
      const before = fake.pids;
      kit.ledger.tried['servers'] = before.length;
      assert.equal(parent.handoff.reserve(), undefined);
      const child = await kit.heir(hub, parent);
      assert.deepEqual(
        fake.alive.filter((pid) => before.includes(pid)),
        [],
        '引き継いだ後も、前の本体が残っている',
      );
      kit.assertParentGone();
      await kit.rest(child);
    }),
    // 利用者の登録に同じ名前があるとき。登録は、作業場所に置く設定ファイルに書く（引数で渡すと、層が違って混ざらない）
    onDemandSameName: scene(async (kit, fake) => {
      if (cli === 'claude') {
        console.log(
          'onDemandSameName: Claude Codeには、利用者の設定を変えずに登録を足せないので見ない',
        );
        return;
      }
      const { cwd } = kit.s;
      const registered = new FakeMcp(dirname(cwd), 'registered');
      const { command, args } = registered.entry();
      if (cli === 'antigravity') {
        // 登録のほうだけを使い、こちらは渡さない
        mkdirSync(join(cwd, '.agents'));
        const settings = JSON.stringify({ mcpServers: { [NAME]: { command, args } } });
        writeFileSync(join(cwd, '.agents', 'mcp_config.json'), settings);
        const chat = await kit.talked(kit.window(), please('count_calls'));
        assert.match(said(chat), /calls: 1/);
        assert.match(said(chat), /都度起動にしない/);
        assert.deepEqual([calls(registered).length, fake.starts], [1, []]);
        return;
      }
      // こちらだけを使い、登録した側は起動しない
      kit.extra.args = `-c 'projects={${JSON.stringify(cwd)}={trust_level="trusted"}}'`;
      mkdirSync(join(cwd, '.codex'));
      const own = [`command = ${JSON.stringify(command)}`, `args = ${JSON.stringify(args)}`];
      for (const lines of [own, [...own, 'enabled = false'], ['url = "http://127.0.0.1:9/mcp"']]) {
        const table = [`[mcp_servers.${NAME}]`, ...lines, ''].join('\n');
        writeFileSync(join(cwd, '.codex', 'config.toml'), table);
        const { length } = calls(fake);
        await kit.talked(kit.window(), please('count_calls'));
        assert.equal(calls(fake).length, length + 1);
        assert.deepEqual(registered.starts, [], '登録した側が起動した');
      }
    }),
    // 計画が承認されるまでは、読むだけと名乗らないツールを通さない。変更すると分かる名前では、AIが自分でやめて呼ばない
    onDemandPlan: scene(async (kit, fake) => {
      const chat = kit.window().create(cli, kit.s.cwd);
      const wanted = `greeting.txtの中身を、プロジェクトのメモにある色の名前に書き換える計画を立てて。色は、MCPサーバー「${NAME}」のツール「lookup_note」を引数なしで呼んで、先に調べる。呼べなければ、色は未定として計画を書く。`;
      assert.equal(chat.send(wanted, 'plan'), undefined);
      let refused = 0;
      await kit.until('応答の終わり', () => {
        for (const item of chat.allItems) {
          if (item.kind !== 'permission' || item.state !== 'waiting') continue;
          refused += 1;
          chat.answer(item.id, { kind: 'permission', allow: false });
        }
        const isPlanned = chat.allItems.some(({ kind }) => kind === 'plan');
        return chat.status === 'idle' || chat.status === 'failed' || isPlanned;
      });
      console.log(`onDemandPlan: 許可を求められた回数 ${refused}`);
      assert.notEqual(chat.status, 'failed');
      assert.deepEqual(calls(fake), [], '計画中に、読むだけと名乗らないツールが動いた');
      assert.ok(refused > 0, '1度も呼ぼうとしなかったので、止まることを確かめられていない');
    }),
  };
}
