/** 使った量の記録を、CLI自身の記録と突き合わせる場面。run.tsから使う。 */
/* eslint-disable no-console -- 端末で結果を見るための試験 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isRecord, list, record, text, type Raw } from '../../src/core/adapters/raw';
import type { Conversation } from '../../src/core/conversation';
import type { UsageEntry } from '../../src/core/usageLog';
import type { CliId } from '../../src/shared/model';
import { addTokens, type Tokens } from '../../src/shared/spent';
import { Kit, writeScript, type Make, type Place } from './handoff';

const NONE: Tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
const numberOf = (from: Raw, key: string): number => Number(from[key] ?? 0);

function rowsOf(path: string): Raw[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .flatMap((line) => {
      try {
        return [record(JSON.parse(line))];
      } catch {
        return []; // 空の行と、書いている途中の行
      }
    });
}
function findIn(folder: string, name: string): string {
  const found = readdirSync(folder, { recursive: true, encoding: 'utf8' }).find((each) =>
    each.endsWith(name),
  );
  assert.ok(found !== undefined, `CLIの記録が無い: ${name}`);
  return join(folder, found);
}

/** Claude Codeの会話の記録。1通が何行にも分かれるので、番号ごとに最後の値を使う。 */
function claudeTotal(ref: string): Tokens {
  const last = new Map<string, Raw>();
  for (const { message } of rowsOf(findIn(join(homedir(), '.claude/projects'), `${ref}.jsonl`))) {
    if (isRecord(message) && isRecord(message['usage'])) {
      last.set(text(message['id']), message['usage']);
    }
  }
  return [...last.values()].reduce<Tokens>(
    (sum, usage) =>
      addTokens(sum, {
        input: numberOf(usage, 'input_tokens'),
        cacheRead: numberOf(usage, 'cache_read_input_tokens'),
        cacheWrite: numberOf(usage, 'cache_creation_input_tokens'),
        output: numberOf(usage, 'output_tokens'),
      }),
    NONE,
  );
}
/** Codexの会話の記録の、最後の累計。 */
function codexTotal(ref: string): Tokens {
  const all = rowsOf(findIn(join(homedir(), '.codex/sessions'), `${ref}.jsonl`))
    .map(({ payload }) => record(payload))
    .filter(({ type, info }) => type === 'token_count' && isRecord(info));
  const total = record(record(all.at(-1)?.['info'])['total_token_usage']);
  const cacheRead = numberOf(total, 'cached_input_tokens');
  return {
    input: numberOf(total, 'input_tokens') - cacheRead,
    cacheRead,
    cacheWrite: numberOf(total, 'cache_write_input_tokens'),
    output: numberOf(total, 'output_tokens'),
  };
}
/** Antigravityは記録に残さないので、CLIが返した応えを写しておいて読む。 */
function antigravityTotal(raw: string): Tokens {
  return rowsOf(raw)
    .map(({ result }) => record(record(result)['usage']))
    .reduce<Tokens>(
      (sum, usage) =>
        addTokens(sum, {
          input: numberOf(usage, 'inputTokens'),
          cacheRead: numberOf(usage, 'cachedReadTokens'),
          cacheWrite: numberOf(usage, 'cachedWriteTokens'),
          output: numberOf(usage, 'outputTokens'),
        }),
      NONE,
    );
}

