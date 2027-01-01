/** 場所だけで、利用者に聞くと決まる物。認証情報と、守りの設定。 */
import { posix } from 'node:path';

export interface Place {
  /** コマンドが動く場所。`cd`の先が読めなければundefined。 */
  cwd: string | undefined;
  /** 会話の作業場所。 */
  root: string;
  home: string;
  /** 一時フォルダー。 */
  temps: readonly string[];
}

/** Windowsの書き方もそろえた、絶対の場所。相対で、今いる場所が分からなければundefined。 */
export function locate(path: string, place: Pick<Place, 'cwd' | 'home'>): string | undefined {
  const plain = path
    .replace(/\\/g, '/')
    .replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, place.home.replace(/\\/g, '/'));
  if (/^(?:\/|[A-Za-z]:\/)/.test(plain)) return posix.normalize(plain);
  return place.cwd === undefined
    ? undefined
    : posix.normalize(`${place.cwd.replace(/\\/g, '/')}/${plain}`);
}

/** `parent`より下か。同じ場所は含めない。 */
export function isBelow(path: string, parent: string): boolean {
  const base = posix.normalize(parent.replace(/\\/g, '/')).replace(/\/$/, '');
  return path.startsWith(`${base}/`) && path.replace(/\/$/, '') !== base;
}

/** `parent`が`path`そのものか、その上の場所か。ホームや`/`で始めた会話では、作業場所の下も守る。 */
export function contains(parent: string, path: string): boolean {
  const base = posix.normalize(parent.replace(/\\/g, '/')).replace(/\/$/, '');
  const inside = posix.normalize(path.replace(/\\/g, '/')).replace(/\/$/, '');
  return inside === base || inside.startsWith(`${base}/`);
}

const CREDENTIALS: readonly RegExp[] = [
  /\/\.ssh(?:\/(?!(?:known_hosts|config|[^/]+\.pub)$)|$)/i,
  /(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)(?:[_-][\w-]+)?$/i,
  /\/\.aws\/(?:credentials|sso|cli)/i,
  /\/\.azure\//i,
  /\/gcloud\/.*(?:credential|token)/i,
  /\/(?:gh|glab-cli)\/(?:hosts|config)\.yml$/i,
  /\/[._]netrc$/i,
  /\/\.(?:npmrc|pypirc|git-credentials|vault-token)$/i,
  /\/\.docker\/config\.json$/i,
  /\/\.kube\/config/i,
  /\/\.(?:gnupg|password-store)(?:\/|$)/i,
  /\/\.(?:cargo|gem|terraform\.d)\/credentials/i,
  /\/\.codex\/auth\.json$/i,
  /\/\.claude\/\.credentials\.json$/i,
  /\/\.gemini\/.*(?:oauth|cred|token|account)/i,
  /(?:^|\/)\.env(?:\.(?!(?:example|sample|template|dist|defaults?|test)$)[\w.-]+)?$/i,
  /\.(?:pem|p12|pfx|jks|keystore|kdbx)$/i,
  /\/proc\/[^/]+\/environ$/,
  /^\/etc\/(?:g?shadow|sudoers)/,
];

/** AIが書き換えると、この後の守りが変わるか、次に開いたときに勝手に動く物。 */
const GUARDS: readonly RegExp[] = [
  /\/\.claude\/(?:settings(?:\.local)?\.json|hooks(?:\/|$))/i,
  /\/\.claude\.json$/i,
  /\/\.codex\/(?:config\.toml|hooks|rules)/i,
  /\/\.gemini\/(?:.*\/)?(?:settings|config|hooks|permissions)[^/]*/i,
  /\/\.mcp\.json$/i,
  /\/\.git\/(?!info\/exclude$|(?:\w+_)?(?:MSG|EDITMSG)$|\*|$)/i,
  /\/\.gitconfig$|\/\.config\/git\//i,
  /\/\.(?:bashrc|bash_profile|bash_login|bash_aliases|profile|zshrc|zshenv|zprofile)$/i,
  // VS Codeとその仲間の、利用者の設定。フォルダーの名前は、作り手ごとに違う
  /\/(?:User|Machine)\/(?:profiles\/[^/]+\/)?(?:settings|tasks|mcp)\.json$/i,
  // sshとgitが、つなぐ途中で動かす物
  /\/\.ssh\/config$/i,
  /\/\.(?:husky|githooks)(?:\/|$)/i,
  /\/sylphy0052\.vscode-codex-extension(?:-[^/]+)?(?:\/|$)/i,
  /\/(?:systemd\/user|autostart|LaunchAgents)\//i,
  /^\/etc\//,
];

/** 名前が、ほかのコマンドの代わりに動く場所。 */
const HOME_GUARDS = ['.local/bin', 'bin', '.claude/bin', '.claude/plugins'];
/** 認証情報があるフォルダー。中を探すと、名前を書かなくても読める。 */
const HOME_SECRETS = (
  '.ssh .aws .azure .kube .docker .gnupg .password-store .config/gh .config/glab-cli ' +
  '.config/gcloud .codex/auth.json .claude/.credentials.json .gemini .git-credentials .netrc .npmrc'
).split(' ');

/** この下をまとめて探すと、認証情報が読めるか。 */
export function holdsCredentials(path: string, place: Pick<Place, 'cwd' | 'home'>): boolean {
  const at = locate(path, place);
  if (at === undefined) return false;
  return HOME_SECRETS.some((each) => contains(at, `${place.home}/${each}`));
}

const matches = (path: string | undefined, patterns: readonly RegExp[]): boolean =>
  path !== undefined && patterns.some((pattern) => pattern.test(path));

export function isCredential(path: string, place: Pick<Place, 'cwd' | 'home'>): boolean {
  // 今いる場所が分からなくても、名前だけで分かる物がある
  return matches(locate(path, place) ?? `/${path}`, CREDENTIALS);
}

/** 書き込むと、ほかのコマンドの代わりに動くか。動かすだけなら聞かないので、守りの設定とは分ける。 */
export function isLauncher(path: string, place: Pick<Place, 'cwd' | 'home'>): boolean {
  const at = locate(path, place);
  return at !== undefined && HOME_GUARDS.some((each) => contains(`${place.home}/${each}`, at));
}

export function isGuard(path: string, place: Pick<Place, 'cwd' | 'home'>): boolean {
  return matches(locate(path, place) ?? `/${path}`, GUARDS);
}
