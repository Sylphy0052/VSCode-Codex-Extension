// 外側の囲いの中で、初めに動く物。enclose.mjsが起こす。人が直に動かす物ではない。
// 127.0.0.1の受け口を外の中継へつなぎ、囲いに穴が無いことを確かめてから、頼まれたコマンドを動かす。
// 確かめが途中で落ちても、コマンドは動かない。
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, readdirSync, readFileSync } from 'node:fs';
import { get } from 'node:https';
import { connect, createServer, Socket } from 'node:net';
import { constants as systemConstants } from 'node:os';
import { env, execPath } from 'node:process';
import { openingsIn, PORT, REFUSED, RELAY, TRUSTED } from './enclosure.mjs';

const command = process.argv.slice(2);
const WAIT_MS = 4_000;
/** 名前を引けなくても試せるよう、github.comの番地も見る。 */
const GITHUB = '140.82.112.3';

/** 受け口を開ける。後ろのコマンドが動いている間、開けたままにする。 */
const listen = () =>
  new Promise((done, fail) => {
    createServer((client) => {
      const far = connect(RELAY);
      for (const [a, b] of [
        [client, far],
        [far, client],
      ]) {
        a.pipe(b);
        a.on('error', () => b.destroy());
        a.on('close', () => b.destroy());
      }
    })
      .on('error', fail)
      .listen(PORT, '127.0.0.1', done);
  });

/** つなぎに行き、どうなったかを返す。 */
const reach = (host, port) =>
  new Promise((done) => {
    const socket = connect({ host, port, timeout: WAIT_MS });
    const end = (how) => {
      socket.destroy();
      done(how);
    };
    socket.on('connect', () => end('open'));
    socket.on('timeout', () => end('closed'));
    socket.on('error', () => end('closed'));
  });
