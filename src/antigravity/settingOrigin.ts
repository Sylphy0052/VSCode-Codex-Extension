import { maskSettingValue } from '../view/settingOrigin';
import type { AgySettingOrigin, AgySettingSource, State } from './protocol';

/**
 * Antigravityの会話で、モデル・実行モードがどこで決まったか（Issue #2405、計画のF184）。
 *
 * ACPの会話は、最後に成功した`session/set_model`・`session/set_mode`（またはCLIの通知）の値で
 * 動く。VS Codeの設定のような優先順位の層は無いので、設定した経路を時系列で記録し、最後の
 * ものを採用、それより前を「上書き済み」として新しい順に並べる。CLIの内部の設定は
 * 公開されていないので、CLIが決めた値の内訳は推測せず「未確認」とする。
 */

export type AgySettingKey = 'model' | 'mode';

export interface AgySettingEvent {
  origin: AgySettingOrigin;
  /** 設定した値。空はCLIから値が届かなかったか、変更に失敗して分からないとき。 */
  value: string;
  /** 指定が効かなかった理由。あれば採用されない。 */
  ignored?: string | undefined;
}

export type AgySettingTrail = Readonly<Record<AgySettingKey, readonly AgySettingEvent[]>>;

/** 1つの設定について残す経路の数。最初の1件（会話の開始時の値）は常に残す。 */
export const MAX_SETTING_EVENTS = 20;

export const EMPTY_SETTING_TRAIL: AgySettingTrail = { model: [], mode: [] };

const KEYS: readonly AgySettingKey[] = ['model', 'mode'];

const LABELS: Record<AgySettingOrigin, string> = {
  conversation: '会話の選択欄で変更',
  list: 'Mission Controlから変更',
  autoModel: 'モデルの自動選択で変更',
  cliNotice: 'CLIが変更',
  review: '文書レビューの固定',
  takeover: '担当CLIの交代の受領',
  launch: '起動画面の指定',
  sidebar: 'サイドバーの指定',
  branch: '分岐元の会話の設定',
  handoff: '引き継ぎ元の会話の設定',
  reopened: '開き直す前の設定',
  saved: '前回の設定',
  local: 'ローカルの推論先の引き継ぎ',
  repick: '開始時に選び直し',
  restored: '読み込んだ会話の値',
  cliDefault: 'CLIの既定',
  failed: '変更の失敗',
};

/** 採用されたときに添える説明。CLIの中で決まる値は内訳を推測しない。 */
const WINNER_NOTES: Partial<Record<AgySettingOrigin, string>> = {
  cliNotice: 'CLIからの通知で変わった',
  local: '元の会話か保存した記録のモデルに固定',
  restored: 'CLIが会話から復元。内訳は未確認',
  cliDefault: 'CLIの設定で決まる。内訳は未確認',
  failed: 'CLIへの変更が失敗し、今の値は未確認',
};

/** 経路を足した新しい記録を返す。上限を超えたら、最初の1件を残して古いものから捨てる。 */
export function recordSetting(
  trail: AgySettingTrail,
  key: AgySettingKey,
  ...events: AgySettingEvent[]
): AgySettingTrail {
  const all = [...trail[key], ...events];
  const kept =
    all.length > MAX_SETTING_EVENTS
      ? [all[0]!, ...all.slice(all.length - (MAX_SETTING_EVENTS - 1))]
      : all;
  return { ...trail, [key]: kept };
}

/**
 * 会話の開始時に届いた値から記録を作り直す。`origin`は新規なら`cliDefault`、読み込みなら`restored`。
 * ローカルの会話のモデルはCLIが決めないので、決めた経路を`modelOrigin`で渡す（Issue #2696）。
 */
export function startTrail(
  origin: 'cliDefault' | 'restored',
  values: Pick<State, 'model' | 'mode'>,
  modelOrigin: AgySettingOrigin = origin,
): AgySettingTrail {
  return {
    model: [{ origin: modelOrigin, value: values.model }],
    mode: [{ origin, value: values.mode }],
  };
}

/**
 * 開始時の指定を記録する。指定が空の設定はCLIの値のまま（記録しない）。指定と違う値が
 * 適用されたら（使えずに選び直した）、指定を「この会話では使えない」として残し、選び直した
 * 値を採用にする。選び直しが空（CLIの既定で続行）なら、CLIの値のまま。
 */
export function recordRequested(
  trail: AgySettingTrail,
  origin: AgySettingOrigin,
  requested: Pick<State, 'model' | 'mode'>,
  applied: Pick<State, 'model' | 'mode'>,
): AgySettingTrail {
  let next = trail;
  for (const key of KEYS) {
    const wanted = requested[key];
    if (!wanted) continue;
    if (wanted === applied[key]) {
      next = recordSetting(next, key, { origin, value: wanted });
      continue;
    }
    const events: AgySettingEvent[] = [{ origin, value: wanted, ignored: 'この会話では使えない' }];
    if (applied[key]) events.push({ origin: 'repick', value: applied[key] });
    next = recordSetting(next, key, ...events);
  }
  return next;
}

/**
 * 開始時の指定を適用した後（途中で失敗した後も）に記録する。今の値が適用先に届いた設定だけを
 * `recordRequested`で記録する。`restoreHandoffSettings`はモデルを変えてからモードを変えるので、
 * モードで失敗するとモデルだけが変わっている。届かなかった設定は前の記録（今の値）のまま。
 */
export function recordReached(
  trail: AgySettingTrail,
  origin: AgySettingOrigin,
  requested: Pick<State, 'model' | 'mode'>,
  applied: Pick<State, 'model' | 'mode'>,
  current: Pick<State, 'model' | 'mode'>,
): AgySettingTrail {
  return recordRequested(
    trail,
    origin,
    {
      model: current.model === applied.model ? requested.model : '',
      mode: current.mode === applied.mode ? requested.mode : '',
    },
    applied,
  );
}

export interface AgySettingExplanation {
  /** 新しい順。 */
  orderedSources: AgySettingSource[];
  winner: AgySettingOrigin | undefined;
  maskedValue: string;
}

/** 1つの設定の採用経路を返す。採用は最後の有効な経路で、それより前の経路は上書きされた側（画面は「上書き済み」）。 */
export function explainAgySetting(
  key: AgySettingKey,
  trail: AgySettingTrail,
): AgySettingExplanation {
  const events = trail[key];
  let winnerIndex = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.ignored === undefined) {
      winnerIndex = i;
      break;
    }
  }
  const orderedSources = events
    .map((event, index): AgySettingSource => {
      const base = {
        origin: event.origin,
        label: LABELS[event.origin],
        value: event.value ? maskSettingValue(event.value) : '',
        openable: false,
      };
      if (event.ignored !== undefined) return { ...base, state: 'ignored', note: event.ignored };
      if (index === winnerIndex)
        return { ...base, state: 'winner', note: WINNER_NOTES[event.origin] ?? '' };
      return { ...base, state: 'shadowed', note: '' };
    })
    .reverse();
  const winner = events[winnerIndex];
  return {
    orderedSources,
    winner: winner?.origin,
    maskedValue: winner?.value ? maskSettingValue(winner.value) : '',
  };
}

/** 画面へ送る採用経路。 */
export function settingOrigins(trail: AgySettingTrail): NonNullable<State['origins']> {
  return {
    model: explainAgySetting('model', trail).orderedSources,
    mode: explainAgySetting('mode', trail).orderedSources,
  };
}
