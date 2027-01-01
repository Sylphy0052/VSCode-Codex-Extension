/** ghとglabの指定を読む。知らない指定が1つでもあれば断る。 */
import type { Arg } from './form';
import { Unsure } from './desk';

/** 指定の名前から、1文字の形と、値を取らないかを引く。 */
type Spec = ReadonlyMap<string, { short: string; isSwitch: boolean }>;

/** `名前/1文字`を空白で並べた文から作る。後ろに`!`が付く物は、値を取らない。 */
function toSpec(text: string): Spec {
  return new Map(
    text.split(' ').map((entry) => {
      const [name = '', short = ''] = entry.replace('!', '').split('/');
      return [name, { short, isSwitch: entry.endsWith('!') }];
    }),
  );
}

const SPECS = {
  'gh create': toSpec(
    'title/t body/b body-file/F base/B head/H draft/d! label/l assignee/a reviewer/r milestone/m repo/R',
  ),
  'glab create': toSpec(
    'title/t description/d description-file source-branch/s target-branch/b draft! label/l ' +
      'assignee/a reviewer milestone/m remove-source-branch! squash-before-merge! yes/y! repo/R',
  ),
  'gh merge': toSpec(
    'merge/m! rebase/r! squash/s! delete-branch/d! match-head-commit subject/t body/b ' +
      'body-file/F repo/R admin!',
  ),
  'glab merge': toSpec(
    'yes/y! sha remove-source-branch/d! auto-merge! squash/s! rebase/r! message/m repo/R',
  ),
};

export interface Flags {
  /** 指定と値。値を取らない指定は、trueかfalse。 */
  given: ReadonlyMap<string, readonly Arg[]>;
  operands: readonly Arg[];
}

const refuse = (name: string): never => {
  throw new Unsure(`確かめ方を知らない指定がある（${/^-[\w-]*/.exec(name)?.[0] ?? '-'}）`);
};

export function readFlags(kind: keyof typeof SPECS, args: readonly Arg[]): Flags {
  const spec = SPECS[kind];
  const shorts = new Map([...spec].map(([name, { short }]) => [short, name]));
  const given = new Map<string, Arg[]>();
  const operands: Arg[] = [];
  const rest = [...args];
  const add = (name: string, value: Arg): void => {
    given.set(name, [...(given.get(name) ?? []), value]);
  };
  const addSwitch = (name: string, said: string): void => {
    if (!/^(?:true|false)$/.test(said)) refuse(`--${name}`);
    add(name, { text: said });
  };
  const next = (name: string): Arg => rest.shift() ?? refuse(`--${name}`);
  const readLong = (arg: Arg): void => {
    const end = arg.text.indexOf('=');
    const name = arg.text.slice(2, end < 0 ? undefined : end);
    const known = spec.get(name) ?? refuse(arg.text);
    const value = end < 0 ? undefined : { ...arg, text: arg.text.slice(end + 1) };
    if (known.isSwitch) addSwitch(name, value?.text ?? 'true');
    else add(name, value ?? next(name));
  };
  const readShort = (arg: Arg): void => {
    for (let i = 1; i < arg.text.length; i += 1) {
      const name = shorts.get(arg.text.charAt(i)) ?? refuse(arg.text);
      const after = arg.text.slice(i + 1);
      if (spec.get(name)?.isSwitch !== true) {
        add(name, after === '' ? next(name) : { ...arg, text: after.replace(/^=/, '') });
        return;
      }
      if (after.startsWith('=')) {
        addSwitch(name, after.slice(1));
        return;
      }
      add(name, { text: 'true' });
    }
  };
  for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
    if (arg.text.startsWith('--')) readLong(arg);
    else if (/^-./.test(arg.text)) readShort(arg);
    else operands.push(arg);
  }
  return { given, operands };
}

/** 値を取らない指定が、オンか。2回書くと後の方が効くが、1つでもオンならオンとみなす。 */
export const isOn = ({ given }: Flags, name: string): boolean =>
  given.get(name)?.some(({ text }) => text === 'true') === true;

/** 1回だけ書いた指定の、決まった値。無ければundefined。 */
export function one({ given }: Flags, name: string): string | undefined {
  const [value, ...more] = given.get(name) ?? [];
  if (value === undefined) return undefined;
  if (more.length > 0 || value.file !== undefined || value.isHead === true || value.text === '') {
    throw new Unsure(`--${name}の値が決まらない`);
  }
  return value.text;
}
