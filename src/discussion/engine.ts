/**
 * 複数のAIセッションを同席させる議論の進行役（Issue #2418）。VS Codeに依存しない。
 *
 * 周回ごとに参加者を指定順に1人ずつ問い、周の終わりに進行役へ要約と論点表を作らせる。
 * 一時質問の経路は同じ会話への並行質問を拒むため、問いは常に直列に送る。送信回数は開始時に
 * `roundLimit × (参加者数 + 1)`を上限として予約し、超えない（払い戻しもしない）。
 */

import {
  buildChairPrompt,
  buildParticipantPrompt,
  parseChairReply,
  parseParticipantReply,
  type DiscussionPoint,
  type DiscussionPromptStyle,
  type PointStance,
  type Stance,
} from './prompts';

export type DiscussionShare = 'summary' | 'statements';

export interface DiscussionParticipant {
  ref: string;
  /** `statements`なら他の参加者の発言を発言元付きで見せる。`summary`なら進行役の要約と論点表だけ。 */
  share: DiscussionShare;
}

export interface DiscussionInput {
  discussionId: string;
  topic: string;
  participants: readonly DiscussionParticipant[];
  chair: string;
  roundLimit: number;
  /** 他のセッションの返答を次の問いへ載せる前に通す伏せ字。省略時はそのまま。 */
  mask?: ((text: string) => string) | undefined;
  /** 進み具合の通知（進捗表示用）。 */
  onProgress?: ((progress: DiscussionProgress) => void) | undefined;
  /** 指示文の上限と固定の文。省略時は`discuss`の既定。 */
  style?: Readonly<DiscussionPromptStyle> | undefined;
  /** 1周目の参加者の指示文にだけ載せる補足。 */
  context?: string | undefined;
  /** この周までは続ける。これより前の周の進行役の「終了」は採らない。省略時は1。 */
  minRounds?: number | undefined;
}

export interface DiscussionProgress {
  round: number;
  roundLimit: number;
  sends: { used: number; max: number };
  /** いま問うている相手。 */
  asking: string;
}

export interface AskReply {
  ok: boolean;
  text?: string | undefined;
  error?: string | undefined;
  /** 経路が無い（別ウィンドウのAntigravityなど）。離脱の理由に「未対応」と残す。 */
  unsupported?: boolean | undefined;
}

export interface DiscussionAskPort {
  /** 1件問い、回答を返す。待ち時間の上限は実装側が持つ。`signal`が中断されたら早く返すこと。 */
  ask(ref: string, text: string, signal: AbortSignal): Promise<AskReply>;
}

export type DiscussionOutcome = 'completed' | 'roundLimit' | 'cancelled' | 'allLeft' | 'failed';

export interface DiscussionStatement {
  round: number;
  seq: number;
  from: string;
  role: 'participant' | 'chair';
  text: string;
  stances: PointStance[];
  /** 同じ参加者の前の発言と同じ本文だったため、賛否を数えなかった。 */
  duplicate?: boolean;
}

export interface DiscussionDissent {
  round: number;
  point: string;
  pointText: string;
  from: string;
  reason: string;
}

export interface DiscussionDeparture {
  from: string;
  round: number;
  reason: string;
}

export interface DiscussionResult {
  discussionId: string;
  topic: string;
  chair: string;
  participants: DiscussionParticipant[];
  roundLimit: number;
  outcome: DiscussionOutcome;
  statements: DiscussionStatement[];
  agreements: { point: string; text: string }[];
  dissents: DiscussionDissent[];
  openQuestions: string[];
  departures: DiscussionDeparture[];
  sends: { used: number; max: number };
  /** 最後に進行役が作った要約。 */
  summary: string;
  /** `outcome`が`failed`で原因があるときの理由（入力の不正・想定外の例外）。 */
  error?: string;
}

type SendResult =
  | { kind: 'reply'; reply: AskReply }
  | { kind: 'cancelled' }
  | { kind: 'duplicate' }
  | { kind: 'limit' };

function failureReason(reply: AskReply): string {
  if (reply.unsupported === true) return `未対応: ${reply.error ?? '経路がありません'}`;
  return reply.error ?? '回答がありません';
}

/** 他の参加者の発言と同じ本文を重複とみなす最小の長さ（正規化後の文字数）。 */
const CROSS_DUPLICATE_MIN_LENGTH = 20;

function normalizeText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

