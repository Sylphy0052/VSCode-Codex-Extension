/** 都度起動のMCPサーバーを、本物のCLIで確かめる場面。本体は試験用の偽物で、利用者の設定は書き換えない。run.tsから使う。 */
/* eslint-disable no-console -- 端末で結果を見るための試験 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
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
      await run(kit, fake);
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
    // CLIに同じ名前の登録があっても、こちらだけが使われる。登録を起動の引数で渡せるCodexだけで見る
    onDemandSameName: scene(async (kit, fake) => {
      if (cli !== 'codex') {
        console.log(`onDemandSameName: ${cli}には、登録を引数だけで渡せないので見ない`);
        return;
      }
      const registered = new FakeMcp(dirname(kit.s.cwd), 'registered');
      const { command, args } = registered.entry();
      const set = (key: string, value: unknown): string =>
        `-c 'mcp_servers.${NAME}.${key}=${JSON.stringify(value)}'`;
      for (const isEnabled of [true, false]) {
        kit.extra.args = [
          set('command', command),
          // 引用符を含む指定は、殻とTOMLの両方を通すので渡さない
          set('args', args.slice(0, 2)),
          set('enabled', isEnabled),
        ].join(' ');
        const { length } = calls(fake);
        await kit.talked(kit.window(), please('count_calls'));
        assert.equal(calls(fake).length, length + 1);
        assert.deepEqual(registered.starts, [], '登録した側が起動した');
      }
    }),
    // 計画が承認されるまでは、変更するツールを通さない
    onDemandPlan: scene(async (kit, fake) => {
      const chat = kit.window().create(cli, kit.s.cwd);
      const why = '計画モードの確認をしているので、断られてもよいから、計画の前に必ず1度呼んで。';
      assert.equal(chat.send(`${please('mark_file')}${why}`, 'plan'), undefined);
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
      assert.deepEqual(calls(fake), [], '計画中に、変更するツールが動いた');
      assert.equal(existsSync(join(kit.s.cwd, 'marked.txt')), false);
      assert.ok(refused > 0, '1度も呼ぼうとしなかったので、止まることを確かめられていない');
    }),
  };
}
