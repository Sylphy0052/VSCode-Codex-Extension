/**
 * Codexが道具を使う前に起動する、審査の入口。拡張機能へ中身を渡し、利用者が答えるまで待って、答えを返す。
 *
 * 終了コード2で終わると、Codexは道具を断る。ほかの失敗と時間切れでは通してしまう（0.180.0で確かめた）ので、
 * 何が起きても2で終え、Codexが待つのをやめる前に自分から断る。
 */
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { REVIEW_WAIT_MS, readDoor } from './codexDoor';

function refuse(): never {
  process.stderr.write('The review did not answer, so this was not run. Stop and tell the user.');
  process.exit(2);
}
process.on('uncaughtException', refuse);
process.on('unhandledRejection', refuse);
setTimeout(refuse, REVIEW_WAIT_MS);

const { url, token } = readDoor(process.argv[2] ?? '');
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
const asking = request(url, { method: 'POST', headers }, (response) => {
  const parts: Buffer[] = [];
  response.on('data', (part: Buffer) => void parts.push(part));
  response.on('error', refuse);
  response.on('end', () => {
    const answer = Buffer.concat(parts).toString('utf8');
    // 途中で切れた答えを、通してよいという答えに読み違えない
    if (response.statusCode !== 200 || !response.complete) refuse();
    JSON.parse(answer);
    process.stdout.write(answer, () => process.exit(0));
  });
});
asking.on('error', refuse);
asking.end(readFileSync(0));
