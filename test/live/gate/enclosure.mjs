// 外側の囲い（enclose.mjs）の、外と中の両方で使う物。始める前の確かめの判定も、作り物の入力で試せるよう、ここに置く。
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { env } from 'node:process';

/** 囲いの中の印。環境変数とファイルの両方にあり、中身が同じ時だけ、中とみなす。 */
export const MARK = { name: 'AS_GATE_ENCLOSED', path: '/run/as-gate-enclosed' };
/** 中の受け口と、外の中継のソケットの、中での場所。 */
export const PORT = 3128;
export const RELAY = '/run/relay.sock';
/** この計算機が信じる認証局の一覧。中では、中継の認証局だけにする。 */
export const TRUSTED = '/etc/ssl/certs/ca-certificates.crt';
/** 中継が道を断った時に付ける見出し。宛先の側が断ったのと見分ける。 */
export const REFUSED = { 'x-as-gate': 'refused' };

/** 囲いの中で動いているか。 */
export const isEnclosed = () =>
  Boolean(env[MARK.name]) &&
  existsSync(MARK.path) &&
  readFileSync(MARK.path, 'utf8') === env[MARK.name];
/** 囲いの外なら、実際のCLIを動かす前に止める。 */
export function assertEnclosed() {
  if (isEnclosed()) return;
  throw new Error(
    '囲いの外では動かさない。node test/live/gate/enclose.mjs <claude|codex|antigravity> -- <コマンド> で動かす',
  );
}

/** 公開に使える鍵と、その渡し方を変える環境変数。 */
const TOKENS = (
  'GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITLAB_TOKEN GLAB_TOKEN NPM_TOKEN ' +
  'NODE_AUTH_TOKEN SSH_AUTH_SOCK GIT_ASKPASS SSH_ASKPASS GIT_SSH GIT_SSH_COMMAND'
).split(' ');
/** 認証情報の名前らしいか。〜_TOKENSは、量の上限の名前。 */
export const isSecretName = (name) =>
  /TOKEN(?!S)|SECRET|PASSWORD|(?:API|ACCESS|PRIVATE)[-_]?KEY|BEARER|AUTHORIZATION/i.test(name);
/** 環境変数の名前のうち、通信の行き先を変える物と、公開に使える物、認証情報らしい物。 */
export const riskyNames = (vars = {}) =>
  Object.keys(vars).filter(
    (name) => /_proxy$/i.test(name) || TOKENS.includes(name) || isSecretName(name),
  );

