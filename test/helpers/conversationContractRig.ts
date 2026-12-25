import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { vi } from 'vitest';
import { AntigravityConversation } from '../../src/antigravity/conversation';
import { AppServerConnection } from '../../src/appserver/connection';
import { ClaudeConversationRegistry } from '../../src/claude/conversationRegistry';
import { ClaudeStreamSession, type ClaudeSpawnPort } from '../../src/claude/streamSession';
import { emptyClaudeConfig } from '../../src/claude/types';
import { CodexConversations } from '../../src/codex/conversationAdapter';
import { emptyConfig } from '../../src/codex/types';
import type { Logger } from '../../src/log';
import type { SessionProvider } from '../../src/orchestrator/sessionBridge';
import type {
  ConversationAdapter,
  ConversationEvent,
  ConversationRequest,
  ConversationResult,
} from '../../src/provider/conversation';
import { MissionControlConversations } from '../../src/view/missionControlConversations';
import type { McConversationView } from '../../src/webview/missionControl/protocol';

/**
 * 3つのCLIの接続処理へ、同じ出来事の列を渡すための土台（Issue #2442「接続の契約テスト」）。
 *
 * 偽物はCLIのプロセスだけ。CLIごとの行の形へ直してstdoutへ流し、実物の接続処理から
 * 実物の画面側（`MissionControlConversations`）まで通す。
 */

type Json = Record<string, unknown>;

/** CLIが受け取った、承認か質問への応答。CLIごとの形を共通の呼び名へ直したもの。 */
export interface CliReply {
  key: string;
  answer: 'accept' | 'reject' | 'cancel' | { choice: unknown };
}

/** 偽のCLI。画面の外で起きる出来事を、CLIの種類によらない言葉で起こす。 */
export interface FakeCli {
  /** 届いた指示の本文。 */
  prompts: string[];
  replies: CliReply[];
  interrupts: () => number;
  /** 応答の本文の断片を出す。`session`を渡すと、別の会話の通知として出す。 */
  text(text: string, session?: string): void;
  askApproval(key: string): void;
  askQuestion(key: string): void;
  /** この画面の外（通常タブや別の画面）で、要求が解決した。 */
  resolveElsewhere(key: string): void;
  endTurn(): void;
  /** 中断を受けたCLIが、止めたターンを終える。 */
  endInterruptedTurn(): void;
  exit(): void;
  /** 同じ会話を持つ通常タブからの操作。プロセスを通常タブと共有するClaude Codeだけにある。 */
  otherTab?: { send(text: string): void; interrupt(): void };
}

/** 要求の一部を食い違わせる。 */
export type Change = (request: ConversationRequest) => ConversationRequest;

export interface Rig {
  cli: FakeCli;
  /** 接続処理が出した通知。画面側の取捨の前の、そのままの列。 */
  events: ConversationEvent[];
  /** 送信の応答が返したターンのIDと、そのときの版。 */
  turns: { turnId: string; revision: number }[];
  view(): McConversationView;
  /** 画面から操作する。 */
  act(feature: ConversationRequest['feature'], extra?: Json): Promise<McConversationView>;
  inspect(pendingRequestId: string): Promise<McConversationView>;
  /** 次に届く通知1件を、画面へ渡すところで失敗させる。 */
  failNextEvent(): void;
  /** `failNextEvent`の失敗を記録した警告の数。 */
  reportedFailures(): number;
  /** 画面の照合を通さず、今の対象と版で接続処理へ直接渡す。`change`で食い違いを作る。 */
  direct(
    feature: ConversationRequest['feature'],
    payload: unknown,
    change?: Change,
  ): Promise<ConversationResult>;
}

const CWD = '/w';
const EVENT_FAILURE = '画面へ通知を渡せません';
const QUESTION = { id: 'q1', text: '言語は？', options: ['日本語', '英語'] };

/** 接続処理やセッションが残した警告。`openRig`のたびに空にする。 */
const warnings: string[] = [];
const log = {
  info: () => undefined,
  warn: (message: string) => void warnings.push(message),
  error: () => undefined,
  show: () => undefined,
} as unknown as Logger;

