/** Claude Codeの道具の見せ方と、計画モードで使わせてよいかの見分け。 */
import { isAbsolute, relative } from 'node:path';

export type Input = Record<string, unknown>;

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const oneLine = (value: string): string => value.trim().split('\n')[0] ?? '';

function near(path: string, cwd: string): string {
  const short = isAbsolute(path) ? relative(cwd, path) : path;
  return short === '' || short.startsWith('..') ? path : short;
}
function lines(mark: string, value: unknown): string {
  return text(value)
    .split('\n')
    .map((line) => `${mark} ${line}`)
    .join('\n');
}

/** 経過に出す1行と、開いたときに見せる中身。許可を求めるときは、実行する内容を省かずに見せる。 */
export function describeTool(
  name: string,
  input: Input,
  cwd: string,
): { title: string; detail?: string } {
  const path = text(input['file_path'] ?? input['notebook_path'] ?? input['path']);
  switch (name) {
    case 'Bash':
      return { title: `Bash: ${oneLine(text(input['command']))}`, detail: text(input['command']) };
    case 'Read':
      return { title: `Read: ${near(path, cwd)}` };
    case 'Write':
      return { title: `Write: ${near(path, cwd)}`, detail: text(input['content']) };
    case 'Edit':
      return {
        title: `Edit: ${near(path, cwd)}`,
        detail: `${lines('-', input['old_string'])}\n${lines('+', input['new_string'])}`,
      };
    case 'Grep':
    case 'Glob':
      return {
        title: `${name}: ${text(input['pattern'])}${path === '' ? '' : ` (${near(path, cwd)})`}`,
      };
    default: {
      const about = oneLine(text(input['description'] ?? input['query'] ?? input['url'] ?? path));
      return {
        title: about === '' ? name : `${name}: ${about}`,
        detail: JSON.stringify(input, null, 2),
      };
    }
  }
}

const WRITERS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
/** 引数に関わらず読むだけのコマンド。ここに無い物は、計画中は利用者に聞く。 */
const READERS =
  /^(?:ls|cat|head|tail|wc|pwd|which|file|stat|du|df|date|grep|rg|tree|od|xxd|sort|uniq|cut|cmp|diff|md5sum|sha256sum|basename|dirname|realpath|git (?:status|log|diff|show|blame|rev-parse|ls-files|ls-remote|merge-base))(?:\s|$)/;
/** 別のコマンドを続けたり、書き込んだりできる記号と指定。 */
const RISKY = /[;&|<>`$()\n\\]|\s--?(?:o|output|exec|pre|ext-diff|textconv|open-files-in-pager)/;
const READING_NAME =
  /(?:^|_)(?:explore|get|list|search|read|fetch|query|find|recall|resolve)(?:_|$)/;

export function isPlanFile(path: string): boolean {
  return /[\\/]\.claude[\\/]plans[\\/][^\\/]+\.md$/.test(path);
}

/**
 * 計画中に道具を使う前の判断。利用者の設定で許してあっても、計画が承認されるまでは変更を通さない。
 * undefinedは、CLIの設定に従う。
 */
export function guardPlan(name: string, input: Input): 'deny' | 'ask' | undefined {
  if (WRITERS.has(name)) {
    return isPlanFile(text(input['file_path'] ?? input['notebook_path'])) ? undefined : 'deny';
  }
  if (name === 'Bash' || name === 'PowerShell') {
    const command = text(input['command']).trim();
    return READERS.test(command) && !RISKY.test(command) ? undefined : 'ask';
  }
  if (name.startsWith('mcp__')) {
    return READING_NAME.test(name.split('__').slice(2).join('__')) ? undefined : 'ask';
  }
  return undefined;
}
