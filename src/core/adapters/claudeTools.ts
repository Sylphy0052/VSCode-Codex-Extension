/** Claude Codeの道具の見せ方と、計画モードで使わせてよいかの見分け。 */
import type { Mode } from '../../shared/model';
import type { Edit } from '../edits';
import { list, near, oneLine, showInput, text } from './raw';
import { isReadCommand, isReadTool } from './readOnly';

export type Input = Record<string, unknown>;
/** 権限の選び方の、CLIの言い方。 */
export const CLI_MODES: Record<Mode, string> = {
  default: 'default',
  edit: 'acceptEdits',
  // 編集は聞かない。コマンドは、囲いと審査（claudeTrust.ts）で分ける
  trust: 'acceptEdits',
  plan: 'plan',
};
/** editsは、ファイルを変える道具だけにある。 */
export interface Described {
  title: string;
  detail?: string;
  edits?: Edit[];
}

function lines(mark: string, value: unknown): string {
  return text(value)
    .split('\n')
    .map((line) => `${mark} ${line}`)
    .join('\n');
}

const toPart = (input: Input): { from: string; to: string; isAll: boolean } => ({
  from: text(input['old_string']),
  to: text(input['new_string']),
  isAll: input['replace_all'] === true,
});

/** 経過に出す1行と、開いたときに見せる中身。許可を求めるときは、実行する内容を省かずに見せる。 */
export function describeTool(name: string, input: Input, cwd: string): Described {
  const path = text(input['file_path'] ?? input['notebook_path'] ?? input['path']);
  switch (name) {
    case 'Bash':
      return { title: `Bash: ${oneLine(text(input['command']))}`, detail: text(input['command']) };
    case 'Read':
      return { title: `Read: ${near(path, cwd)}` };
    case 'Write':
      return {
        title: `Write: ${near(path, cwd)}`,
        detail: text(input['content']),
        edits: [{ path, change: { kind: 'write', content: text(input['content']) } }],
      };
    case 'Edit':
      return {
        title: `Edit: ${near(path, cwd)}`,
        detail: `${lines('-', input['old_string'])}\n${lines('+', input['new_string'])}`,
        edits: [{ path, change: { kind: 'replace', parts: [toPart(input)] } }],
      };
    case 'MultiEdit': {
      const parts = list(input['edits']).map(toPart);
      return {
        title: `MultiEdit: ${near(path, cwd)}`,
        detail: showInput(input),
        edits: [{ path, change: { kind: 'replace', parts } }],
      };
    }
    case 'NotebookEdit':
      return {
        title: `NotebookEdit: ${near(path, cwd)}`,
        detail: showInput(input),
        edits: [{ path, change: { kind: 'unknown', reason: 'ノートブックのセルの変更' } }],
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
        detail: showInput(input),
      };
    }
  }
}

const WRITERS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
/** 作業場所を変えない道具。下位のエージェントが使う道具は、1つずつここへ届く。 */
const HARMLESS = new Set(
  (
    'Read Grep Glob LS NotebookRead LSP WebFetch WebSearch ToolSearch Skill Agent Task TodoWrite ' +
    'TaskCreate TaskGet TaskList TaskUpdate TaskOutput TaskStop BashOutput KillShell ' +
    'AskUserQuestion EnterPlanMode ExitPlanMode ListMcpResourcesTool ReadMcpResourceTool'
  ).split(' '),
);

export const isWriter = (name: string): boolean => WRITERS.has(name);
export const isHarmless = (name: string): boolean => HARMLESS.has(name);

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
  if (name === 'Bash') return isReadCommand(text(input['command'])) ? undefined : 'ask';
  if (name.startsWith('mcp__')) {
    const [, server = '', ...tool] = name.split('__');
    return isReadTool(server, tool.join('__')) ? undefined : 'ask';
  }
  // 下位のエージェントは、指定によってworktreeとブランチを作る
  if (input['isolation'] !== undefined) return 'ask';
  return HARMLESS.has(name) ? undefined : 'ask';
}