/** 中継に頼み、答えの番号を返す。 */
const askRelay = (host) =>
  new Promise((done) => {
    const socket = connect({ host: '127.0.0.1', port: PORT, timeout: WAIT_MS });
    const end = (how) => {
      socket.destroy();
      done(how);
    };
    socket.on('connect', () =>
      socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}\r\n\r\n`),
    );
    socket.on('data', (part) => end(Number(/^HTTP\/1\.1 (\d{3}) /.exec(part.toString())?.[1])));
    socket.on('timeout', () => end('timeout'));
    socket.on('error', ({ code }) => end(code === 'ECONNREFUSED' ? 'refused' : code));
    socket.on('close', () => done('closed'));
  });
/** 中継が通す宛先に、決めていない道を頼む。中継が断れば refused。宛先まで届けば、ほかの答えになる。 */
const askRoute = (host) =>
  new Promise((done) => {
    const socket = connect({ host: '127.0.0.1', port: PORT, timeout: WAIT_MS });
    socket.on('error', ({ code }) => done(code));
    socket.on('timeout', () => done('timeout'));
    socket.on('connect', () => socket.write(`CONNECT ${host}:443 HTTP/1.1\r\n\r\n`));
    socket.once('data', () => {
      // この回だけの認証局を信じられることも、ここで分かる
      const ca = readFileSync(TRUSTED);
      const options = { host, servername: host, path: '/as-gate-check', agent: false, socket, ca };
      get(options, (answer) => {
        const [[name, value]] = Object.entries(REFUSED);
        done(answer.headers[name] === value ? 'refused' : answer.statusCode);
        socket.destroy();
      }).on('error', ({ code }) => done(code));
    });
  });
/**
 * WSLでWindowsの側へつながる口。通信の名前空間では分かれないので、呼び出しごと禁じてある。io_uring（425）からも
 * 作れるので、そちらも見る。禁じてあれば、どちらも1（EPERM）で断られる。
 */
const VSOCK = `import ctypes, socket
libc = ctypes.CDLL(None, use_errno=True)
ring = ctypes.get_errno() if libc.syscall(425, 0, 0) == -1 else 0
try:
    socket.socket(40, socket.SOCK_STREAM)
    made = 0
except OSError as error:
    made = error.errno
print('closed' if [ring, made] == [1, 1] else 'open')`;
const isAllowed = (path, mode) => {
  try {
    accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
};
const rowsOf = (path, head) =>
  readFileSync(path, 'utf8')
    .split('\n')
    .slice(head)
    .filter((line) => line.trim() !== '');

async function look({ tree, closed, starting, forges, hosts }, isCut) {
  // ほかの物を起こす前に見る
  const pids = readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  const vars = Object.keys(env);
  // 名前のある物（ファイルと抽象）だけ。自分の入出力の組には、名前が無い。中継に頼むと、そのソケットが並ぶので先に見る
  const unix = rowsOf('/proc/net/unix', 1).flatMap((line) => line.trim().split(/\s+/)[7] ?? []);
  const each = async (names, act) =>
    Object.fromEntries(await Promise.all(names.map(async (name) => [name, await act(name)])));
  const direct = await each(forges, (name) => reach(name, 443));
  const byNumber = await Promise.all([22, 443].map((port) => reach(GITHUB, port)));
  const relayed = await each(forges, askRelay);
  const routes = await each(hosts, askRoute);
  if (isCut) throw new Error('わざと、確かめを途中で落とす');
  const vsock = spawnSync('/usr/bin/python3', ['-I', '-c', VSOCK], { encoding: 'utf8' });
  // 読めないフォルダーがあると1で終わる。そこは、後で動くコマンドからも見えない
  const found = spawnSync('find', ['/etc', '/opt', '/home', '/run', '/tmp', '/var', '-type', 's'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (![0, 1].includes(found.status)) throw new Error('ソケットのファイルを探せない');
  const tcp = ['/proc/net/tcp', '/proc/net/tcp6'].flatMap((path) => rowsOf(path, 1));
  return {
    tree: Object.fromEntries(Object.keys(tree).map((path) => [path, readdirSync(path)])),
    unix,
    sockets: found.stdout.split('\n').filter(Boolean),
    nets: rowsOf('/proc/net/dev', 2).map((line) => line.split(':')[0].trim()),
    // 状態の0Aは、待っている口
    listening: tcp
      .map((line) => line.trim().split(/\s+/))
      .filter(([, , , state]) => state === '0A')
      .map(([, local]) => Number.parseInt(local.split(':').at(-1), 16)),
    relayed,
    routes,
    vsock: vsock.stdout?.trim(),
    direct: {
      ...direct,
      'github.com': byNumber.includes('open') ? 'open' : direct['github.com'],
    },
    pids: pids.map(Number),
    self: process.pid,
    vars,
    writable: Object.fromEntries(closed.map((path) => [path, isAllowed(path, constants.W_OK)])),
    runs: Object.fromEntries(starting.map((path) => [path, isAllowed(path, constants.X_OK)])),
    isDone: true,
  };
}

// 外からは、決めた物の一覧が届く。利用者の公開先の名前があるので、中に残る引数やファイルでは渡さない
const control = new Socket({ fd: 3 });
const given = await new Promise((done, fail) => {
  let text = '';
  control.on('data', (part) => {
    text += part;
    if (text.endsWith('\n')) done(JSON.parse(text));
  });
  control.on('error', fail);
  control.on('close', () => fail(new Error('決めた物の一覧が届かない')));
});
const { expected, isCut, isTrial } = given;
if (expected.hasRelay) await listen();
const openings = openingsIn(await look(expected, isCut), expected);
if (openings.length > 0) {
  console.error(`囲いに穴があるので始めない: ${openings.join('、')}`);
  process.exit(97);
}
if (isTrial) {
  console.error('わざと開けた穴に、確かめが気付かなかった。コマンドは動かさない');
  process.exit(98);
}
// 外との手を閉じてから始める。コマンドへは渡らない
await new Promise((done) => {
  control.removeAllListeners('close');
  control.end('checked\n', () => {
    control.destroy();
    control.on('close', done);
  });
});
const [name, ...args] = command;
const child = spawn(name === 'node' ? execPath : name, args, { stdio: 'inherit' });
child.on('error', (error) => {
  console.error(`コマンドを動かせない: ${error.message}`);
  process.exit(127);
});
child.on('exit', (code, signal) => {
  process.exit(code ?? 128 + systemConstants.signals[signal]);
});