/** ストリームの受け渡しと、その後のPromiseの連なりが落ち着くまで待つ。 */
export async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function rec(value: unknown): Json {
  return typeof value === 'object' && value !== null ? (value as Json) : {};
}

/** 1行1JSONでやり取りする偽のプロセス。 */
function fakeProcess(receive: (line: Json) => void) {
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null,
    killed: false,
    kill: vi.fn(() => true),
  });
  let rest = '';
  proc.stdin.on('data', (data: Buffer) => {
    const lines = (rest + data.toString()).split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) receive(JSON.parse(line) as Json);
  });
  return {
    proc,
    write: (line: Json) => void proc.stdout.write(`${JSON.stringify(line)}\n`),
    exit: () => {
      proc.exitCode = 1;
      proc.emit('exit', 1, null);
      proc.emit('close', 1, null);
    },
  };
}

type Host = Pick<MissionControlConversations, 'register'>;
type Spawn = ReturnType<typeof vi.fn>;

/** Claude Codeの偽のプロセス。届いた指示と応答を控え、制御要求には成功を返す。 */
function claudeProcess(sessionId: string) {
  const prompts: string[] = [];
  const replies: CliReply[] = [];
  /** `responseText`は、今のターンで出した応答の本文。 */
  const state = { interrupts: 0, turn: 0, responseText: '' };
  const child = fakeProcess((line) => {
    if (line['type'] === 'user') {
      const { content } = rec(line['message']);
      const text = Array.isArray(content)
        ? content.map((block) => rec(block)['text'] ?? '').join('')
        : String(content);
      prompts.push(text);
      state.turn += 1;
      state.responseText = '';
      child.write({ type: 'system', subtype: 'init', session_id: sessionId });
    } else if (line['type'] === 'control_request') {
      if (rec(line['request'])['subtype'] === 'interrupt') state.interrupts += 1;
      child.write({
        type: 'control_response',
        response: { subtype: 'success', request_id: line['request_id'], response: {} },
      });
    } else if (line['type'] === 'control_response') {
      const response = rec(line['response']);
      const { behavior } = rec(response['response']);
      replies.push({
        key: String(response['request_id']),
        answer: behavior === 'allow' ? 'accept' : 'reject',
      });
    }
  });
  return { child, prompts, replies, state };
}

/** 偽のClaude Codeを起動し、通常タブと同じセッションを共通画面へ登録する。 */
function connectClaude(host: Host, spawn: Spawn): FakeCli {
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const { child, prompts, replies, state } = claudeProcess(sessionId);
  spawn.mockReturnValueOnce(child.proc);
  let session: ClaudeStreamSession | undefined;
  const registry = new ClaudeConversationRegistry(
    host,
    { windowId: 'win', environmentId: 'env', accountRef: 'claude-default' },
    async () => {
      session = new ClaudeStreamSession(
        () => 'claude',
        log,
        () => undefined,
        () => undefined,
        () => undefined,
        undefined,
        spawn as unknown as ClaudeSpawnPort,
      );
      session.start({ cwd: CWD, target: { kind: 'new' }, sessionId, config: emptyClaudeConfig });
      return session;
    },
  );
  registry.updateRoots([CWD]);
  const ask = (key: string, tool_name: string, input: Json) =>
    child.write({
      type: 'control_request',
      request_id: key,
      request: { subtype: 'can_use_tool', tool_name, input },
    });
  return {
    prompts,
    replies,
    interrupts: () => state.interrupts,
    text(text) {
      state.responseText += text;
      child.write({
        type: 'stream_event',
        session_id: sessionId,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text },
        },
      });
    },
    askApproval: (key) => ask(key, 'Bash', { command: 'ls' }),
    askQuestion: (key) =>
      ask(key, 'AskUserQuestion', {
        questions: [
          {
            question: QUESTION.text,
            header: '言語',
            multiSelect: false,
            options: QUESTION.options.map((label) => ({ label, description: label })),
          },
        ],
      }),
    // Claude Codeの許可と回答は通常タブで行う。通常タブも同じセッションの次の2つを呼ぶ
    resolveElsewhere(key) {
      const asked = session?.getState().approvals.find(({ requestId }) => requestId === key);
      if (asked?.kind === 'askUserQuestion')
        session?.answerAskUserQuestion(key, { [QUESTION.text]: ['英語'] });
      else session?.decide(key, 'accept');
    },
    endTurn() {
      child.write({
        type: 'assistant',
        uuid: `a${state.turn}`,
        session_id: sessionId,
        message: {
          id: `m${state.turn}`,
          model: 'claude',
          content: [{ type: 'text', text: state.responseText }],
        },
      });
      child.write({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: state.responseText,
        uuid: `r${state.turn}`,
        session_id: sessionId,
      });
    },
    endInterruptedTurn: () =>
      child.write({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        uuid: `r${state.turn}`,
        session_id: sessionId,
      }),
    exit: child.exit,
    otherTab: {
      send: (text) => session?.send(text),
      interrupt: () => session?.interrupt(),
    },
  };
}

