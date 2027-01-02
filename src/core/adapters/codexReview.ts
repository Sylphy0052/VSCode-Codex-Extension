/**
 * Codexの「確認を省く」権限の審査。2か所で見る。
 *
 * - 道具を使う前のフック: 全部の道具が届く。囲いの外を求めたかは分からない
 * - 許可の要求: 囲いの外へ出る物だけが、フックの後に同じ番号で届く。利用者の許可ルールで許した物は届かない
 */
import type { AgentStart } from '../agent';
import type { Pass, Verdict } from '../review/review';
import { toActions, toAsked, toItem, type HookCall, type OutsideAsked } from './codexActions';
import { describeItem } from './codexItems';
import { record, text, type Raw } from './raw';
import { noteWaived, reviewAll, type Asked, type Shown } from './trust';

/** 必ずフックに届く物。届かないまま動いていれば、見張りが効いていない。 */
const GUARDED = new Set(['commandExecution', 'fileChange', 'mcpToolCall']);

/** フックに届く名前は、記号が置き換わることがある。 */
const plainName = (server: string, tool: string): string =>
  `mcp__${server}__${tool}`.replace(/\W/g, '_');
const mcpKey = (name: string, input: Raw): string =>
  `${name.replace(/\W/g, '_')}\n${JSON.stringify(input)}`;

export class CodexReview {
  /** 通した呼び出しと、そのときに挙がった理由。無ければ空。 */
  private readonly passed = new Map<string, string>();
  /** フックに届いた、コマンドの元の文。要求には、シェルに包んだ文が届く。 */
  private readonly commands = new Map<string, string>();
  /** 通したMCPの呼び出し。要求には番号が無いので、中身で見分ける。 */
  private tools: string[] = [];
  /** 囲いの範囲か、届く相手を広げたか。広げた分は、後のコマンドが聞かれずに使う。 */
  private isWidened = false;

  /** mayLeave: 利用者の許可ルールがあり、聞かれずに囲いを抜けるコマンドがあるか。 */
  constructor(
    private readonly start: AgentStart,
    private readonly mayLeave: () => boolean,
  ) {}

  reset(): void {
    this.passed.clear();
    this.commands.clear();
    this.tools = [];
    this.isWidened = false;
  }

  /** 利用者か、Autoモードが許した要求。囲いを広げる物なら覚える。 */
  onAllowed(method: string, params: Raw): void {
    const isWider =
      method === 'item/permissions/requestApproval' ||
      Object.keys(record(params['networkApprovalContext'])).length > 0;
    if (isWider) this.isWidened = true;
  }

  /** 会話間のツールか。本物かは、許可の要求が届いてから確かめる。 */
  isPeer(name: string): boolean {
    const { tools } = this.start;
    return tools !== undefined && name.replace(/\W/g, '_').startsWith(plainName(tools.name, ''));
  }

  shown(call: HookCall): Shown & Pick<NonNullable<ReturnType<typeof describeItem>>, 'edits'> {
    const item = toItem(call);
    return (
      (item === undefined ? undefined : describeItem(item, this.start.cwd)) ?? { title: call.name }
    );
  }

  /** フックに届いた呼び出しを審査する。 */
  judge(id: string, call: HookCall, agent?: string): Verdict {
    const verdict = reviewAll(this.start, {
      actions: toActions(call, this.isWidened || this.mayLeave()),
    });
    if (verdict.how === 'allow') this.accept(id, call, verdict, agent);
    return verdict;
  }

  /** 聞かずに通す。続けて届く、同じ呼び出しの要求も通す。 */
  accept(id: string, call: HookCall, verdict: Pass, agent?: string): void {
    this.pass(id, call, verdict.waived);
    noteWaived(this.start, this.shown(call), call.input, verdict, agent);
  }

  pass(id: string, { name, input }: HookCall, reason = ''): void {
    this.passed.set(id, reason);
    if (name === 'Bash') this.commands.set(id, text(input['command']));
    if (name.startsWith('mcp__')) this.tools.push(mcpKey(name, input));
  }

  /** 囲いの外へ出る要求を審査する。審査に掛けない要求ならundefined。 */
  request(
    method: string,
    params: Raw,
    {
      change,
      shown,
      agent,
    }: { change?: Raw | undefined; shown: Shown; agent?: string | undefined },
  ): Verdict | undefined {
    const id = text(params['itemId']);
    const command = this.commands.get(id);
    const asked: OutsideAsked | undefined =
      method === 'mcpServer/elicitation/request'
        ? this.takeTool(params)
        : toAsked(method, params, { change, command, cwd: this.start.cwd });
    if (asked === undefined) return undefined;
    const verdict = reviewAll(this.start, asked);
    const reason = verdict.how === 'allow' ? verdict.waived : verdict.reason;
    // 同じ理由で1度通した物は、もう聞かず、記録も重ねない
    const isSame = asked.isOther !== true && reason !== undefined && reason === this.passed.get(id);
    if (verdict.how !== 'deny' && isSame) return { how: 'allow' };
    if (verdict.how === 'allow') noteWaived(this.start, shown, params, verdict, agent);
    return verdict;
  }

  /** フックで通したMCPの呼び出しなら、1回分だけ使う。 */
  private takeTool(params: Raw): Asked {
    const meta = record(params['_meta']);
    const name = plainName(text(params['serverName']), text(meta['tool_name']));
    const input = record(meta['tool_params']);
    const at = this.tools.indexOf(mcpKey(name, input));
    if (at < 0) return { actions: [], doubt: '審査を通っていない道具' };
    this.tools.splice(at, 1);
    return { actions: [{ kind: 'tool', name, isReading: true }] };
  }

  /** 審査を通らずに動いたか。 */
  isMissed(item: Raw): boolean {
    return GUARDED.has(text(item['type'])) && !this.passed.has(text(item['id']));
  }
}
