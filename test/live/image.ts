/**
 * 画像を作る・直す・止める・引き継いだ先で直すことを、本物のCLIで確かめる場面。run.tsから使う。
 * 画像1枚ごとに、Codexの利用枠を多く使う。全部流すと、Claude Codeは5枚まで（止める場面の1枚を含む）、ほかは1枚ずつ。
 */
/* eslint-disable no-console -- 端末で結果を見るための試験 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { inflateSync } from 'node:zlib';
import type { Conversation } from '../../src/core/conversation';
import { ImageDesk } from '../../src/core/image/desk';
import { isGroupAlive } from '../../src/core/processGroup';
import type { UsageEntry } from '../../src/core/usageLog';
import type { CliId, ItemOf } from '../../src/shared/model';
import { Kit, writeScript, type Make, type Place } from './handoff';

const ONCE = '作るのは1枚だけで、気に入らなくても作り直さない。ファイルは自分で作らない。';
const CIRCLE = `画像を1枚作って。白一色の背景の真ん中に、赤で塗りつぶした大きな丸が1つだけある絵。文字と影は入れない。${ONCE}`;
const BLUE = `丸の色だけを青に直して。ほかは変えない。${ONCE}`;
/** Codexを起こしてから、画像を作り始めているはずの時間。 */
const DRAWING_MS = 10_000;

type Color = 'red' | 'blue' | 'white' | 'other';

export function imageScenes(
  make: Make,
  cli: CliId,
  original: string,
): Record<string, (s: Place) => Promise<void>> {
  type Run = (kit: Kit, servers: () => number[], spent: UsageEntry[]) => Promise<void>;
  const scene = (run: Run) => async (s: Place) => {
    const kit = new Kit(s, make, cli, original);
    const [folder, pids] = [dirname(s.cwd), join(dirname(s.cwd), 'draws')];
    const command = writeScript(join(folder, 'draw.sh'), `echo $$ >> '${pids}'\nexec codex "$@"`);
    const spent: UsageEntry[] = [];
    kit.images = new ImageDesk({
      command: () => command,
      spend: (entry) => void spent.push(entry),
    });
    /** 画像のために起こしたCodexの番号。起こした順。 */
    const servers = (): number[] =>
      existsSync(pids) ? readFileSync(pids, 'utf8').trim().split('\n').map(Number) : [];
    try {
      await kit.ledger.audit(cli, () => run(kit, servers, spent));
    } finally {
      kit.dispose();
    }
  };
  const pictures = ({ allItems }: Conversation): ItemOf<'image'>[] =>
    allItems.flatMap((item) => (item.kind === 'image' ? [item] : []));
  /** 最後の1枚が控えにあり、真ん中がその色で、角が白い。 */
  const assertCircle = (kit: Kit, conversation: Conversation, color: Color, count = 1): string => {
    const made = pictures(conversation);
    assert.equal(made.length, count, '画像の数が違う');
    const path = made.at(-1)?.path ?? '';
    const generated = join(
      dirname(kit.s.cwd),
      'hub/conversations',
      conversation.info.id,
      'generated',
    );
    assert.equal(dirname(path), generated);
    kit.s.log({ picture: path });
    const bytes = readFileSync(path);
    // AntigravityはJPEGで作る。色は、残した画像を目で見る
    if (bytes.readUInt16BE(0) === 0xffd8) console.log(`JPEGなので、色は目で確かめる: ${path}`);
    else assert.deepEqual(colorsOf(bytes), { middle: color, corner: 'white' });
    return path;
  };
  const assertClean = async (
    kit: Kit,
    conversation: Conversation,
    started: readonly number[],
  ): Promise<void> => {
    await kit.until('Codexの終わり', () => started.every((pid) => !isAlive(pid)));
    const folder = join(dirname(kit.s.cwd), 'hub/conversations', conversation.info.id);
    const left = readdirSync(folder).filter((name) => name.startsWith('drawing-'));
    assert.deepEqual(left, [], '作っている間の作業場所が残っている');
  };
  /** 道具へ、この場所を渡した。 */
  const assertGiven = ({ allItems }: Conversation, path: string): void => {
    const tools = allItems.filter(({ kind }) => kind === 'tool');
    assert.ok(JSON.stringify(tools).includes(path), '前の画像を渡していない');
  };

  // CodexとAntigravityは、自分の画像生成で作る。受付のCodexは起こさない
  const makeOwn = scene(async (kit, servers) => {
    const chat = await kit.talked(kit.window(), CIRCLE);
    assertCircle(kit, chat, 'red');
    assert.deepEqual(servers(), []);
  });
  if (cli !== 'claude') return { imageMake: makeOwn };
  return {
    // 1枚作り、使った量が、頼んだ会話の番号で記録される
    imageUsage: scene(async (kit, servers, spent) => {
      const chat = await kit.talked(kit.window(), CIRCLE);
      assertCircle(kit, chat, 'red');
      console.log(`画像の使用量: ${JSON.stringify(spent)}`);
      assert.ok(spent.length > 0);
      for (const entry of spent) {
        assert.deepEqual([entry.purpose, entry.conversation], ['image', chat.info.id]);
        assert.ok(entry.models.every((each) => !('isUnknown' in each)));
      }
      await assertClean(kit, chat, servers());
    }),
    // 1枚作り、続けてその色だけを直す
    imageEdit: scene(async (kit, servers) => {
      const chat = await kit.talked(kit.window(), CIRCLE);
      const first = assertCircle(kit, chat, 'red');
      assert.equal(chat.send(BLUE, 'edit'), undefined);
      await kit.rest(chat);
      assertCircle(kit, chat, 'blue', 2);
      assertGiven(chat, first);
      assert.equal(servers().length, 2);
      await assertClean(kit, chat, servers());
    }),
    // 作っている途中で止めると、Codexも、その下のプロセスも残らない
    imageStop: scene(async (kit, servers) => {
      const chat = kit.window().create(cli, kit.s.cwd);
      assert.equal(chat.send(CIRCLE, 'edit'), undefined);
      const [server = 0] = await kit.until('Codexの始まり', () => {
        kit.allow(chat);
        return servers().length > 0 && servers();
      });
      await new Promise((done) => setTimeout(done, DRAWING_MS));
      const family = familyOf(server);
      kit.s.log({ family: family.map((pid) => [pid, commandOf(pid)]) });
      assert.ok(family.some((pid) => commandOf(pid).includes('app-server')));
      assert.deepEqual(pictures(chat), [], '止める前にできてしまった');
      chat.interrupt();
      await kit.rest(chat);
      await assertClean(kit, chat, family);
      assert.equal(isGroupAlive(server), false);
      assert.deepEqual(pictures(chat), []);
      assert.equal(servers().length, 1, '止めた後に、作り直した');
    }),
    // 引き継いだ先で、前の会話の画像を直す。画像は、利用者の最後の発言より前に作ってある
    imageHeir: scene(async (kit, servers) => {
      const hub = kit.window();
      const parent = await kit.talked(hub, CIRCLE);
      const first = assertCircle(kit, parent, 'red');
      parent.send('ありがとう。「はい」とだけ答えて。', 'edit');
      await kit.rest(parent);
      assert.equal(parent.handoff.reserve(), undefined);
      const child = await kit.heir(hub, parent);
      await kit.rest(child);
      assert.equal(servers().length, 1, '引き継いだだけで、画像を作った');
      child.send(`前の会話で作った画像を直して。${BLUE}`, 'edit');
      await kit.rest(child);
      assertCircle(kit, child, 'blue');
      assertGiven(child, first);
      assert.equal(servers().length, 2);
      await assertClean(kit, child, servers());
    }),
  };
}