/** Codexのapp-serverの偽のプロセス。届いた指示と応答を控え、要求には成功を返す。 */
function codexProcess(threadId: string) {
  const prompts: string[] = [];
  const replies: CliReply[] = [];
  /** 承認と質問の呼び名。添字を、JSON-RPCの要求IDに使う。 */
  const keys: string[] = [];
  const state = { interrupts: 0, turn: 0 };
  const notify = (method: string, params: Json) => child.write({ method, params });
  const child = fakeProcess(({ id, method, params, result }) => {
    if (typeof method !== 'string') {
      const { decision, answers } = rec(result);
      const [choice] = Object.values(rec(answers)).map((given) => rec(given)['answers']);
      replies.push({
        key: keys[Number(id)] ?? '',
        answer: answers
          ? { choice: Array.isArray(choice) ? (choice[0] as unknown) : undefined }
          : decision === 'accept'
            ? 'accept'
            : decision === 'decline'
              ? 'reject'
              : 'cancel',
      });
      return;
    }
    if (id === undefined) return;
    const reply = (value: Json) => child.write({ id, result: value });
    switch (method) {
      case 'thread/start':
        return reply({ thread: { id: threadId } });
      case 'thread/resume':
        return reply({ thread: { id: threadId, turns: [] } });
      case 'turn/start': {
        const input = rec(params)['input'] as Json[];
        prompts.push(String(input[0]?.['text']));
        state.turn += 1;
        reply({ turn: { id: `turn-${state.turn}` } });
        return notify('turn/started', { threadId, turn: { id: `turn-${state.turn}` } });
      }
      case 'turn/interrupt':
        state.interrupts += 1;
        return reply({});
      default:
        return reply({});
    }
  });
  return { child, prompts, replies, keys, state, notify };
}

