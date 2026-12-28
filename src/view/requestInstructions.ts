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

export interface RequestInstructionView {
  /** 次の送信に付く指示の説明。付くものも指定も無ければ空。 */
  hint: string;
  /** 切り替える操作の名前。 */
  actions: Record<RequestInstructionKey, string>;
}

/** 本文へ連結する順。 */
const KEYS: readonly RequestInstructionKey[] = ['prosCons', 'turnSummary'];

const NAMES: Record<RequestInstructionKey, string> = {
  prosCons: 'メリデメ説明',
  turnSummary: 'ターン要約',
};

export function isRequestInstructionKey(value: unknown): value is RequestInstructionKey {
  return value === 'prosCons' || value === 'turnSummary';
}

/** 指定があれば取り消し、無ければ設定と逆の指定を置く。 */
export function toggleRequestInstruction(
  overrides: RequestInstructionOverrides,
  key: RequestInstructionKey,
  configs: RequestInstructionConfigs,
): RequestInstructionOverrides {
  const next: Partial<Record<RequestInstructionKey, boolean>> = { ...overrides };
  if (next[key] === undefined) {
    next[key] = !configs[key].enabled;
  } else {
    delete next[key];
  }
  return next;
}

export function appendRequestInstructions(
  text: string,
  overrides: RequestInstructionOverrides,
  configs: RequestInstructionConfigs,
): string {
  const effective = (key: RequestInstructionKey): TurnSummaryConfig => ({
    ...configs[key],
    enabled: overrides[key] ?? configs[key].enabled,
  });
  return appendManualSendInstructions(text, effective('prosCons'), effective('turnSummary'));
}

export function describeRequestInstructions(
  overrides: RequestInstructionOverrides,
  configs: RequestInstructionConfigs,
): RequestInstructionView {
  const attached = KEYS.filter(
    (key) => (overrides[key] ?? configs[key].enabled) && configs[key].instruction.trim() !== '',
  ).map((key) => (overrides[key] === true ? `${NAMES[key]}（今回だけ）` : NAMES[key]));
  const skipped = KEYS.filter((key) => overrides[key] === false && configs[key].enabled).map(
    (key) => NAMES[key],
  );
  const action = (key: RequestInstructionKey): string => {
    if (overrides[key] !== undefined) return `${NAMES[key]}の今回の指定を取り消す`;
    return `次の送信だけ${NAMES[key]}を${configs[key].enabled ? '外す' : '付ける'}`;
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