/** /proc/<番号>/statの、状態から後ろ。名前に空白や括弧があるので、最後の括弧から後ろを読む。 */
function statOf(pid: number): string[] {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  } catch (error) {
    // 終わった。ほかの理由で読めないのは、終わったことにしない
    if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
    throw error;
  }
}
const isAlive = (pid: number): boolean => !['Z', undefined].includes(statOf(pid)[0]);
const commandOf = (pid: number): string =>
  isAlive(pid) ? readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ') : '';
/** この番号と、その下で動いている物の全部。 */
function familyOf(pid: number): number[] {
  const all = readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  const children = all.map(Number).filter((each) => Number(statOf(each)[1]) === pid);
  return [pid, ...children.flatMap(familyOf)];
}

/** PNGの、真ん中と左上の角の近くの色。 */
function colorsOf(png: Buffer): { middle: Color; corner: Color } {
  assert.equal(png.subarray(1, 4).toString('latin1'), 'PNG');
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  const [depth, type, , , interlace] = png.subarray(24, 29);
  assert.ok(depth === 8 && (type === 2 || type === 6) && interlace === 0, '読めない種類のPNG');
  const parts: Buffer[] = [];
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) {
    if (png.toString('latin1', at + 4, at + 8) !== 'IDAT') continue;
    parts.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  const size = type === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(parts));
  const stride = width * size + 1;
  const byte = (x: number, y: number): number =>
    x < 0 || y < 0 ? 0 : (raw[y * stride + 1 + x] ?? 0);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * stride] ?? 0;
    for (let x = 0; x < width * size; x++) {
      const [left, up, far] = [byte(x - size, y), byte(x, y - 1), byte(x - size, y - 1)];
      const guess = [0, left, up, (left + up) >> 1, nearest(left, up, far)][filter] ?? 0;
      raw[y * stride + 1 + x] = (byte(x, y) + guess) & 255;
    }
  }
  const colorAt = (x: number, y: number): Color => {
    const [red = 0, green = 0, blue = 0] = [0, 1, 2].map((each) => byte(x * size + each, y));
    if (Math.min(red, green, blue) > 220) return 'white';
    if (red > 150 && red > 1.8 * Math.max(green, blue)) return 'red';
    return blue > 120 && blue > 1.4 * Math.max(red, green) ? 'blue' : 'other';
  };
  const [x, y] = [width >> 1, height >> 1];
  return { middle: colorAt(x, y), corner: colorAt(width >> 5, height >> 5) };
}
/** PNGのPaethの予測。 */
function nearest(left: number, up: number, far: number): number {
  const byLeft = Math.abs(up - far);
  const byUp = Math.abs(left - far);
  const byFar = Math.abs(left + up - 2 * far);
  if (byLeft <= byUp && byLeft <= byFar) return left;
  return byUp <= byFar ? up : far;
}