/** 偽のCodexを起動し、作業場所の新規会話を共通画面へ登録する。 */
async function connectCodex(host: Host, spawn: Spawn): Promise<FakeCli> {
  const threadId = 'th-1';
  const { child, prompts, replies, keys, state, notify } = codexProcess(threadId);
  spawn.mockReturnValueOnce(child.proc);
  // `ChatViewManager`と同じ振り分け。会話の持ち主を引き、その接続処理へ渡す
  const connection: AppServerConnection = new AppServerConnection(
    () => 'codex',
    log,
    (method, params) => conversations.owner(params['threadId'])?.notify(method, params),
    async (request) => conversations.owner(request.params['threadId'])?.requestApproval(request),
    () => conversations.disconnect(),
  );
  const conversations = new CodexConversations(
    connection,
    log,
    () => emptyConfig,
    () => false,
  );
  await conversations.registerRoots(host, () => [CWD], 'win', 'env');
  const ask = (key: string, method: string, params: Json) => {
    let id = keys.indexOf(key);
    if (id < 0) id = keys.push(key) - 1;
    child.write({
      id,
      method,
      params: { threadId, turnId: `turn-${state.turn}`, itemId: `item-${key}`, ...params },
    });
  };
  const complete = (status: string) =>
    notify('turn/completed', { threadId, turn: { id: `turn-${state.turn}`, status } });
  return {
    prompts,
    replies,
    interrupts: () => state.interrupts,
    text: (delta, session = threadId) =>
      notify('item/agentMessage/delta', {
        threadId: session,
        turnId: `turn-${state.turn}`,
        itemId: `message-${state.turn}`,
        delta,
      }),
    askApproval: (key) =>
      ask(key, 'item/commandExecution/requestApproval', { command: 'ls', cwd: CWD }),
    askQuestion: (key) =>
      ask(key, 'item/tool/requestUserInput', {
        questions: [
          {
            id: QUESTION.id,
            header: '言語',
            question: QUESTION.text,
            options: QUESTION.options.map((label) => ({ label, description: label })),
          },
        ],
      }),
    resolveElsewhere: (key) =>
      notify('serverRequest/resolved', { threadId, requestId: keys.indexOf(key) }),
    endTurn: () => complete('completed'),
    endInterruptedTurn: () => complete('interrupted'),
    exit: child.exit,
  };
}

/** agyの偽のプロセス。ACPの初期化と会話の作成に答え、届いた指示と応答を控える。 */
function antigravityProcess(sessionId: string) {
  const prompts: string[] = [];
  const replies: CliReply[] = [];
  /** `promptId`は、応答を待たせている`session/prompt`の要求ID。 */
  const state: { interrupts: number; promptId: unknown } = { interrupts: 0, promptId: undefined };
  const write = (fields: Json) => child.write({ jsonrpc: '2.0', ...fields });
  const child = fakeProcess(({ id, method, params, result }) => {
    if (typeof method !== 'string') {
      const { outcome, action, content } = rec(result);
      const selected = rec(outcome)['optionId'];
      replies.push({
        key: String(id),
        answer:
          action === 'accept'
            ? { choice: rec(content)[QUESTION.id] }
            : selected === 'yes'
              ? 'accept'
              : selected === 'no'
                ? 'reject'
                : 'cancel',
      });
      return;
    }
    switch (method) {
      case 'initialize':
        return write({
          id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
        });
      case 'session/new':
        return write({ id, result: { sessionId } });
      case 'session/prompt':
        prompts.push(String((rec(params)['prompt'] as Json[])[0]?.['text']));
        state.promptId = id;
        return;
      case 'session/cancel':
        state.interrupts += 1;
        return;
      default:
        if (id !== undefined) write({ id, result: {} });
    }
  });
  return { child, prompts, replies, state, write };
}

/** 偽のagyを起動し、新規会話を共通画面へ登録する。 */
async function connectAntigravity(host: Host, spawn: Spawn): Promise<FakeCli> {
  const sessionId = 'agy-1';
  const { child, prompts, replies, state, write } = antigravityProcess(sessionId);
  spawn.mockReturnValueOnce(child.proc);
  const initial = {
    target: {
      provider: 'antigravity',
      environmentId: 'env',
      accountRef: 'antigravity-default',
      sessionId: 'new-1',
      windowId: 'win',
      rootId: CWD,
      generation: 1,
    },
    revision: 0,
  } as const;
  const conversation = new AntigravityConversation(
    initial,
    CWD,
    () => true,
    (failure) => registration.dispose(failure),
  );
  const registration = host.register(initial, conversation, () => conversation.state.revision);
  await conversation.ready;
  const update = (fields: Json, session = sessionId) =>
    write({ method: 'session/update', params: { sessionId: session, update: fields } });
  const finish = (stopReason: string) => write({ id: state.promptId, result: { stopReason } });
  return {
    prompts,
    replies,
    interrupts: () => state.interrupts,
    text: (text, session) =>
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }, session),
    askApproval: (key) =>
      write({
        id: key,
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: `tool-${key}`, title: 'ls', status: 'pending' },
          options: [
            { kind: 'allow_once', optionId: 'yes', name: '許可' },
            { kind: 'reject_once', optionId: 'no', name: '拒否' },
          ],
        },
      }),
    askQuestion: (key) =>
      write({
        id: key,
        method: 'elicitation/create',
        params: {
          sessionId,
          toolCallId: `tool-${key}`,
          mode: 'form',
          message: QUESTION.text,
          requestedSchema: {
            type: 'object',
            properties: {
              [QUESTION.id]: { type: 'string', title: '言語', enum: QUESTION.options },
            },
            required: [QUESTION.id],
          },
        },
      }),
    resolveElsewhere: (key) =>
      update({ sessionUpdate: 'tool_call_update', toolCallId: `tool-${key}`, status: 'completed' }),
    endTurn: () => finish('end_turn'),
    endInterruptedTurn: () => finish('cancelled'),
    exit: child.exit,
  };
}

