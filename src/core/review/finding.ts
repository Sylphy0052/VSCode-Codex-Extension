/** 利用者が、リポジトリを決めて事前に許せる公開の操作。 */
export const DEEDS = ['push', 'create', 'merge'] as const;
export type Deed = (typeof DEEDS)[number];

/** 利用者に聞くべき理由。分類の名前は画面に出さず、理由の文を出す。 */
export interface Finding {
  kind: 'publish' | 'irreversible' | 'security' | 'unclear';
  reason: string;
  /** 事前に許せる公開なら、その操作。 */
  deed?: Deed;
}

export const publish = (reason: string, deed?: Deed): Finding => ({
  ...{ kind: 'publish', reason },
  ...(deed === undefined ? {} : { deed }),
});
export const irreversible = (reason: string): Finding => ({ kind: 'irreversible', reason });
export const security = (reason: string): Finding => ({ kind: 'security', reason });
export const unclear = (reason: string): Finding => ({ kind: 'unclear', reason });

/** 長い指定を、途中まで書いた形も含めて見分ける。`least`は、ほかの指定と紛れない最短の形。 */
export function hasLong(args: readonly string[], full: string, least = full): boolean {
  return args.some((arg) => {
    const name = arg.split('=', 1)[0] ?? '';
    return name.startsWith(least) && full.startsWith(name);
  });
}

/**
 * 1文字の指定が、まとめ書きも含めてあるか。`taking`の文字は値を取るので、その後ろは値とみなす。
 * `--`の後ろは指定ではない。
 */
export function hasShort(args: readonly string[], letters: string, taking = ''): boolean {
  const end = args.indexOf('--');
  return args.slice(0, end < 0 ? undefined : end).some((arg) => {
    if (!/^-[A-Za-z0-9]/.test(arg)) return false;
    for (const letter of arg.slice(1)) {
      if (letters.includes(letter)) return true;
      if (taking.includes(letter)) return false;
    }
    return false;
  });
}

/** 指定を除いた語。`taking`の指定は、次の語を値として読み飛ばす。 */
export function operands(args: readonly string[], taking: readonly string[] = []): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === '--') return [...out, ...args.slice(i + 1)];
    if (taking.includes(arg)) i += 1;
    else if (!arg.startsWith('-') || arg === '-') out.push(arg);
  }
  return out;
}

/** `-X 値`・`-X値`・`--name 値`・`--name=値`の値を、全部取り出す。 */
export function values(args: readonly string[], ...names: string[]): string[] {
  return args.flatMap((arg, i) => {
    if (names.includes(arg)) return [args[i + 1] ?? ''];
    const name = names.find((n) =>
      n.startsWith('--') ? arg.startsWith(`${n}=`) : arg.startsWith(n) && !arg.startsWith('--'),
    );
    return name === undefined ? [] : [arg.slice(name.length).replace(/^=/, '')];
  });
}
