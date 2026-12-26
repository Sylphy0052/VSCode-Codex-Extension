import { join } from 'node:path';
import { KeyedStateFile } from '../util/keyedStateFile';
import { loginHint, type Acp } from './acp';
import type { State } from './protocol';

/** 会話ごとに残すモデルと実行モード。空文字は、残していない（CLIの値のまま）。 */
export type AgySessionSettings = Pick<State, 'model' | 'mode'>;

/** 保存する件数の上限。捨てられた会話は既定の設定で開くため、通常の利用では届かない値にする。 */
const MAX_ENTRIES = 10_000;
const FILE_NAME = 'antigravity-session-settings.json';

export function agySessionSettingsFilePath(globalStorageDir: string): string {
  return join(globalStorageDir, FILE_NAME);
}

/** 保存ファイルの1件。`isBroken`は、記録はあるが読めなかったこと。 */
type StoredSettings = AgySessionSettings & { isBroken?: true };

/** 読めない記録は「無い」にせず、印を付けて残す。黙って既定で開かないため。 */
function readSettings(value: unknown): StoredSettings {
  const { model, mode, isBroken } = (value ?? {}) as Record<string, unknown>;
  // 印は、ほかの会話の保存でファイルへ書き戻される
  return isBroken !== true && typeof model === 'string' && typeof mode === 'string'
    ? { model, mode }
    : { model: '', mode: '', isBroken: true };
}

/**
 * 会話で最後に使ったモデルと実行モード（Issue #2882）。agyは別のプロセスで開いた会話を既定の値で
 * 始めるので、開き直したときにここから戻す。`filePath`が`undefined`ならメモリ上にだけ持つ。
 */
export class AgySessionSettingStore {
  private readonly file: KeyedStateFile<StoredSettings>;

  constructor(private readonly filePath?: string) {
    this.file = new KeyedStateFile(filePath, readSettings, MAX_ENTRIES);
  }

  get(sessionId: string): AgySessionSettings | undefined {
    const stored = this.file.get(sessionId);
    return stored && !stored.isBroken ? { model: stored.model, mode: stored.mode } : undefined;
  }

  /** 保存ファイルがあるのに読めないか。どの会話の設定が残っていたか分からない状態を表す。 */
  isUnreadable(): boolean {
    return this.file.isUnreadable();
  }

  /** 前回の値があったかもしれないのに読めない会話か。その会話の記録だけが壊れた場合も含む。 */
  isUnreadableFor(sessionId: string): boolean {
    return this.isUnreadable() || this.file.get(sessionId)?.isBroken === true;
  }

  /**
   * 渡した値だけを書き換える。空の値は「分からない」なので、前の値を残す。保存ファイルを
   * 読めない間は断る。書くと`KeyedStateFile`が作り直し、ほかの会話が黙って既定に戻るため。
   */
  async save(sessionId: string, changed: Partial<AgySessionSettings>): Promise<void> {
    if (!changed.model && !changed.mode) return;
    if (this.isUnreadable())
      throw new Error(
        `保存ファイルを読めません。別の場所へ移すと、作り直します: ${this.filePath ?? ''}`,
      );
    const before = this.get(sessionId);
    const next = {
      model: changed.model || (before?.model ?? ''),
      mode: changed.mode || (before?.mode ?? ''),
    };
    if (before?.model === next.model && before.mode === next.mode) return;
    await this.file.set(sessionId, next);
  }
}

export interface RestoredSettings {
  /** 値を残していなければ`undefined`。 */
  model?: 'applied' | 'unavailable';
  mode?: 'applied' | 'unavailable';
  /** 会話に示す注記。 */
  notes: string[];
}

/**
 * 読み込んだ会話へ、残した設定を適用し、届いた値を`state`へ入れる（Issue #2882）。モデルを使えなければ
 * 既定のまま続ける。実行モードを使えないときは`unavailable`を返すので、呼び出し側は選び直すまで
 * 送らせない。切断とログイン切れは選び直しでは直らないので、例外にする。
 */
export async function restoreSavedSettings(
  acp: Pick<Acp, 'request' | 'running'>,
  state: AgySessionSettings & {
    sessionId: string;
    models: readonly { id: string }[];
    modes: readonly { id: string }[];
  },
  saved: AgySessionSettings,
): Promise<RestoredSettings> {
  const { sessionId } = state;
  const restored: RestoredSettings = { notes: [] };
  const change = async (method: string, params: Record<string, string>): Promise<boolean> => {
    try {
      await acp.request(method, { sessionId, ...params });
      return true;
    } catch (e) {
      if (!acp.running || (e instanceof Error && e.message.includes(loginHint))) throw e;
      return false;
    }
  };
  if (saved.model) {
    const usable =
      state.models.some((m) => m.id === saved.model) &&
      (state.model === saved.model ||
        (await change('session/set_model', { modelId: saved.model })));
    restored.model = usable ? 'applied' : 'unavailable';
    if (usable) state.model = saved.model;
    else
      restored.notes.push(
        `前回のモデル「${saved.model}」を使えないため、CLIの既定のモデルで開きました。`,
      );
  }
  if (saved.mode && !state.modes.length) {
    // 選べるモードが無いので、選び直しも求められない
    restored.notes.push(
      `CLIが実行モードの一覧を返さないため、前回の実行モード「${saved.mode}」に戻せませんでした。`,
    );
  } else if (saved.mode) {
    const isListed = state.modes.some((m) => m.id === saved.mode);
    const usable =
      isListed &&
      (state.mode === saved.mode || (await change('session/set_mode', { modeId: saved.mode })));
    restored.mode = usable ? 'applied' : 'unavailable';
    if (usable) state.mode = saved.mode;
    // 変更に失敗した後の値は分からない。元のモードを選び直したときも`session/set_mode`を送らせる
    else if (isListed) state.mode = '';
  }
  return restored;
}

/** 保存した記録を読めずに、既定の設定で開いたことの注記。 */
export const UNREADABLE_SETTINGS_NOTE =
  '会話の設定の記録を読めないため、前回の設定に戻せず、CLIの既定で開きました。続ける前に、モデルと実行モードを確かめてください。';

/** 設定を保存できなかったことの注記。 */
export function describeSaveFailure(error: unknown): string {
  return `モデルと実行モードを保存できませんでした。会話を開き直すと、今の設定に戻りません。${error instanceof Error ? error.message : String(error)}`;
}
