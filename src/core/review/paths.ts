/** 場所だけで、利用者に聞くと決まる物。認証情報と、守りの設定。 */
import { readlinkSync, realpathSync } from 'node:fs';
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

/** これより長い場所は、どのOSでも開けない。 */
const MAX_PATH = 4096;
/** リンクが輪になっていれば、たどるのをやめる。 */
const MAX_LINKS = 40;

const linkOf = (path: string): string | undefined => {
  try {
    return readlinkSync(path).replace(/\\/g, '/');
  } catch {
    return undefined;
  }
};

/** 絶対の場所の、リンクをたどった先。まだ無い物は、ある親までたどる。先がまだ無いリンクも、先を返す。 */
export function realOf(path: string): string {
  if (path.length > MAX_PATH) return path;
  let [at, rest, links] = [path, '', 0];
  for (;;) {
    try {
      return posix.join(realpathSync.native(at).replace(/\\/g, '/'), rest);
    } catch {
      const link = links < MAX_LINKS ? linkOf(at) : undefined;
      const parent = posix.dirname(at);
      if (link !== undefined) {
        at = posix.resolve(parent, link);
        links += 1;
      } else if (parent === at) return path;
      else [at, rest] = [parent, posix.join(posix.basename(at), rest)];
    }
  }
}

/** 1回の審査（`Place`1つ）で見た場所。長い文では、同じ場所が何万回も出る。 */
const seen = new WeakMap<object, Map<string, readonly string[]>>();

/** 見分ける場所。書いてある場所のほかに、リンクをたどった先も見る。 */
function placesOf(path: string, place: Pick<Place, 'cwd' | 'home'>): readonly string[] {
  const known = seen.get(place) ?? new Map<string, readonly string[]>();
  seen.set(place, known);
  const at = locate(path, place);
  // 今いる場所が分からなくても、名前だけで分かる物がある
  const places =
    known.get(path) ?? (at === undefined ? [`/${path}`] : [...new Set([at, realOf(at)])]);
  known.set(path, places);
  return places;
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
  if (locate(path, place) === undefined) return false;
  return placesOf(path, place).some((at) =>
    HOME_SECRETS.some((each) => contains(at, `${place.home}/${each}`)),
  );
}

const matches = (paths: readonly string[], patterns: readonly RegExp[]): boolean =>
  paths.some((path) => patterns.some((pattern) => pattern.test(path)));

/** リポジトリの中の名前だけで見る。手元の場所とは限らないので、リンクはたどらない。 */
export const isCredentialName = (path: string): boolean => matches([`/${path}`], CREDENTIALS);

export function isCredential(path: string, place: Pick<Place, 'cwd' | 'home'>): boolean {
  return matches(placesOf(path, place), CREDENTIALS);
}

/** 書き込むと、ほかのコマンドの代わりに動くか。動かすだけなら聞かないので、守りの設定とは分ける。 */
export function isLauncher(path: string, place: Pick<Place, 'cwd' | 'home'>): boolean {
  if (locate(path, place) === undefined) return false;
  const homes = [place.home, realOf(place.home)];
  return placesOf(path, place).some((at) =>
    homes.some((home) => HOME_GUARDS.some((each) => contains(`${home}/${each}`, at))),
  );
}

export function isGuard(path: string, place: Pick<Place, 'cwd' | 'home'>): boolean {
  return matches(placesOf(path, place), GUARDS);
}
