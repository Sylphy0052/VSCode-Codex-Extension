/** `/`の候補。3つのCLIの違う返事を、同じ形にそろえる。 */
import type { CommandOption } from '../../shared/model';
import { oneLine } from './raw';

const MAX_NOTE = 300;

/** 名前の無い物と、同じ名前の2つ目からは除く。 */
export function toCommands(
  raw: { name: string; note?: string; hint?: string }[],
  isHidden: (name: string) => boolean = () => false,
): CommandOption[] {
  const seen = new Set<string>();
  return raw.flatMap(({ name, note = '', hint = '' }) => {
    if (name === '' || seen.has(name) || isHidden(name)) return [];
    seen.add(name);
    const short = oneLine(note).slice(0, MAX_NOTE);
    return [{ name, ...(short === '' ? {} : { note: short }), ...(hint === '' ? {} : { hint }) }];
  });
}
