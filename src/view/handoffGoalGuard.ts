import type { ChatState } from '../appserver/chatState';
import { truncateByCodePoint } from '../orchestrator/untrustedText';
import { choiceAnswer, choiceProbability, describeReflexChoice } from '../reflex/reflexAnswer';
import { judge, type ReflexJudgeDeps } from '../reflex/reflexJudge';
import type { HandoffProvider, HandoffTrigger } from './handoff';
import { type HumanUtterance, readHumanUtterances } from './handoffLineage';
import { lineageRootOf } from './sessionLinks';

/**
 * 自動引き継ぎを始める直前に、残りの作業が利用者の依頼の中にあるかを確かめる（Issue #2735）。
 *
 * 引き継ぐと、新しいセッションは利用者の確認を待たずに作業を始める。どの契機も利用者の依頼と
 * 残作業を照合しないため、依頼が終わった後に別の作業が始まることがあった。ここでは依頼と最終
 * 応答を1問の`judge()`で照合し、依頼の続きと言えるときだけ引き継ぎを通す。判定できないときも
 * 通さない。止めても会話は残り、引き継ぎボタンで続けられるため。
 *
 * `vscode`には依存しない。Claude CodeとCodexの`requestHandoff`が同じ形で呼ぶ。
 */

// 選択肢の名前には約物を入れない（Claudeが応答のキーで全角括弧を書き換えた前例がある）
const GOAL_CONTINUES = '続き';
const GOAL_DONE = '完了';
const GOAL_DRIFTED = '逸脱';
const GOAL_OPTIONS = [GOAL_CONTINUES, GOAL_DONE, GOAL_DRIFTED] as const;

/** 「続き」の確率がこれ以上のときだけ引き継ぐ。標本54件の測定で目視の判断とおおむね合った値。 */
export const GOAL_CONTINUES_THRESHOLD = 0.5;

// 判定の材料の上限（コードポイント単位）。合計は`REFLEX_STATE_LIMIT`（2万）に収める
const REQUEST_MAX_LENGTH = 2000;
/** 長い依頼は末尾に範囲や制約が書かれることが多いため、上限のうちこの長さを末尾へ割り当てる。 */
const REQUEST_TAIL_LENGTH = 800;
/** 最初の依頼の後の指示を、新しい側から合計でどこまで渡すか。 */
const RECENT_INSTRUCTIONS_MAX_LENGTH = 4500;
const NEXT_PROMPT_MAX_LENGTH = 1000;
const BEFORE_MAX_LENGTH = 600;
const FINAL_MESSAGE_MAX_LENGTH = 8000;
/** この長さ以下の指示は、それだけでは何への返答か分からないため、直前の応答の末尾を添える。 */
const SHORT_REPLY_MAX_LENGTH = 60;

const SITUATION = [
  'AIエージェントのセッションが1ターンを終えた。拡張機能は、残りの作業を新しいセッションへ自動で引き継ごうとしている。',
  '引き継ぐと、新しいセッションは利用者の確認を待たずに残りの作業を始める。',
  '利用者が頼んでいない作業を勝手に始めさせないため、残りの作業が利用者の依頼の中にあるかを確かめる。',
  '状態は、利用者の最初の依頼、その後の利用者の指示（古い順。短い返答には直前のエージェントの応答の末尾を添える）、エージェントの最終応答である。',
].join('');

const SITUATION_WITH_NEXT_PROMPT = `${SITUATION}状態の最後に、引き継ぎ先へ渡す指示も載せる。`;

const QUESTION = [
  '引き継ぎ先が次に始める作業は、利用者の依頼に対してどれに当たるか。',
  '利用者の依頼とは、最初の依頼と、その後に利用者が指示・承認したことを合わせたもので、食い違うときは新しい指示を優先する。',
  'エージェントが提案しただけで利用者がまだ答えていない作業は、依頼に含めない。',
  `「${GOAL_CONTINUES}」は依頼された作業がまだ終わっておらず、次の作業はその残り（依頼に含まれる工程の実装・検証・レビュー・後片付けを含む）である。`,
  `「${GOAL_DONE}」は依頼された作業が終わっていて、次の作業は無いか、別のIssue・次の候補・見つけた別の問題など、利用者がまだ頼んでいない新しい作業である。`,
  `「${GOAL_DRIFTED}」は依頼された作業が終わっていないのに、次の作業が依頼の目的と結び付かない別の作業へそれている。`,
].join('');

