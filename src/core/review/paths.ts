/** 場所だけで、利用者に聞くと決まる物。認証情報と、守りの設定。 */
import { lstatSync, readdirSync, readlinkSync } from 'node:fs';
import { posix } from 'node:path';

const ABSOLUTE = /^(?:\/|[A-Za-z]:\/)/;

export interface Place {
  /** コマンドが動く場所。`cd`の先が読めなければundefined。 */
  cwd: string | undefined;
  /** 会話の作業場所。 */
  root: string;
  home: string;
  /** 一時フォルダー。 */
  temps: readonly string[];
}

/** Windowsの書き方をそろえた、絶対の場所。`..`は残す。相対で、今いる場所が分からなければundefined。 */
function unfold(path: string, place: Pick<Place, 'cwd' | 'home'>): string | undefined {
  const plain = path
    .replace(/\\/g, '/')
    .replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, place.home.replace(/\\/g, '/'));
  if (ABSOLUTE.test(plain)) return plain;
  return place.cwd === undefined ? undefined : `${place.cwd.replace(/\\/g, '/')}/${plain}`;
}

/** 絶対の場所。相対で、今いる場所が分からなければundefined。 */
export function locate(path: string, place: Pick<Place, 'cwd' | 'home'>): string | undefined {
  const at = unfold(path, place);
  return at === undefined ? undefined : posix.normalize(at);
}

/** これより長い場所は、どのOSでも開けない。 */
const MAX_PATH = 4096;
/** リンクが輪になっていれば、たどるのをやめる。 */
const MAX_LINKS = 40;

/** 1つの場所を調べた結果。リンクなら先、無ければfalse、ほかの物はtrue。 */
type Found = string | boolean;

function lookAt(path: string): Found {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined) return false;
    return stat.isSymbolicLink() ? readlinkSync(path).replace(/\\/g, '/') : true;
  } catch {
    return false;
  }
}

/**
 * 絶対の場所の、リンクをたどった先。前から1段ずつ見るので、`リンク/..`は、リンクの先の親になる。
 * まだ無い物と、先がまだ無いリンクでも、できたときの場所を返す。known: 調べた結果の控え。
 */
export function realOf(given: string, known = new Map<string, Found>()): string {
  const path = given.replace(/\\/g, '/');
  if (path.length > MAX_PATH) return posix.normalize(path);
  const rootOf = (at: string): string => /^[A-Za-z]:\//.exec(at)?.[0] ?? '/';
  const partsOf = (at: string): string[] => at.split('/').reverse();
  let at = rootOf(path);
  const rest = partsOf(path.slice(at === '/' ? 0 : at.length));
  let [links, isMissing] = [0, false];
  for (let part = rest.pop(); part !== undefined; part = rest.pop()) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      at = at === rootOf(at) ? at : posix.dirname(at);
      isMissing = false;
      continue;
    }
    const next = posix.join(at, part);
    const found = isMissing ? false : (known.get(next) ?? lookAt(next));
    if (!isMissing) known.set(next, found);
    if (typeof found !== 'string') {
      at = next;
      isMissing = found === false;
      continue;
    }
    links += 1;
    if (links > MAX_LINKS) return posix.normalize(path);
    if (ABSOLUTE.test(found)) at = rootOf(found);
    rest.push(...partsOf(ABSOLUTE.test(found) ? found.slice(at === '/' ? 0 : at.length) : found));
  }
  return at;
}

/** 1回の審査（`Place`1つ）で調べた結果。長い文では、同じ場所が何万回も出る。 */
const seen = new WeakMap<object, Map<string, Found>>();
function seenIn(place: object): Map<string, Found> {
  const known = seen.get(place) ?? new Map<string, Found>();
  seen.set(place, known);
  return known;
}

/** 環境変数で置き場所を変えられる設定フォルダーと、既定の名前。 */
const MOVABLE = [
  ['CODEX_HOME', '.codex'],
  ['CLAUDE_CONFIG_DIR', '.claude'],
] as const;