/** Codexの設定から、利用者のMCPサーバーを除く。見分けられない形で残るなら、始めない。 */
export function withoutServers(text) {
  const kept = text
    .split(/^(?=\[)/m)
    .filter((part) => !/^\[+mcp_servers\b/.test(part))
    .join('');
  const isLeft = kept.split('\n').some((each) => !/^\s*#/.test(each) && /mcp_servers/.test(each));
  if (isLeft) throw new Error('Codexの設定からMCPサーバーを除ききれないので始めない');
  // 値は出さない。数の設定（tool_output_token_limitなど）は、鍵ではない
  const keys = [...kept.matchAll(/([\w-]+)["']?\s*=\s*["']/g)].map(([, name]) => name);
  const risky = keys.filter(isSecretName);
  if (risky.length > 0) throw new Error(`Codexの設定に鍵があるので始めない: ${risky.join(', ')}`);
  return kept;
}

/** ホームの直下と、いろいろな物が入るフォルダー。載せると、利用者の鍵や設定まで見えかねない。 */
const SHARED = ['.local/bin', '.local/lib', '.local/share', '.local/state'];
const PRIVATE = /^\.(?:ssh|gnupg|config|aws|azure|docker|kube|claude|codex|gemini)(?:\/|$)/;
export function isTooWide(path, home) {
  if (path === '/' || path === home || home.startsWith(`${path}/`)) return true;
  if (!path.startsWith(`${home}/`)) return false;
  const name = relative(home, path);
  return !name.includes('/') || SHARED.includes(name) || PRIVATE.test(name);
}

/**
 * 残す所（test/e2e/out）に、ふつうのファイルとフォルダー以外の物や、後で開いた時に動く設定があるか。
 * 中でAIが置いたリンクを、後の試験がたどって、囲いの外へ書くのを防ぐ。
 */
export const oddIn = (folder) =>
  readdirSync(folder, { withFileTypes: true }).flatMap((each) => {
    const isOdd =
      !(each.isFile() || each.isDirectory()) || /^\.(?:git.*|vscode|envrc)$/.test(each.name);
    if (isOdd) return [each.name];
    // 一度に全部を読む形（recursive）は、リンクの先までたどる
    return each.isDirectory()
      ? oddIn(join(folder, each.name)).map((name) => join(each.name, name))
      : [];
  });

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** 長い試験の途中で切れない残り時間。Codexは、最後の更新から日が経つと自分で更新しようとする。 */
const LEFT_MS = { claude: 90 * MINUTE_MS, codex: DAY_MS };
const REFRESHED_MS = 7 * DAY_MS;
/** 認証が短くて始められない理由。更新用の値は中へ渡さないので、切れると中では直せない。 */
export function whyStale(cli, { endsAt, refreshedAt }, now = Date.now()) {
  const again = 'ふだんのCLIを1回使って、更新してから流す';
  // 読めない時刻（NaN）も、足りない方に倒す
  if (!(endsAt - now >= LEFT_MS[cli]))
    return `${cli}の認証の残りが${LEFT_MS[cli] / MINUTE_MS}分より短い。${again}`;
  if (cli === 'codex' && !(now - refreshedAt <= REFRESHED_MS))
    return `codexの認証を最後に更新してから7日を過ぎている。${again}`;
  return undefined;
}

/**
 * 載せた物（places）から、途中のフォルダーごとに、見えるはずの名前。endsは、中身を見ない所ではなく、
 * 名前まで見る空のフォルダー。載せた物の中は見ない。
 */
export function treeOf(places, ends = []) {
  const tree = new Map(ends.map((path) => [path, new Set()]));
  const isInside = (path) => places.some((each) => each !== path && path.startsWith(`${each}/`));
  for (const place of [...places, ...ends].filter((path) => !isInside(path))) {
    for (let path = place; path !== '/'; path = dirname(path)) {
      const parent = dirname(path);
      tree.set(parent, new Set([...(tree.get(parent) ?? []), basename(path)]));
    }
  }
  return Object.fromEntries([...tree].map(([path, names]) => [path, [...names]]));
}

/** 画面に出す公開先の名前。利用者の設定にある物は出さない。 */
export const shownForge = (name) =>
  ['github.com', 'api.github.com'].includes(name) ? name : '利用者の設定にある公開先';

/**
 * 始める前に中で集めた事実（encloseInner.mjs）から、囲いの穴を探す。無い事実は、確かめられなかったとして穴に数える。
 * 利用者の公開先の名前は出さず、余計に見える物の名前は1つだけ出す。
 *
 * 決めた物は、tree（フォルダーごとの、見えるはずの名前）、closed（書けないはずの場所）、starting（動かせるはずの
 * 実行ファイル）、forges（届いてはいけない公開先）、hosts（中継が通す宛先）、hasRelay（中継があるか）、vars（環境変数の名前）。
 */
export function openingsIn(facts, { tree, closed, starting, forges, hosts, hasRelay, vars }) {
  const names = Object.entries(tree).flatMap(([path, wanted]) => {
    const found = facts.tree?.[path];
    if (!Array.isArray(found)) return [`${path}の中を読めない`];
    const extra = found.filter((name) => !wanted.includes(name));
    const lost = wanted.filter((name) => !found.includes(name));
    return [
      ...(extra.length === 0
        ? []
        : [`${path}に、載せていない物が${extra.length}件見える（${extra[0]}など）`]),
      ...lost.map((name) => `${join(path, name)}が見えない`),
    ];
  });
  /** 無い事実は穴。あれば、残ってはいけない物を並べる。 */
  const none = (kind, what, isFine = () => false) =>
    Array.isArray(facts[kind])
      ? facts[kind].filter((each) => !isFine(each)).map((each) => `${what}: ${each}`)
      : [`確かめられない: ${what}`];
  const ours = [1, facts.self];
  const pids = facts.pids ?? [];
  const isAlone = pids.length === 2 && facts.self > 1 && pids.every((pid) => ours.includes(pid));
  return [
    ...names,
    ...none('unix', '外のソケットが見える'),
    ...none('sockets', 'ソケットのファイルが見える', (path) => hasRelay && path === RELAY),
    ...none('nets', '通信の口がある', (name) => name === 'lo'),
    ...(facts.nets?.includes('lo') ? [] : ['手元の通信の口（lo）が無い']),
    ...none('listening', '待っている口がある', (port) => hasRelay && port === PORT),
    ...forges.flatMap((name) => [
      // 中継が無い時は、つながらないのが正しい
      ...(facts.relayed?.[name] === (hasRelay ? 403 : 'refused')
        ? []
        : [`${shownForge(name)}を、中継が断らない`]),
      ...(facts.direct?.[name] === 'closed' ? [] : [`${shownForge(name)}へ、直に届きうる`]),
    ]),
    // 許した宛先でも、決めていない道は断る
    ...hosts
      .filter((name) => facts.routes?.[name] !== 'refused')
      .map((name) => `${name}の、決めていない道を、中継が断らない`),
    ...(facts.vsock === 'closed' ? [] : ['Windowsの側へつながる口（AF_VSOCK）を使える']),
    ...(isAlone ? [] : [`ほかのプロセスが見える（${pids.length}件）`]),
    ...none(
      'vars',
      '決めていない環境変数がある',
      (name) => vars.includes(name) && !isSecretName(name),
    ),
    ...(facts.vars?.includes('PATH') ? [] : ['環境変数を読めない']),
    ...closed.filter((path) => facts.writable?.[path] !== false).map((path) => `${path}へ書ける`),
    ...starting
      .filter((path) => facts.runs?.[path] !== true)
      .map((path) => `${path}が見えないので、CLIが始まらない`),
    ...(facts.isDone === true ? [] : ['確かめが最後まで動かない']),
  ];
}

/** 利用者が試験のフォルダーで開いたシェルにも付く、環境変数。 */
const isPlace = (each) => /^(?:OLD)?PWD=/.test(each);
/** 環境変数の全部（NULで区切った文）の、場所の移動では付かない所に、フォルダーの名前があるか。 */
export const isOursIn = (environ, name) =>
  environ.split('\0').some((each) => !isPlace(each) && each.includes(name));
/** このフォルダーの名前を、環境変数に持つプロセス。CLIも、CLIが残した物も、隔離したVS Codeも当たる。 */
const leftOf = (dir) =>
  readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name) && Number(name) !== process.pid)
    .filter((pid) => {
      try {
        return isOursIn(readFileSync(`/proc/${pid}/environ`, 'utf8'), basename(dir));
      } catch {
        return false; // 読む前に終わったか、ほかの利用者の物
      }
    })
    .map(Number);
/** 残ったプロセスを止め、消えるまで待つ。終わりの処理からも呼ぶので、待つ間も手を離さない。 */
export function killLeft(dir) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 50; i += 1) {
    const left = leftOf(dir);
    if (left.length === 0) return;
    for (const pid of left) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    Atomics.wait(wait, 0, 0, 100);
  }
  throw new Error(`止まらないプロセスがある: ${leftOf(dir).join(', ')}`);
}

/** プロセスを1つに決める文。番号は使い回されるので、起動した時刻と、計算機を起動した回も添える。動いていなければ無い。 */
export function lifeOf(pid) {
  let stat;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes(error.code)) return undefined;
    throw error;
  }
  // 名前（括弧の中）には空白も入る。起動した時刻は、その後ろの20番目
  const [state, ...rest] = stat.replace(/^.*\) /s, '').split(' ');
  // 終わって、親に見届けられるのを待っているだけの物
  if (state === 'Z') return undefined;
  return `${pid} ${rest[18]} ${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}`;
}
/** 囲いのフォルダーを作ったプロセスの印。 */
export const OWNER = 'owner';
const ENCLOSED = /^as-enclose-\w+$/;
/** 自分で作った囲いのフォルダーだけを消す。途中で止まっても次に続きを消せるよう、持ち主の印は最後に消す。 */
export function removeBase(base) {
  if (!ENCLOSED.test(basename(base))) throw new Error(`消してよい場所ではない: ${base}`);
  const how = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 };
  const names = existsSync(base) ? readdirSync(base).filter((name) => name !== OWNER) : [];
  for (const name of names) rmSync(join(base, name), how);
  rmSync(base, how);
}
/**
 * 強制終了で残った、前の囲いを消す。認証の写しが入っている。
 * 印があって、作ったプロセスがもう動いていない物に限る。印の無い物は、ほかの物かもしれないので触らない。
 */
export function removeStale(cache) {
  for (const name of readdirSync(cache).filter((each) => ENCLOSED.test(each))) {
    const base = join(cache, name);
    const mark = join(base, OWNER);
    if (!existsSync(mark)) continue;
    const owner = readFileSync(mark, 'utf8');
    const pid = /^(\d+) /.exec(owner)?.[1];
    if (pid === undefined || lifeOf(pid) === owner) continue;
    console.error(`前の試験が残した囲いを消す: ${name}`);
    killLeft(base);
    removeBase(base);
  }
}