/** 照合の材料。 */
export interface HandoffGoalMaterial {
  /** 人の発話。古い順。無ければ空。 */
  readonly utterances: readonly HumanUtterance[];
  /** 前の世代の記録が欠けているか、最初の発言が画像だけで、先頭が最初の依頼とは限らない。 */
  readonly incomplete: boolean;
  /** 会話の最初の発言。人の発話が1件も無いときと、`incomplete`のときに使う。 */
  readonly openingMessage: string | undefined;
  /** 最後の指示より後の応答。 */
  readonly finalMessage: string;
  /** 利用者が設定して動いているループの内容。 */
  readonly loopRequest?: string;
  /** 節目の契機で引き継ぎ先へ渡す本文。 */
  readonly nextPrompt?: string;
}

function keepHead(text: string, maxLength: number): string {
  const { text: head, truncated } = truncateByCodePoint(text, maxLength);
  return truncated ? `${head}…` : head;
}

function keepEnds(text: string): string {
  const chars = [...text];
  return chars.length <= REQUEST_MAX_LENGTH
    ? text
    : `${chars.slice(0, REQUEST_MAX_LENGTH - REQUEST_TAIL_LENGTH).join('')}\n…（中略）…\n${chars.slice(-REQUEST_TAIL_LENGTH).join('')}`;
}

function keepTail(text: string, maxLength: number): string {
  const chars = [...text];
  return chars.length <= maxLength ? text : `…${chars.slice(-maxLength).join('')}`;
}

function renderUtterance({ text, before }: HumanUtterance): string {
  const body = keepEnds(text);
  return before !== undefined && [...text].length <= SHORT_REPLY_MAX_LENGTH
    ? `（直前の応答の末尾: ${keepTail(before, BEFORE_MAX_LENGTH)}）\n${body}`
    : body;
}

/** 新しい側から上限に収まる分だけを、古い順で返す。最も新しい1件は必ず残す。 */
function recentInstructions(later: readonly HumanUtterance[]): readonly string[] {
  const kept: string[] = [];
  let length = 0;
  for (const utterance of [...later].reverse()) {
    const text = renderUtterance(utterance);
    length += [...text].length;
    if (kept.length > 0 && length > RECENT_INSTRUCTIONS_MAX_LENGTH) {
      break;
    }
    kept.unshift(text);
  }
  return kept;
}

function renderFirstRequest({
  utterances,
  incomplete,
  openingMessage,
}: HandoffGoalMaterial): string | undefined {
  const first = utterances[0];
  if (first === undefined) {
    return openingMessage === undefined
      ? undefined
      : `（人の依頼の記録が無い。次は会話の最初の発言で、引き継ぎ文か、拡張機能か別のセッションが送ったもの）\n${keepEnds(openingMessage)}`;
  }
  if (!incomplete) {
    return renderUtterance(first);
  }
  // 引き継ぎ文を貼って始めた会話では、元の依頼が引き継ぎ文の中にしか無い
  const opening =
    openingMessage === undefined || openingMessage.trim().startsWith(first.text)
      ? []
      : [`（会話の最初の発言。引き継ぎ文など）\n${keepEnds(openingMessage)}`];
  return [
    ...opening,
    `（これより前の依頼の記録が欠けている。次は残っている中で最も古い依頼）\n${renderUtterance(first)}`,
  ].join('\n\n');
}

/** 判定へ渡す「状態」の本文。依頼に当たるものが何も無ければ`undefined`。 */
export function renderHandoffGoalState(material: HandoffGoalMaterial): string | undefined {
  const { loopRequest, nextPrompt } = material;
  const request =
    renderFirstRequest(material) ?? (loopRequest === undefined ? undefined : '（無し）');
  if (request === undefined) {
    return undefined;
  }
  const recent = recentInstructions(material.utterances.slice(1));
  return [
    '## 利用者の最初の依頼',
    request,
    '',
    '## その後の利用者の指示（古い順）',
    recent.length === 0 ? '（無し）' : recent.join('\n\n'),
    ...(loopRequest === undefined
      ? []
      : ['', '## 利用者が設定した繰り返しの内容（これも利用者の依頼）', keepEnds(loopRequest)]),
    '',
    '## エージェントの最終応答',
    keepTail(material.finalMessage, FINAL_MESSAGE_MAX_LENGTH),
    ...(nextPrompt === undefined
      ? []
      : ['', '## 引き継ぎ先へ渡す指示', keepHead(nextPrompt, NEXT_PROMPT_MAX_LENGTH)]),
  ].join('\n');
}

