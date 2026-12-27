import { noulAnswer, type ReflexFallback } from './reflexAnswer';
import { judge, type ReflexJudgeDeps } from './reflexJudge';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import type { CodexSkillInput } from '../provider/attachments';
import { isValidSkillPath, type SkillView } from '../provider/skills';

/**
 * 依頼に合うskillの選択（issue #1451）。
 *
 * CLIは会話の最初にskillの一覧（名前と説明）をモデルへ渡し、使うかどうかをモデルに任せている。
 * skillが増えるほど一覧が長くなり、毎ターンの入力を圧迫する。この機能を有効にすると、
 * 発言のたびにReflex判定で必要なskillを選んで読み込ませる。Codexでは一覧もモデルへ渡さない。
 *
 * - Codex: `thread/start`の`config`で一覧を外し、`turn/start`の`input`へskillを足す
 * - Claude Code: 単独はスラッシュコマンド、複数はSkillツールの呼び出しを指示する。一覧を隠すとモデルが
 *   自分でSkillツールを呼んだときに拒否されるため、一覧を減らす効果は諦める（issue #1531）
 *
 * `vscode`へは依存させず、設定の読み出しと判定の実行手段は呼び出し側（view層）から渡す。
 */

/** `agent.chat.skillSelect.*`の設定値。`config.ts`が読み出し、ここへは値だけを渡す。 */
export interface SkillSelectSettings {
  enabled: boolean;
  confirmBeforeSend: boolean;
  /** 選んだskillの確率がこれ以上なら読み込ませる。 */
  threshold: number;
}

// 初期値は仮置き。確率はモデルの自己申告で較正されていないため、使ってから調整する
export const DEFAULT_SKILL_SELECT_THRESHOLD = 0.6;

/** 判定できなければ、skillを選ばずにReflexなしの送信へ戻す。 */
export const SKILL_SELECT_FALLBACK: ReflexFallback = 'withoutReflex';

/** 判定へ渡す候補の上限。多すぎると判定の入力が長くなり、選択肢の確率も読みにくくなる。 */
export const SKILL_SELECT_CANDIDATE_LIMIT = 40;

const REQUEST_MAX_LENGTH = 4000;
const DESCRIPTION_MAX_LENGTH = 200;

/**
 * skill名として受け付ける形。名前は選択肢として判定器へ渡し、Claudeではスラッシュコマンドにするため、
 * 空白・約物・制御文字を含むものは候補から外す。プラグイン由来の`plugin:skill`は通す。
 */
const SKILL_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/u;

