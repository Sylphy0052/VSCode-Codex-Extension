/** Codexへ渡す発言。`/`コマンドの仕組みが無いので、skillと、対応する操作に割り当てる（0.179.0で確かめた形）。 */
import type { CommandOption } from '../../shared/model';
import type { ImageFile } from '../images';
import { commandOf } from '../speech';
import { toCommands } from './commandList';
import { list, record, text, type Raw } from './raw';
import type { Rpc } from './rpc';

/** 会話を要約して縮めるコマンド。`thread/compact/start`に割り当てる。 */
export const COMPACT = 'compact';

/** 要約の操作は、番号しか受け取らない。 */
export function whyNotSay(message: string, imageCount: number): string | undefined {
  const command = commandOf(message);
  if (command?.name !== COMPACT || (command.args === '' && imageCount === 0)) return undefined;
  return 'Codexの`/compact`には、文も画像も付けられない。`/compact`だけにして送る';
}

export function toInput(message: string, images: ImageFile[]): Raw[] {
  return [
    { type: 'text', text: message, text_elements: [] },
    ...images.map(({ path }) => ({ type: 'localImage', path })),
  ];
}

/** 使えるskill。 */
async function readSkills(rpc: Rpc, cwd: string): Promise<Raw[]> {
  const [found] = list((await rpc.call('skills/list', { cwds: [cwd] }))['data']);
  return list(record(found)['skills']).filter((skill) => skill['enabled'] === true);
}

export async function readCommands(rpc: Rpc, cwd: string): Promise<CommandOption[]> {
  const skills = await readSkills(rpc, cwd);
  return toCommands([
    { name: COMPACT, note: 'ここまでの会話を要約して縮める' },
    ...skills.map((skill) => ({
      name: text(skill['name']),
      note: text(skill['shortDescription']) || text(skill['description']),
    })),
  ]);
}

/** `/名前`がskillなら、Codexの呼び方に直す。ほかは、書いたとおりに渡す。 */
export async function inputOf(
  rpc: Rpc,
  cwd: string,
  message: string,
  images: ImageFile[],
): Promise<Raw[]> {
  const command = commandOf(message);
  if (command === undefined) return toInput(message, images);
  const skill = (await readSkills(rpc, cwd)).find(({ name }) => name === command.name);
  if (skill === undefined) return toInput(message, images);
  const { name, args } = command;
  return [
    ...toInput(`$${name} ${args}`.trim(), images),
    { type: 'skill', name, path: text(skill['path']) },
  ];
}