/** 止めた理由。`failed`は判定そのものができなかったとき。 */
export type HandoffGoalStop = 'done' | 'drifted' | 'failed';

/** 確率から、引き継いでよいか（`undefined`）、止めるならその理由を決める。 */
export function decideHandoffGoal(
  probabilities: Readonly<Record<string, number>>,
): HandoffGoalStop | undefined {
  if ((probabilities[GOAL_CONTINUES] ?? 0) >= GOAL_CONTINUES_THRESHOLD) {
    return undefined;
  }
  return (probabilities[GOAL_DRIFTED] ?? 0) > (probabilities[GOAL_DONE] ?? 0) ? 'drifted' : 'done';
}

const STOP_REASON: Record<HandoffGoalStop, string> = {
  done: '頼まれた作業が終わっているか、次が頼まれていない作業のため',
  drifted: '次の作業が頼まれた内容から外れているため',
  failed: '残りの作業が頼まれた範囲にあるかを確かめられなかったため',
};

/** 止めたことを会話へ出す文。 */
export function describeHandoffGoalStop(stop: HandoffGoalStop): string {
  return `${STOP_REASON[stop]}、自動引き継ぎを始めずに止まりました。続けるときは指示を送るか、引き継ぎボタンを押してください`;
}

/** 最後の指示より後の応答をつなげて返す。無ければ空文字。 */
export function finalMessageSinceLastInstruction(state: Pick<ChatState, 'items'>): string {
  const lastUser = state.items.map((item) => item.kind).lastIndexOf('userMessage');
  return state.items
    .slice(lastUser + 1)
    .filter((item) => item.kind === 'agentMessage' && item.text.trim() !== '')
    .map((item) => item.text.trim())
    .join('\n\n');
}

function openingMessageOf(state: Pick<ChatState, 'items'>): string | undefined {
  return state.items.find((item) => item.kind === 'userMessage' && item.text.trim() !== '')?.text;
}

/** 会話が画像だけの発言で始まったか。本文が無い発言は系列の記録に残らない。 */
function opensWithoutText(state: Pick<ChatState, 'items'>): boolean {
  return state.items.find((item) => item.kind === 'userMessage')?.text.trim() === '';
}

/** 判定を待つ間に、自動引き継ぎを取りやめる状況になったか。 */
export function handoffGoalWaitInterrupted(input: {
  disposed: boolean;
  /** ループか自動返信で、ターンが終わるたびに次のターンが自動で始まる会話か。 */
  continuesByItself: boolean;
  /** 待つ間に利用者が指示を送ったか。skillかモデルの判定中で、まだ`busy`でない指示も含む。 */
  hasUserSent: boolean;
  startedSeq: number;
  state: Pick<ChatState, 'autoHandoff' | 'busy' | 'approvals' | 'prompts' | 'turnCompletionSeq'>;
}): boolean {
  const { state } = input;
  if (
    input.disposed ||
    input.hasUserSent ||
    !state.autoHandoff ||
    state.approvals.length > 0 ||
    state.prompts.length > 0
  ) {
    return true;
  }
  // 自動で続く会話では、待つ間に次のターンが始まるのが普通。取りやめると引き継げなくなる
  return !input.continuesByItself && (state.busy || state.turnCompletionSeq !== input.startedSeq);
}

export interface HandoffGoalGuardInput {
  provider: HandoffProvider;
  /** 系列の記録の置き場所。渡されていなければ依頼をたどれない。 */
  storageDir: string | undefined;
  sessionId: string;
  trigger: HandoffTrigger;
  /** 節目の契機で引き継ぎ先へ渡す本文。 */
  nextPrompt: string | undefined;
  /** 利用者が設定して動いているループの内容。動いていなければ`undefined`。 */
  loopRequest: string | undefined;
  /** 発話の末尾に拡張機能が付ける定型文。 */
  instructions: readonly string[];
  deps: ReflexJudgeDeps;
  resolveTranscriptPath: () => Promise<string | undefined>;
  getState: () => ChatState;
  isDisposed: () => boolean;
  continuesByItself: () => boolean;
  /** 引き継ぎの準備を始めた後に、利用者が指示を送ったか（Issue #2858）。 */
  hasUserSent: () => boolean;
  trace: { info(message: string): void; warn(message: string): void };
  /** 会話へ1行出す。 */
  note: (text: string) => void;
}