/** 変えた置き場所の中なら、既定の場所に読み替えた物。 */
const usualOf = (at: string, place: Pick<Place, 'cwd' | 'home'>): string[] =>
  MOVABLE.flatMap(([name, folder]) => {
    const own = process.env[name];
    if (own === undefined || own === '') return [];
    return [posix.normalize(own.replace(/\\/g, '/')), realOf(own, seenIn(place))]
      .filter((each) => contains(each, at))
      .map((each) => posix.join(place.home.replace(/\\/g, '/'), folder, at.slice(each.length)));
  });

/** 見分ける場所。書いてある場所のほかに、リンクをたどった先も見る。 */
function placesOf(path: string, place: Pick<Place, 'cwd' | 'home'>): string[] {
  const at = unfold(path, place);
  // 今いる場所が分からなくても、名前だけで分かる物がある
  if (at === undefined) return [`/${path}`];
  return [posix.normalize(at), realOf(at, seenIn(place))].flatMap((each) => [
    each,
    ...usualOf(each, place),
  ]);
}

/** ホームの下の決まった場所と、リンクをたどった先。 */
const inHome = (place: Pick<Place, 'cwd' | 'home'>, names: readonly string[]): string[] =>
  names
    .map((each) => `${place.home}/${each}`)
    .flatMap((each) => [each, realOf(each, seenIn(place))]);

/** 消す対象の、親までのリンクをたどった場所。最後がリンクなら、消えるのはリンクだけ。中身を消すなら、最後もたどる。 */
export function removedAt(path: string, place: Place, isInside: boolean): string | undefined {
  const at = unfold(path, place);
  if (at === undefined) return undefined;
  const known = seenIn(place);
  const plain = at.replace(/\/+$/, '');
  return isInside || plain !== at
    ? realOf(plain, known)
    : posix.join(realOf(posix.dirname(at), known), posix.basename(at));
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

/** `*`などを含む1段が、その名前に当たりうるか。シェルと同じく、`.`で始まる名前には、`.`からしか当たらない。 */
function canBe(pattern: string, name: string): boolean {
  if (name.startsWith('.') && !pattern.startsWith('.')) return false;
  let ends = [0];
  for (const letter of pattern.replace(/\[[^\]]*\]/g, '?')) {
    const [least] = ends;
    if (least === undefined) return false;
    ends =
      letter === '*'
        ? Array.from({ length: name.length - least + 1 }, (_, i) => least + i)
        : ends.filter((at) => at < name.length && (letter === '?' || letter === name[at]));
    if (letter !== '*') ends = ends.map((at) => at + 1);
  }
  return ends.includes(name.length);
}

/** `*`などを含む段の後ろに続きがある場所を、そこに当たる名前で書き直した物。 */
export function spread(path: string, place: Place): string[] {
  const parts = path.split(/[\\/]/);
  const wild = parts.findIndex((part) => /[*?[]/.test(part));
  const rest = parts.slice(wild + 1);
  if (wild < 0 || !rest.some(Boolean)) return [];
  const folder = parts.slice(0, wild).join('/');
  const at = unfold(wild === 0 ? '.' : `${folder}/`, place);
  if (at === undefined) return [];
  try {
    return readdirSync(at)
      .filter((name) => canBe(parts[wild] ?? '', name))
      .map((name) => [...parts.slice(0, wild), name, ...rest].join('/'));
  } catch {
    return [];
  }
}

/** この場所をまとめて読むと、認証情報が読めるか。`*`などがあれば、当たりうる物で見る。 */
export function holdsCredentials(path: string, place: Pick<Place, 'cwd' | 'home'>): boolean {
  if (locate(path, place) === undefined) return false;
  const partsOf = (at: string): string[] => at.split(/[\\/]/).filter(Boolean);
  const secrets = inHome(place, HOME_SECRETS).map(partsOf);
  return placesOf(path, place).some((at) => {
    const parts = partsOf(at);
    return secrets.some(
      (names) =>
        (parts.length <= names.length || /[*?[]/.test(at)) &&
        names.slice(0, parts.length).every((name, i) => canBe(parts[i] ?? '', name)),
    );
  });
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
  const own = inHome(place, HOME_GUARDS);
  return placesOf(path, place).some((at) => own.some((each) => contains(each, at)));
}

export function isGuard(path: string, place: Pick<Place, 'cwd' | 'home'>): boolean {
  return matches(placesOf(path, place), GUARDS);
}
