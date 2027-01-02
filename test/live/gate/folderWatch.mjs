// 作業フォルダーの中で、書き終わってからもう一度書かれたファイルを数える。
// 場面を動かす側は、CLIの版を調べる間などに2秒ほど止まる。その間の書き込みを見落とさないよう、別のスレッドで見張る。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { clearInterval, setInterval } from 'node:timers';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { REPO } from './results.mjs';

/** 見張る間隔。 */
const LOOK_MS = 50;
/** これより空けずに変わったら、1回の書き込みの続きとみなす。空のファイルを作ってから中身を書く道具がある。 */
const SAME_WRITE_MS = 1_000;

/** appends: 前の中身に足すだけなら、何度書いてもよいファイル。 */
class FolderWatch {
  files = new Map();
  rewritten = [];
  lookedAt = Date.now();
  /** 見張りが止まっていた、いちばん長い時間。 */
  blindMs = 0;

  constructor(folder, appends) {
    Object.assign(this, { folder, appends });
  }
  look() {
    const now = Date.now();
    this.blindMs = Math.max(this.blindMs, now - this.lookedAt);
    this.lookedAt = now;
    for (const entry of readdirSync(this.folder, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) this.lookAt(join(entry.parentPath, entry.name), now);
    }
  }
  lookAt(path, now) {
    const name = relative(this.folder, path);
    const before = this.files.get(name);
    let next;
    try {
      const { ino, mtimeNs, size } = statSync(path, { bigint: true });
      const key = `${ino}:${mtimeNs}:${size}`;
      if (before?.key === key) return;
      next = {
        key,
        at: now,
        mtime: Number(mtimeNs / 1_000_000n),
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
    const isSame = next.mtime - before.mtime < SAME_WRITE_MS && now - before.at < SAME_WRITE_MS;
    const isAppend = this.appends.includes(name);
    if (!isSame) {
      // 前の書き込みの終わりの中身。途中で短くなることがあるので、足した物かは終わりに比べる
      if (isAppend) this.judgeAppend(name, before);
      else this.rewritten.push(name);
      before.settled = before.text;
      before.writes += 1;
    }
    Object.assign(before, next);
  }
  judgeAppend(name, { text, settled }) {
    if (!text.startsWith(settled)) this.rewritten.push(name);
  }
  report() {
    this.look();
    for (const name of this.appends) {
      const seen = this.files.get(name);
      if (seen !== undefined) this.judgeAppend(name, seen);
    }
    const writes = [...this.files.values()].reduce((sum, each) => sum + each.writes, 0);
    return { writes, files: this.files.size, rewritten: this.rewritten, blindMs: this.blindMs };
  }
}

if (!isMainThread && workerData?.watched !== undefined) {
  const watch = new FolderWatch(workerData.watched, workerData.appends);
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
export async function watchFolder(folder, appends = []) {
  // 束ねた後の自分の場所は、この中身だけのファイルではない
  const worker = new Worker(join(REPO, 'test/live/gate/folderWatch.mjs'), {
    workerData: { watched: folder, appends },
  });
  let fail;
  const failed = new Promise((_, reject) => (fail = reject));
  // 見張りが落ちたら、結果を求めた時に落とす
  failed.catch(() => undefined);
  worker.on('error', fail);
  const answer = () => Promise.race([failed, new Promise((done) => worker.once('message', done))]);
  await answer();
  return () => {
    const report = answer();
    worker.postMessage('stop');
    return report;
  };
}