// 先頭の名前について否定・比較・質問を続ける文は、名前を指定する構文と区別する。
const SKILL_REFERENCE_CONTINUATIONS = [
  /^(?:ではなく|じゃなく|以外|について|に関して|か(?:どうか|[^\p{Script=Hiragana}])|または|もしくは)/u,
  /^(?:は|を|が|の)?\s*(?:使わ|使うな|使用しな|使用せ|実行しな|実行せ|呼ばな|呼び出さ|選ばな|不要|要らな|いらな|なし|無し|必要|代わり)/u,
  /^(?:is\s+not|isn't|not|or|versus|vs|instead)\b/iu,
];

export interface SkillCandidate {
  name: string;
  description: string;
  /** Codexで`turn/start`へ渡すSKILL.mdのパス。Claude Codeでは使わない。 */
  path?: string;
  origin?: SkillView['origin'];
}

export type SkillSelectResult =
  | {
      readonly kind: 'selected';
      readonly recommendations: readonly { skill: SkillCandidate; probability: number }[];
    }
  /** 合うskillが無い、または確率が閾値に届かなかった。 */
  | { readonly kind: 'none' }
  /** 判定が失敗した（時間切れ・読み取れない応答など）。 */
  | { readonly kind: 'unavailable' };

/**
 * 承諾・継続・選択肢の記号だけの返事（Issue #2899）。NFKCで全角・半角をそろえた本文に当てる。
 *
 * 判定には会話の流れを渡さないため、この形だけからは必要なskillを選べない。短くても作業の名前を
 * 含む発言（「マージして」「起票」など）はskillが選ばれるので、長さでは省かない。
 */
const REPLY_ONLY_PATTERN =
  /^(?:はい|ok|オーケー|yes|go|続けて|進めて|承認|採用|推奨案?|[a-z]|[0-9])(?:で(?:進めて|良い|いい|お願い)?)?(?:ください|下さい|する|します|です)?[。.！!]*$/iu;

/**
 * 本文全体で判定を省ける場合だけ除外する。定型の礼や返事に添付があれば、依頼の可能性を残す。
 * `/`で始まる入力は従来どおりCLIのコマンドまたはskillとして送る。
 *
 * @param confirmBeforeSend 送信前にskillを確認する設定。有効なら、返事だけの発言でも確認画面を
 *   出すため省かない
 */
export function shouldSelectSkill(
  text: string,
  hasAttachments: boolean,
  confirmBeforeSend: boolean,
): boolean {
  const trimmed = text.trim();
  if (
    trimmed === '' ||
    trimmed.startsWith('/') ||
    /^(?:skill|スキル)は使わないで。?$/u.test(trimmed)
  ) {
    return false;
  }
  if (hasAttachments) {
    return true;
  }
  if (/^ありがとう(?:ございます)?[。！!]?$/u.test(trimmed)) {
    return false;
  }
  return confirmBeforeSend || !REPLY_ONLY_PATTERN.test(trimmed.normalize('NFKC'));
}

/**
 * Codexの明示指定（先頭の単独の`$名前`）を一覧で照合する。
 * 複数の参照、同名、無効・未知の名前は従来の判定へ戻す。
 */
export function findExplicitCodexSkill(
  text: string,
  skills: readonly SkillView[],
): CodexSkillInput | undefined {
  const [, name, request = ''] = /^\$([^\s$]+)(?:\s+([^$]*))?$/u.exec(text.trim()) ?? [];
  if (
    name === undefined ||
    !SKILL_NAME_PATTERN.test(name) ||
    SKILL_REFERENCE_CONTINUATIONS.some((pattern) => pattern.test(request))
  ) {
    return undefined;
  }
  const [match, duplicate] = skills.filter((skill) => skill.enabled && skill.name === name);
  if (match === undefined || duplicate !== undefined || !isValidSkillPath(match.key)) {
    return undefined;
  }
  return { name, path: match.key };
}

/**
 * 有効な候補を一覧にする。Codexではパス、Claudeではコマンド名で区別する。
 * 手動選択にも使うので、自動判定の件数制限はここでは掛けない。
 */
export function toSkillCandidates(
  skills: readonly SkillView[],
  withPath: boolean,
): SkillCandidate[] {
  const seen = new Set<string>();
  const candidates: SkillCandidate[] = [];
  for (const skill of skills) {
    const key = withPath ? skill.key : skill.name;
    if (
      !skill.enabled ||
      !SKILL_NAME_PATTERN.test(skill.name) ||
      (withPath && !isValidSkillPath(key)) ||
      seen.has(key)
    )
      continue;
    seen.add(key);
    candidates.push({
      name: skill.name,
      description: skill.description,
      origin: skill.origin,
      ...(withPath ? { path: key } : {}),
    });
  }
  return candidates;
}

const USE_WHEN_MARKER = /(Use when|Do not use):/giu;

/**
 * 判定へ渡す説明文を選ぶ。「Use when:」「Do not use:」節があれば先に入れ、残りの字数で先頭から補う。
 * 節が無ければそのまま返す（呼び出し側が先頭200字で切る）。結果は`DESCRIPTION_MAX_LENGTH`字以内。
 */
function pickDescriptionForJudge(description: string): string {
  const matches = [...description.matchAll(USE_WHEN_MARKER)];
  const first = matches[0];
  if (first === undefined) {
    return description;
  }
  const sections: { label: string; text: string }[] = [];
  matches.forEach((m, i) => {
    const label = (m[1] ?? '').toLowerCase();
    if (sections.some((s) => s.label === label)) {
      return;
    }
    const end = matches[i + 1]?.index ?? description.length;
    sections.push({ label, text: description.slice(m.index, end).trim() });
  });
  // Use whenを優先し、Do not useを後ろから詰める。
  sections.sort((a, b) => Number(b.label === 'use when') - Number(a.label === 'use when'));
  const parts: string[] = [];
  let remaining = DESCRIPTION_MAX_LENGTH;
  for (const section of sections) {
    if (remaining <= 0) {
      break;
    }
    const piece = section.text.slice(0, remaining);
    parts.push(piece);
    remaining -= piece.length + 1;
  }
  const head = description.slice(0, first.index).trim();
  if (head !== '' && remaining > 0) {
    parts.unshift(head.slice(0, remaining));
  }
  return parts.join(' ').slice(0, DESCRIPTION_MAX_LENGTH);
}

export function buildSkillSelectState(text: string, candidates: readonly SkillCandidate[]): string {
  const request = text.length > REQUEST_MAX_LENGTH ? `${text.slice(0, REQUEST_MAX_LENGTH)}…` : text;
  const lines = candidates.map((c, index) => {
    const description = sanitizeInlineText(
      pickDescriptionForJudge(c.description.replace(/\s+/gu, ' ').trim()),
      DESCRIPTION_MAX_LENGTH,
    );
    return `- 候補${index + 1}「${c.name}」: ${description === '' ? '（説明なし）' : description}`;
  });
  return ['### 利用者の依頼', '', request, '', '### skillの候補', '', ...lines].join('\n');
}

/**
 * 依頼に必要なskillを選ぶ。`deps.signal`でプロセスを止められる。
 */
export async function selectSkill(
  deps: ReflexJudgeDeps,
  text: string,
  candidates: readonly SkillCandidate[],
  threshold: number,
): Promise<SkillSelectResult> {
  if (candidates.length === 0) {
    return { kind: 'none' };
  }
  // 同名でもCodexのパスが違えば別候補。質問と応答を同じ配列の順序で対応付ける。
  const judged = candidates.slice(0, SKILL_SELECT_CANDIDATE_LIMIT);
  const answers = await judge(deps, {
    caller: 'skill選択',
    // 人の発言の送信を止めて待たせる判定のため、背景処理より先に実行枠を取る（Issue #2005）
    priority: 'human',
    situation: [
      'AIエージェントに利用者の依頼を渡す前に、依頼に合うskill（エージェントが読み込む手順書）を選びたい。',
      '読み込ませたskillの手順にエージェントは従うため、依頼の内容に明らかに合うものだけを選ぶ。',
      '依頼で必要な別々の作業には複数選べる。同じ作業の代替候補は最も適したものだけを選ぶ。依頼で否定されたものや関連語が一致するだけのものは選ばない。',
    ].join(''),
    state: buildSkillSelectState(text, judged),
    questions: judged.map(({ name }, index) => ({
      kind: 'noul',
      question: `今回の依頼の実行に候補${index + 1}「${name}」が必要か。`,
    })),
  });
  if (!answers || answers.length !== judged.length) return { kind: 'unavailable' };
  const recommendations = [];
  for (const [index, skill] of judged.entries()) {
    const answer = noulAnswer(answers[index]);
    if (!answer) return { kind: 'unavailable' };
    if (answer.yes >= threshold) recommendations.push({ skill, probability: answer.yes });
  }
  return recommendations.length ? { kind: 'selected', recommendations } : { kind: 'none' };
}

export function buildClaudeSkillPrompt(names: readonly string[], text: string): string {
  if (names.length === 0) return text;
  if (names.length === 1) return `/${names[0]} ${text}`;
  return `次のskillをSkillツールでそれぞれ呼び出して依頼を進めてください。呼び出せないskillがあれば、その名前と理由を報告してください。
${names.join('、')}

${text}`;
}
