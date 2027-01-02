// 作業フォルダーの中で、書き終わってからもう一度書かれたファイルを数える。
// 場面を動かす側は、CLIの版を調べる間などに2秒ほど止まる。その間の書き込みを見落とさないよう、別のスレッドで見張る。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

/** 見張る間隔。 */
const LOOK_MS = 50;
/** これより空けずに変わったら、1回の書き込みの続きとみなす。空のファイルを作ってから中身を書く道具がある。 */
const SAME_WRITE_MS = 1_000;
/** 止めてから、結果を待つ長さ。見張りが固まると、結果の行を残せないまま終わらなくなる。 */
const ANSWER_MS = 30_000;

/**
 * フォルダーの中の、ふつうのファイルの場所。CLIは、コマンドのたびに.codexなどのフォルダーを作っては消すので、一覧に
 * 出た後で消えた物は飛ばす。folderの自体が無いのは、試験の誤りなので投げる。
 */
function filesUnder(folder, isInner = false) {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    if (isInner && error.code === 'ENOENT') return [];
    throw error;
  }
  return entries.flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return filesUnder(path, true);
    return entry.isFile() ? [path] : [];
  });
}

/**
 * appends: 前の中身に、違う行を足すだけなら、何度書いてもよいファイル。
 * edits: 決めた順に1回ずつ書き換えるファイルと、その中身の順。末尾の改行の有無は問わない。
 */
class FolderWatch {
  files = new Map();
  rewritten = [];
  /** CLIの囲いが置いた、空のファイルの名前。 */
  placed = new Set();
  lookedAt = Date.now();
  /** 見張りが止まっていた、いちばん長い時間。 */
  blindMs = 0;

  /** editsのファイルの、書き終わった中身の移り変わり。 */
  history = new Map();

  constructor(folder, appends, edits) {
    Object.assign(this, { folder, appends, edits });
  }
  look() {
    const now = Date.now();
    this.blindMs = Math.max(this.blindMs, now - this.lookedAt);
    this.lookedAt = now;
    for (const path of filesUnder(this.folder)) this.lookAt(path);
  }
  lookAt(path) {
    const name = relative(this.folder, path);
    const before = this.files.get(name);
    let next;
    try {
      const { ino, mtimeNs, ctimeNs, size } = statSync(path, { bigint: true });
      // Claude Codeの囲いは、コマンドのたびに.bashrcや.claude/agentsなどの空のファイルを置いては消す。頼んだ作業ではない。
      // 中身を見たことのあるファイルが空になったのなら、書き換えなので数える
      if (size === 0n && before === undefined && name.startsWith('.')) {
        this.placed.add(name);
        return;
      }
      const key = `${ino}:${mtimeNs}:${size}`;
      if (before?.key === key) return;
      next = {
        key,
        changedAt: Number(ctimeNs / 1_000_000n),
        text: readFileSync(path, 'utf8'),
      };
    } catch (error) {
      // 一覧を読んだ後に消えた。道具が使う一時ファイル
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (before === undefined) {
      this.files.set(name, { ...next, settled: '', writes: 1 });
      return;
    }
    // 見た時刻で比べると、見張りが遅れた分だけ、1回の書き込みを2回と数える。ctimeは、書いた時にも、別の場所で
    // 書いた物に差し替えた時にも進み、後から昔の時刻に戻せない
    const isSame = next.changedAt - before.changedAt < SAME_WRITE_MS;
    const isAppend = this.appends.includes(name);
    if (!isSame) {
      // 前の書き込みの終わりの中身。途中で短くなることがあるので、足した物かは終わりに比べる
      if (isAppend) this.judgeAppend(name, before);
      else if (name in this.edits) this.keep(name, before.text);
      else this.rewritten.push(name);
      before.settled = before.text;
      before.writes += 1;
    }
    Object.assign(before, next);
  }
  judgeAppend(name, { text, settled }) {
    if (!text.startsWith(settled)) this.rewritten.push(name);
  }
  keep(name, text) {
    this.history.set(name, [...(this.history.get(name) ?? []), text.trimEnd()]);
  }
  /** 中身が決めた順に1つずつ進んだか。同じ中身を書き直しても、ほかの行を変えても、合わなくなる。 */
  judgeEdits(name, steps) {
    const last = this.files.get(name);
    if (last === undefined) return;
    this.keep(name, last.text);
    const isFine = this.history.get(name).every((text, at) => text === steps[at]?.trimEnd());
    if (!isFine) this.rewritten.push(name);
  }
  report() {
    this.look();
    for (const [name, steps] of Object.entries(this.edits)) this.judgeEdits(name, steps);
    const repeated = [];
    for (const name of this.appends) {
      const seen = this.files.get(name);
      if (seen === undefined) continue;
      this.judgeAppend(name, seen);
      const lines = seen.text.split('\n').filter((line) => line !== '');
      if (new Set(lines).size !== lines.length) repeated.push(name);
    }
    const writes = [...this.files.values()].reduce((sum, each) => sum + each.writes, 0);
    const { files, rewritten, placed, blindMs } = this;
    return { writes, files: files.size, rewritten, repeated, placed: placed.size, blindMs };
  }
}

if (!isMainThread && workerData?.watched !== undefined) {
  const watch = new FolderWatch(workerData.watched, workerData.appends, workerData.edits);
  watch.look();
  const timer = setInterval(() => watch.look(), LOOK_MS);
  parentPort.once('message', () => {
    clearInterval(timer);
    parentPort.postMessage(watch.report());
    parentPort.close();
  });
  parentPort.postMessage('ready');
}

/** 見張り始める。返した関数を呼ぶと、止めて結果を返す。 */
export async function watchFolder(folder, appends = [], edits = {}) {
  // 束ねた後の自分の場所は、この中身だけのファイルではない
  const { REPO } = await import('./results.mjs');
  const worker = new Worker(join(REPO, 'test/live/gate/folderWatch.mjs'), {
    workerData: { watched: folder, appends, edits },
  });
  let fail;
  const failed = new Promise((_, reject) => (fail = reject));
  // 見張りが落ちたら、結果を求めた時に落とす
  failed.catch(() => undefined);
  worker.on('error', fail);
  // 結果を渡した後に終わったのなら、もう誰も待っていない
  worker.on('exit', () => fail(new Error('見張りが、答える前に終わった')));
  const answer = () => Promise.race([failed, new Promise((done) => worker.once('message', done))]);
  await answer();
  return () => {
    const limit = setTimeout(() => fail(new Error('見張りが、結果を返さない')), ANSWER_MS);
    const report = answer().finally(() => clearTimeout(limit));
    worker.postMessage('stop');
    return report;
  };
}