export async function runDiscussion(
  input: DiscussionInput,
  port: DiscussionAskPort,
  signal: AbortSignal,
): Promise<DiscussionResult> {
  const count = input.participants.length;
  if (!Number.isInteger(input.roundLimit) || input.roundLimit < 1 || count < 1) {
    return {
      discussionId: input.discussionId,
      topic: input.topic,
      chair: input.chair,
      participants: [...input.participants],
      roundLimit: input.roundLimit,
      outcome: 'failed',
      statements: [],
      agreements: [],
      dissents: [],
      openQuestions: [],
      departures: [],
      sends: { used: 0, max: 0 },
      summary: '',
      error: 'roundLimitは1以上の整数、参加者は1件以上が必要です',
    };
  }
  const max = input.roundLimit * (count + 1);
  const minRounds = input.minRounds ?? 1;
  const mask = input.mask ?? ((text: string) => text);
  const labelOf = (index: number): string => `参加者${index + 1}`;

  let used = 0;
  let seq = 0;
  const claimed = new Set<string>();
  const statements: DiscussionStatement[] = [];
  const departures: DiscussionDeparture[] = [];
  const dissents: DiscussionDissent[] = [];
  const departed = new Set<number>();
  let outcome: DiscussionOutcome = 'roundLimit';
  let summary = '';
  let presented: DiscussionPoint[] = [];
  let finalChairPoints: string[] = [];
  let finalChairOpen: string[] = [];
  /** 合意の判定に使う、直近の周で示した論点表と各参加者の賛否。 */
  let basisPoints: DiscussionPoint[] = [];
  let basisStances = new Map<number, Map<string, Stance>>();

  const send = async (key: string, ref: string, text: string): Promise<SendResult> => {
    if (signal.aborted) return { kind: 'cancelled' };
    if (claimed.has(key)) return { kind: 'duplicate' };
    if (used >= max) return { kind: 'limit' };
    claimed.add(key);
    used += 1;
    let reply: AskReply;
    try {
      reply = await port.ask(ref, text, signal);
    } catch (error) {
      reply = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    // 送信中に取り消されたら結果は捨てる
    if (signal.aborted) return { kind: 'cancelled' };
    return { kind: 'reply', reply };
  };

  const progress = (round: number, asking: string): void => {
    input.onProgress?.({
      round,
      roundLimit: input.roundLimit,
      sends: { used, max },
      asking,
    });
  };

  let error: string | undefined;
  try {
    rounds: for (let round = 1; round <= input.roundLimit; round += 1) {
      const roundStances = new Map<number, Map<string, Stance>>();
      const roundStatements: { label: string; text: string; index: number }[] = [];

      for (let index = 0; index < count; index += 1) {
        if (departed.has(index)) continue;
        const participant = input.participants[index];
        if (participant === undefined) continue;
        const others =
          participant.share === 'statements'
            ? latestStatementsOf(statements, input.participants, index, labelOf)
            : [];
        const prompt = buildParticipantPrompt({
          topic: input.topic,
          round,
          roundLimit: input.roundLimit,
          label: labelOf(index),
          summary,
          points: presented,
          others,
          context: round === 1 ? input.context : undefined,
          style: input.style,
        });
        progress(round, participant.ref);
        const sent = await send(`${input.discussionId}:${round}:${index}`, participant.ref, prompt);
        if (sent.kind === 'cancelled') {
          outcome = 'cancelled';
          break rounds;
        }
        if (sent.kind === 'limit') break rounds;
        if (sent.kind === 'duplicate') continue;
        if (!sent.reply.ok || !(sent.reply.text ?? '').trim()) {
          departed.add(index);
          departures.push({ from: participant.ref, round, reason: failureReason(sent.reply) });
          continue;
        }
        const parsed = parseParticipantReply(mask(sent.reply.text ?? ''), input.style);
        // 同じ参加者の前の発言や、他の参加者の発言と同じ本文は新しい賛否として数えない。
        // 他の参加者との一致は、「同意します」のような短い定型文を誤って弾かないよう一定の長さ以上に限る
        const own = normalizeText(parsed.statement);
        const repeated = statements.some(
          (s) =>
            s.role === 'participant' &&
            normalizeText(s.text) === own &&
            (s.from === participant.ref || own.length >= CROSS_DUPLICATE_MIN_LENGTH),
        );
        const stances = repeated ? [] : parsed.stances;
        seq += 1;
        statements.push({
          round,
          seq,
          from: participant.ref,
          role: 'participant',
          text: parsed.statement,
          stances,
          ...(repeated ? { duplicate: true } : {}),
        });
        roundStatements.push({ label: labelOf(index), text: parsed.statement, index });
        const byPoint = new Map<string, Stance>();
        for (const stance of stances) {
          if (!presented.some((p) => p.id === stance.point)) continue;
          byPoint.set(stance.point, stance.stance);
          if (stance.stance === 'disagree') {
            dissents.push({
              round,
              point: stance.point,
              pointText: presented.find((p) => p.id === stance.point)?.text ?? '',
              from: participant.ref,
              reason: stance.reason,
            });
          }
        }
        roundStances.set(index, byPoint);
      }

      basisPoints = presented;
      basisStances = roundStances;

      if (departed.size >= count) {
        outcome = 'allLeft';
        break;
      }

      const chairPrompt = buildChairPrompt({
        topic: input.topic,
        round,
        roundLimit: input.roundLimit,
        points: presented,
        statements: roundStatements.map(({ label, text }) => ({ label, text })),
        mustContinue: round < minRounds,
        style: input.style,
      });
      progress(round, input.chair);
      const chairSent = await send(
        `${input.discussionId}:${round}:chair`,
        input.chair,
        chairPrompt,
      );
      if (chairSent.kind === 'cancelled') {
        outcome = 'cancelled';
        break;
      }
      if (chairSent.kind !== 'reply') break;
      if (!chairSent.reply.ok || !(chairSent.reply.text ?? '').trim()) {
        departures.push({ from: input.chair, round, reason: failureReason(chairSent.reply) });
        outcome = 'failed';
        break;
      }
      const chair = parseChairReply(mask(chairSent.reply.text ?? ''), input.style);
      summary = chair.summary;
      seq += 1;
      statements.push({
        round,
        seq,
        from: input.chair,
        role: 'chair',
        text: chair.summary,
        stances: [],
      });
      presented = chair.points.map((text, i) => ({ id: `P${i + 1}`, text }));
      finalChairPoints = chair.points;
      finalChairOpen = chair.openQuestions;
      if (chair.done && round >= minRounds) {
        outcome = 'completed';
        break;
      }
    }
  } catch (caught) {
    // 想定外の例外でも、ここまでの発言・離脱・送信数は失わず、失敗として返す
    outcome = 'failed';
    error = caught instanceof Error ? caught.message : String(caught);
  }

  const evaluated = outcome === 'completed' || outcome === 'roundLimit' || outcome === 'allLeft';
  const agreements: { point: string; text: string }[] = [];
  const notAgreed: string[] = [];
  if (evaluated) {
    for (const point of basisPoints) {
      // 全参加者（離脱者を含む）の明示的な賛成がそろったものだけを合意とする
      const unanimous = input.participants.every(
        (_, index) => !departed.has(index) && basisStances.get(index)?.get(point.id) === 'agree',
      );
      if (unanimous) agreements.push({ point: point.id, text: point.text });
      else notAgreed.push(point.text);
    }
  } else {
    notAgreed.push(...presented.map((p) => p.text));
  }
  const agreedTexts = new Set(agreements.map((a) => a.text));
  const openQuestions = [
    ...new Set([
      ...notAgreed,
      ...finalChairOpen,
      ...finalChairPoints.filter((text) => !agreedTexts.has(text)),
    ]),
  ];

  return {
    discussionId: input.discussionId,
    topic: input.topic,
    chair: input.chair,
    participants: [...input.participants],
    roundLimit: input.roundLimit,
    outcome,
    statements,
    agreements,
    dissents,
    openQuestions,
    departures,
    sends: { used, max },
    summary,
    ...(error === undefined ? {} : { error }),
  };
}

/** 他の参加者のうち、それぞれの最新の発言を発言元付きで返す。 */
function latestStatementsOf(
  statements: readonly DiscussionStatement[],
  participants: readonly DiscussionParticipant[],
  self: number,
  labelOf: (index: number) => string,
): { label: string; text: string }[] {
  const result: { label: string; text: string }[] = [];
  participants.forEach((participant, index) => {
    if (index === self) return;
    const latest = [...statements]
      .reverse()
      .find((s) => s.role === 'participant' && s.from === participant.ref);
    if (latest !== undefined) result.push({ label: labelOf(index), text: latest.text });
  });
  return result;
}