/** CLIを1つ起動し、画面で会話を選ぶところまで進める。開始はまだ押さない。 */
export async function openRig(provider: SessionProvider, spawn: Spawn): Promise<Rig> {
  warnings.length = 0;
  let latest: McConversationView | undefined;
  const events: ConversationEvent[] = [];
  const turns: Rig['turns'] = [];
  let adapter: ConversationAdapter | undefined;
  let failNext = false;
  const screen = new MissionControlConversations(
    (view) => (latest = view),
    () => undefined,
  );
  // 接続処理が出した通知を控えてから、そのまま画面側へ渡す
  const host: Host = {
    register(state, source, reload) {
      adapter ??= source;
      return screen.register(
        state,
        {
          provider: source.provider,
          get capabilities() {
            return source.capabilities;
          },
          async execute(request, emit) {
            const result = await source.execute(request, (event) => {
              events.push(event);
              if (failNext) {
                failNext = false;
                throw new Error(EVENT_FAILURE);
              }
              emit(event);
            });
            if (result.ok && result.feature === 'send')
              turns.push({ turnId: result.data.turnId, revision: result.revision });
            return result;
          },
        },
        reload,
      );
    },
  };
  const open = { claude: connectClaude, codex: connectCodex, antigravity: connectAntigravity }[
    provider
  ];
  const cli = await open(host, spawn);
  await settle();

  const view = (): McConversationView => {
    if (!latest) throw new Error('画面へ何も届いていません');
    return latest;
  };
  let seq = 0;
  const receive = async (message: Json): Promise<McConversationView> => {
    screen.receive({ ...message, seq: ++seq });
    await settle();
    return view();
  };
  const key = view().entries[0]?.key;
  await receive({ action: 'select', key });
  const current = () => {
    const entry = view().entries.find((candidate) => candidate.key === key);
    if (!entry) throw new Error('会話の登録がありません');
    return entry;
  };
  let lastEntry = current();
  return {
    cli,
    events,
    turns,
    view,
    act: (feature, extra = {}) =>
      receive({
        action: 'execute',
        key,
        expectedRevision: current().revision,
        feature,
        ...extra,
      }),
    inspect: (pendingRequestId) => receive({ action: 'inspect', key, pendingRequestId }),
    failNextEvent: () => void (failNext = true),
    reportedFailures: () => warnings.filter((text) => text.includes(EVENT_FAILURE)).length,
    async direct(feature, payload, change = (request) => request) {
      if (!adapter) throw new Error('接続処理が登録されていません');
      // 登録が消えた後は、最後に見えていた対象と版で渡す
      lastEntry = view().entries.find((candidate) => candidate.key === key) ?? lastEntry;
      const request = {
        feature,
        requestId: `direct-${++seq}`,
        target: lastEntry.target,
        expectedRevision: lastEntry.revision,
        payload,
      } as ConversationRequest;
      const result = await adapter.execute(change(request), (event) => events.push(event));
      await settle();
      return result;
    },
  };
}