async function judgeGoal(
  input: HandoffGoalGuardInput,
  started: ChatState,
): Promise<HandoffGoalStop | undefined> {
  const finalMessage = finalMessageSinceLastInstruction(started);
  if (input.storageDir === undefined || finalMessage === '') {
    input.trace.warn('依頼の範囲を照合する材料が無い（系列の置き場所か最終応答）');
    return 'failed';
  }
  const transcriptPath = await input.resolveTranscriptPath();
  if (transcriptPath === undefined) {
    input.trace.warn('依頼の範囲を照合するための会話の記録が見つからない');
    return 'failed';
  }
  const source = await readHumanUtterances(
    input.storageDir,
    {
      provider: input.provider,
      sessionId: input.sessionId,
      transcriptPath,
      trigger: input.trigger,
      createdAt: new Date(),
      instructions: input.instructions,
    },
    (message) => input.trace.warn(message),
  );
  if (source === undefined) {
    return 'failed';
  }
  const state = renderHandoffGoalState({
    utterances: source.utterances,
    incomplete: source.incomplete || opensWithoutText(started),
    openingMessage: openingMessageOf(started),
    finalMessage,
    // ループの指示は自動送信として記録され、人の発話に入らない。設定した内容を依頼として足す
    ...(input.loopRequest === undefined ? {} : { loopRequest: input.loopRequest }),
    ...(input.nextPrompt === undefined ? {} : { nextPrompt: input.nextPrompt }),
  });
  if (state === undefined) {
    input.trace.warn('依頼の範囲を照合するための依頼の記録が無い');
    return 'failed';
  }
  const answers = await judge(input.deps, {
    caller: '引き継ぎの依頼範囲',
    // 背景で走る判定。人の発言を止めている判定より後ろに回す（Issue #2005）
    priority: 'background',
    situation: input.nextPrompt === undefined ? SITUATION : SITUATION_WITH_NEXT_PROMPT,
    state,
    questions: [{ kind: 'choice', question: QUESTION, options: GOAL_OPTIONS }],
  });
  const answer = choiceAnswer(answers?.[0]);
  if (answer === undefined) {
    return 'failed';
  }
  input.trace.info(
    `依頼の範囲の照合: ${describeReflexChoice(GOAL_OPTIONS, answer.probabilities)}（続き ${choiceProbability(answer, GOAL_CONTINUES) >= GOAL_CONTINUES_THRESHOLD ? '以上' : '未満'} ${GOAL_CONTINUES_THRESHOLD}）`,
  );
  return decideHandoffGoal(answer.probabilities);
}

/**
 * 照合のログの各行に系列と会話のIDを添える（Issue #2935）。着手の記録（作業履歴）と突き合わせる
 * ためのもので、会話の本文は載せない。
 */
async function traceWithLineage(input: HandoffGoalGuardInput): Promise<HandoffGoalGuardInput> {
  const { storageDir, sessionId, trace } = input;
  const lineageId =
    storageDir === undefined
      ? undefined
      : await lineageRootOf(storageDir, sessionId, (message) => trace.warn(message));
  const tag = `（系列 ${lineageId ?? '不明'} / 会話 ${sessionId}）`;
  return {
    ...input,
    trace: {
      info: (message) => trace.info(`${message}${tag}`),
      warn: (message) => trace.warn(`${message}${tag}`),
    },
  };
}

/**
 * 自動引き継ぎを始めてよいか。止めるときは理由を会話へ出す。
 *
 * 待つ間に取りやめる状況になったときは、会話へは出さずに`false`を返す。例外は投げない。
 */
export async function passesHandoffGoalGuard(untagged: HandoffGoalGuardInput): Promise<boolean> {
  const started = untagged.getState();
  const input = await traceWithLineage(untagged);
  input.trace.info('依頼の範囲を照合する');
  let stop: HandoffGoalStop | undefined;
  try {
    stop = await judgeGoal(input, started);
  } catch (e) {
    input.trace.warn(
      `依頼の範囲の照合が例外で止まった: ${e instanceof Error ? e.message : String(e)}`,
    );
    stop = 'failed';
  }
  if (
    handoffGoalWaitInterrupted({
      disposed: input.isDisposed(),
      continuesByItself: input.continuesByItself(),
      hasUserSent: input.hasUserSent(),
      startedSeq: started.turnCompletionSeq,
      state: input.getState(),
    })
  ) {
    input.trace.info('依頼の範囲を照合する間に状況が変わったため、自動引き継ぎを取りやめる');
    return false;
  }
  if (stop === undefined) {
    return true;
  }
  input.trace.info(`自動引き継ぎを止めた（${stop}）`);
  input.note(describeHandoffGoalStop(stop));
  return false;
}
