/**
 * CLIが出した計画の文が、計画のHTMLに全部あるかを比べる。
 * 製品の見出し分けや描画は使わず、CLIの出力とHTMLを、それぞれ1行ずつの文にして突き合わせる。
 */
import { readFileSync } from 'node:fs';
import type { CliId } from '../../../src/shared/model';

type Raw = Record<string, unknown>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null;
const child = (value: unknown, key: string): unknown => (isRaw(value) ? value[key] : undefined);
const string = (value: unknown): string => (typeof value === 'string' ? value : '');
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** CLIの標準出力の控えを、1行ずつ読む。 */
export function readLog(path: string): Raw[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .flatMap((line) => {
      try {
        const value: unknown = JSON.parse(line);
        return isRaw(value) ? [value] : [];
      } catch {
        return []; // 書きかけの行
      }
    });
}

const APPROVAL = /request_plan_approval$/;

function plansOfClaude(lines: Raw[]): string[] {
  return lines.flatMap((line) => {
    const request = child(line, 'request');
    const asked =
      child(request, 'tool_name') === 'ExitPlanMode'
        ? [string(child(child(request, 'input'), 'plan'))]
        : [];
    const used = list(child(child(line, 'message'), 'content')).flatMap((block) =>
      child(block, 'type') === 'tool_use' && APPROVAL.test(string(child(block, 'name')))
        ? [string(child(child(block, 'input'), 'plan'))]
        : [],
    );
    return [...asked, ...used];
  });
}

function plansOfCodex(lines: Raw[]): string[] {
  return lines.flatMap((line) => {
    if (line['method'] !== 'item/completed' && line['method'] !== 'item/started') return [];
    const item = child(line['params'], 'item');
    if (line['method'] === 'item/completed' && child(item, 'type') === 'plan') {
      return [string(child(item, 'text'))];
    }
    const isAsking =
      line['method'] === 'item/started' && APPROVAL.test(string(child(item, 'tool')));
    return isAsking ? [string(child(child(item, 'arguments'), 'plan'))] : [];
  });
}

/** 計画モードの計画は、CLIが自分のフォルダーに書いたファイル。場所だけを控えから拾う。 */
function plansOfAntigravity(lines: Raw[]): string[] {
  let latest: string | undefined;
  const asked: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!isRaw(value)) return;
    const path = string(value['Path']);
    if (/[\\/]implementation_plan\.md$/.test(path)) latest = path;
    if (APPROVAL.test(string(value['ToolName']))) {
      const plan = string(child(value['Arguments'], 'plan'));
      if (plan !== '' && asked.at(-1) !== plan) asked.push(plan);
    }
    Object.values(value).forEach(visit);
  };
  lines.forEach(visit);
  if (latest === undefined) return asked;
  return [...asked, readFileSync(latest, 'utf8')];
}

const READERS: Record<CliId, (lines: Raw[]) => string[]> = {
  claude: plansOfClaude,
  codex: plansOfCodex,
  antigravity: plansOfAntigravity,
};
/** CLIがいちばん後に出した計画。pathsは、起動した順の控え。 */
export const lastPlan = (cli: CliId, paths: string[]): string | undefined =>
  READERS[cli](paths.flatMap(readLog)).findLast((plan) => plan !== '');

/** この会話（ref）で、CLIがいちばん後に書いた本文。Codexは、題を付ける裏の会話も同じ線で届く。Antigravityは少しずつ届くので、道具を挟まない分をつなぐ。 */
export function lastMessage(cli: CliId, paths: string[], ref?: string): string | undefined {
  const messages: string[] = [];
  let isOpen = false;
  for (const line of paths.flatMap(readLog)) {
    if (cli === 'claude' && line['type'] === 'assistant') {
      for (const block of list(child(line['message'], 'content'))) {
        if (child(block, 'type') === 'text') messages.push(string(child(block, 'text')));
      }
    }
    const item = child(line['params'], 'item');
    const isMessage =
      child(item, 'type') === 'agentMessage' && child(line['params'], 'threadId') === ref;
    if (cli === 'codex' && line['method'] === 'item/completed' && isMessage) {
      messages.push(string(child(item, 'text')));
    }
    const update = child(line['params'], 'update');
    if (cli !== 'antigravity' || update === undefined) continue;
    const kind = child(update, 'sessionUpdate');
    if (kind === 'agent_message_chunk') {
      const said = string(child(child(update, 'content'), 'text'));
      if (isOpen) messages.push((messages.pop() ?? '') + said);
      else messages.push(said);
      isOpen = true;
    } else if (kind === 'tool_call' || kind === 'user_message_chunk') isOpen = false;
  }
  return messages.findLast((message) => message.trim() !== '');
}

/** 飾りの記号と空白を落とす。両方に同じに掛ける。 */
const bare = (text: string): string => text.normalize('NFC').replace(/[\s*_`#>|[\]()!\\~<-]/g, '');

/** Markdownの1行ずつの文。表は1マスずつ。コードの囲いと、表の区切りの行は文ではない。 */
export function unitsOfPlan(markdown: string): string[] {
  let isCode = false;
  return markdown.split(/\r?\n/).flatMap((line) => {
    if (/^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)?(?:```|~~~)/.test(line)) {
      isCode = !isCode;
      return [];
    }
    if (isCode) return [bare(line)];
    if (/^[\s|:-]+$/.test(line)) return [];
    if (/^\s*#{1,6}\s/.test(line)) return [bare(line)];
    if (/^\s*\|/.test(line)) return line.split(/(?<!\\)\|/).map(bare);
    const said = line
      .replace(/^(?:\s*(?:>|[-*+]\s|\d+[.)]\s))+/, '')
      .replace(/\[([^\]]+)\]\(\1\)/g, '$1');
    return [bare(said)];
  });
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
};

/** HTMLに見えている文。版の番号や日時の欄と、前の版から消えた文の欄は除く。 */
export function unitsOfHtml(html: string): string[] {
  return html
    .replace(/^[\s\S]*<body>/, '')
    .replace(/<details class="removed">[\s\S]*?<\/details>/g, '')
    .replace(/<p class="(?:eyebrow|meta|legend)">[\s\S]*?<\/p>/g, '')
    .replace(/<\/?(?:strong|em|code|span|s|del|a)(?:\s[^>]*)?>/g, '')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&(amp|lt|gt|quot|#39);/g, (_, name: string) => ENTITIES[name] ?? '')
    .split('\n')
    .map(bare);
}

/** HTMLに無い文。同じ文が2回あれば、2回とも要る。 */
export function missingUnits(markdown: string, html: string): string[] {
  const shown = unitsOfHtml(html).filter((unit) => unit !== '');
  const whole = shown.join('\n');
  const rest = new Map<string, number>();
  for (const unit of shown) rest.set(unit, (rest.get(unit) ?? 0) + 1);
  return unitsOfPlan(markdown).filter((unit) => {
    if (unit === '') return false;
    const count = rest.get(unit) ?? 0;
    rest.set(unit, count - 1);
    // 折り返した行は、HTMLでは1つの文の中にある
    return count <= 0 && !(unit.length >= 8 && whole.includes(unit));
  });
}