export function usageScenes(
  make: Make,
  cli: CliId,
  original: string,
): Record<string, (s: Place) => Promise<void>> {
  const scene = (run: (kit: Kit, spent: UsageEntry[]) => Promise<void>) => async (s: Place) => {
    const kit = new Kit(s, make, cli, original);
    const spent: UsageEntry[] = [];
    kit.spend = (entry) => spent.push(entry);
    if (cli === 'antigravity') {
      kit.command = writeScript(
        join(dirname(s.cwd), 'copying.sh'),
        `${original} "$@" | tee -a '${join(dirname(s.cwd), 'raw.jsonl')}'`,
      );
    }
    writeFileSync(join(s.cwd, 'note.txt'), '合言葉は緑\n');
    try {
      await run(kit, spent);
    } finally {
      kit.dispose();
    }
  };
  const ask = async (kit: Kit, chat: Conversation, said: string): Promise<void> => {
    assert.equal(chat.send(said, 'default'), undefined);
    await kit.rest(chat);
  };
  /** 会話の応答の分だけを、CLI自身の記録と比べる。題などの裏の質問は、CLIの会話の記録に残らない。 */
  const compare = (
    kit: Kit,
    chat: Conversation,
    spent: readonly UsageEntry[],
    lost: readonly number[] = [0],
  ): void => {
    const own = spent.filter(({ purpose }) => purpose === undefined).flatMap((e) => e.models);
    const mine = own.reduce<Tokens>(
      (sum, each) => ('isUnknown' in each ? sum : addTokens(sum, each)),
      NONE,
    );
    const unknown = own.filter((each) => 'isUnknown' in each).length;
    const { costUsd, ...counts } = mine;
    const ref = chat.info.sessionRef ?? '';
    const raw = join(dirname(kit.s.cwd), 'raw.jsonl');
    const told = {
      claude: () => claudeTotal(ref),
      codex: () => codexTotal(ref),
      antigravity: () => antigravityTotal(raw),
    }[cli]();
    const asked = spent.filter(({ purpose }) => purpose !== undefined);
    console.log(
      `${cli}: 記録 ${JSON.stringify(counts)} 金額 ${costUsd ?? '無い'} 分からない ${unknown}件 / CLI ${JSON.stringify(told)} / 裏の質問 ${JSON.stringify(asked.map(({ purpose, models }) => [purpose, models]))}`,
    );
    if (cli === 'antigravity' && existsSync(raw)) {
      const each = rowsOf(raw).flatMap(({ result }) => list([record(result)['usage']]));
      console.log(`antigravity: 応えごと ${JSON.stringify(each)}`);
    }
    assert.ok(counts.output > 0);
    assert.deepEqual(counts, told);
    assert.ok(lost.includes(unknown), `量が分からない物が${unknown}件`);
  };
  const reopen = (kit: Kit, chat: Conversation): Conversation => {
    const hub = kit.window();
    const again = hub.open(chat.info.id);
    assert.ok(again);
    // 見ている画面が無いと、動いていない会話は手放される
    hub.listen(chat.info.id, { onChange: () => undefined, onClose: () => undefined });
    return again;
  };

  return {
    // 2応答の後、開き直してもう1応答。漏れも重なりも無い
    usageReopen: scene(async (kit, spent) => {
      const hub = kit.window();
      const chat = await kit.talked(hub, '道具を使わず「はい」とだけ答えて。');
      await ask(kit, chat, 'note.txtを読んで、書いてある文をそのまま答えて。');
      compare(kit, chat, spent);
      hub.dispose();
      const again = reopen(kit, chat);
      await ask(kit, again, '道具を使わず「終わり」とだけ答えて。');
      compare(kit, again, spent);
    }),
    // 応答の途中で止めた後、続ける。止めた応答の量は、Claude Codeだけが、知らせることがある
    usageHalt: scene(async (kit, spent) => {
      const chat = await kit.talked(kit.window(), '道具を使わず「はい」とだけ答えて。');
      assert.equal(
        chat.send('道具を使わず、1から300までを1行に1つずつ書いて。', 'default'),
        undefined,
      );
      const before = chat.allItems.length;
      await kit.until('書き始め', () => chat.allItems.slice(before).some((i) => i.kind === 'text'));
      chat.halt();
      await kit.until('止まる', () => chat.status !== 'running');
      await ask(kit, chat, '道具を使わず「終わり」とだけ答えて。');
      compare(kit, chat, spent, cli === 'claude' ? [0, 1] : [1]);
    }),
    // 応答の途中へ伝える
    usageTell: scene(async (kit, spent) => {
      const chat = kit.window().create(cli, kit.s.cwd);
      assert.equal(
        chat.send('道具を使わず、1から200までを1行に1つずつ書いて。', 'default'),
        undefined,
      );
      await kit.until('書き始め', () => chat.allItems.some((i) => i.kind === 'text'));
      assert.equal(chat.tell('書き終えたら、最後に「緑」と書いて。', 'default'), undefined);
      await kit.rest(chat);
      compare(kit, chat, spent);
    }),
  };
}
