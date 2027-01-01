/** Antigravityの道具の見せ方。 */
import type { Question } from '../../shared/model';
import type { Edit } from '../edits';
import { list, near, oneLine, record, showInput, text, type Raw } from './raw';

const TITLES: Record<string, string> = {
  read_file: 'Read',
  view_file: 'Read',
  write_file: 'Write',
  edit_file: 'Edit',
};
/** コマンドの本文と、結果を変えない指定。 */
const HARMLESS = new Set(['CommandLine', 'WaitMsBeforeAsync', 'toolSummary']);
/** 経過と許可の見せ方。許可を求めるときは、実行する内容を省かずに見せる。 */
export function describeCall(
  name: string,
  args: Raw,
  cwd: string,
): { title: string; detail?: string; edits?: Edit[] } {
  const command = text(args['CommandLine']);
  if (command !== '') {
    // 場所や環境など、コマンドの外の指定も結果を変える
    const rest = Object.entries(args).filter(([name]) => !HARMLESS.has(name));
    const more = rest.length === 0 ? '' : `\n${showInput(Object.fromEntries(rest))}`;
    return { title: `Bash: ${oneLine(command)}`, detail: `${command}${more}` };
  }
  if (name === 'call_mcp_tool') {
    const title = `${text(args['ServerName'])}: ${text(args['ToolName'])}`;
    return { title, detail: showInput(args) };
  }
  const path = text(args['Path'] ?? args['TargetFile']);
  const title = `${TITLES[name] ?? name}${path === '' ? '' : `: ${near(path, cwd)}`}`;
  if (TITLES[name] === 'Read') return { title };
  if (name === 'write_file') {
    const content = text(args['Content']);
    return { title, detail: content, edits: [{ path, change: { kind: 'write', content } }] };
  }
  if (name === 'edit_file') {
    return { title, detail: showInput(args), edits: [{ path, change: replaced(args) }] };
  }
  return { title, detail: showInput(args) };
}

/** 応答の後に残った道具の、呼び名。コマンドか、予約の中身。 */
export function taskNameOf(name: string, args: Raw): string {
  const [command, prompt] = [text(args['CommandLine']), text(args['Prompt'])];
  return command || (prompt === '' ? name : `${name}: ${prompt}`);
}

/** 置き換えは、`Edits`に並ぶときと、1か所だけを引数に直に書くときがある。読めない形を、変更なしに見せない。 */
function replaced(args: Raw): Edit['change'] {
  const all = [...(typeof args['Target'] === 'string' ? [args] : []), ...list(args['Edits'])];
  const parts = all.map((part) => ({
    from: text(part['Target']),
    to: text(part['Replacement']),
  }));
  const isKnown = all.every((part) =>
    [part['Target'], part['Replacement']].some((side) => typeof side === 'string'),
  );
  if (parts.length === 0 || !isKnown)
    return { kind: 'unknown', reason: '変更の書き方が、知らない形' };
  return { kind: 'replace', parts };
}

/** コマンドの失敗は、道具としては成功で届く。 */
export function hasBadExit(update: Raw): boolean {
  const code = record(update['rawOutput'])['exit_code'];
  return typeof code === 'number' && code !== 0;
}

export function outputOf(update: Raw): string {
  if (typeof update['rawOutput'] === 'string') return update['rawOutput'];
  return list(update['content'])
    .map((part) => text(record(part['content'])['text']))
    .filter((part) => part !== '')
    .join('\n');
}

export function toQuestions(questions: Raw[]): Question[] {
  return questions.map((q, index) => ({
    id: String(index),
    text: text(q['question']),
    multiple: q['is_multi_select'] === true,
    options: (Array.isArray(q['options']) ? q['options'] : []).map((o) => ({ label: String(o) })),
  }));
}
