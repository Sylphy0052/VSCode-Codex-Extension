/**
 * 任意指示（メリデメ説明・ターン要約）の依頼単位の指定（Issue #2340）。
 *
 * 設定（`agent.chat.prosCons.*` / `agent.chat.turnSummary.*`）は「毎回付ける」かどうかで、
 * ここでの指定は次の送信1回だけそれより優先する。設定は書き換えない。
 *
 * `vscode`に依存しない純粋なロジックだけを置く。
 */

import { appendManualSendInstructions, type ProsConsConfig } from './prosCons';
import type { TurnSummaryConfig } from './turnSummary';

export type RequestInstructionKey = 'prosCons' | 'turnSummary';

/** 次の送信だけの指定。持たないキーは設定に従う。 */
export type RequestInstructionOverrides = Readonly<Partial<Record<RequestInstructionKey, boolean>>>;

export interface RequestInstructionConfigs {
  prosCons: ProsConsConfig;
  turnSummary: TurnSummaryConfig;
}

export interface RequestInstructionAction {
  label: string;
  /** `setRequestInstruction`へ渡す値。 */
  value: boolean | null;
}

export interface RequestInstructionView {
  /** 次の送信に付く指示の説明。付くものも指定も無ければ空。 */
  hint: string;
  /** 切り替える操作。表示した名前のとおりに働くよう、置く値も一緒に渡す。 */
  actions: Record<RequestInstructionKey, RequestInstructionAction>;
}

/** 本文へ連結する順。 */
export const REQUEST_INSTRUCTION_KEYS: readonly RequestInstructionKey[] = [
  'prosCons',
  'turnSummary',
];

const NAMES: Record<RequestInstructionKey, string> = {
  prosCons: 'メリデメ説明',
  turnSummary: 'ターン要約',
};

export function isRequestInstructionKey(value: unknown): value is RequestInstructionKey {
  return value === 'prosCons' || value === 'turnSummary';
}

/** 次の送信だけの指定を置く。`null`は指定の取り消しで、設定に従う状態へ戻す。 */
export function setRequestInstruction(
  overrides: RequestInstructionOverrides,
  key: RequestInstructionKey,
  value: boolean | null,
): RequestInstructionOverrides {
  const next: Partial<Record<RequestInstructionKey, boolean>> = { ...overrides };
  if (value === null) {
    delete next[key];
  } else {
    next[key] = value;
  }
  return next;
}

/** 使わずに済んだ指定を戻す。待つ間に置かれた新しい指定を優先する。 */
export function restoreRequestInstructions(
  current: RequestInstructionOverrides,
  taken: RequestInstructionOverrides,
): RequestInstructionOverrides {
  return { ...taken, ...current };
}

export function appendRequestInstructions(
  text: string,
  overrides: RequestInstructionOverrides,
  configs: RequestInstructionConfigs,
): string {
  const effective = <K extends RequestInstructionKey>(key: K): RequestInstructionConfigs[K] => ({
    ...configs[key],
    enabled: overrides[key] ?? configs[key].enabled,
  });
  return appendManualSendInstructions(text, effective('prosCons'), effective('turnSummary'));
}

export function describeRequestInstructions(
  overrides: RequestInstructionOverrides,
  configs: RequestInstructionConfigs,
): RequestInstructionView {
  const attached = REQUEST_INSTRUCTION_KEYS.filter(
    (key) => (overrides[key] ?? configs[key].enabled) && configs[key].instruction.trim() !== '',
  ).map((key) => (overrides[key] === true ? `${NAMES[key]}（今回だけ）` : NAMES[key]));
  const skipped = REQUEST_INSTRUCTION_KEYS.filter(
    (key) => overrides[key] === false && configs[key].enabled,
  ).map((key) => NAMES[key]);
  const action = (key: RequestInstructionKey): RequestInstructionAction => {
    if (overrides[key] !== undefined) {
      return { label: `${NAMES[key]}の今回の指定を取り消す`, value: null };
    }
    const { enabled } = configs[key];
    return { label: `次の送信だけ${NAMES[key]}を${enabled ? '外す' : '付ける'}`, value: !enabled };
  };
  return {
    hint: [
      attached.length === 0 ? '' : `次の送信に追加: ${attached.join('・')}`,
      skipped.length === 0 ? '' : `今回は外す: ${skipped.join('・')}`,
    ]
      .filter((part) => part !== '')
      .join('　'),
    actions: { prosCons: action('prosCons'), turnSummary: action('turnSummary') },
  };
}
