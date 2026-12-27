import type { MementoLike } from '../util/memento';

/**
 * 会話ごとの省リソース設定（Issue #2337）。
 *
 * ONの会話では、応答に必須でない補助処理（別のAIをヘッドレスで呼ぶもの）を起動しない。
 * 専用の設定キーは持たず、各機能の既存設定がONで、かつ会話が省リソースでないときだけ動く。
 * 承認・安全判定・完了の検証・引き継ぎの判定はここへ入れない。
 */

export type OptionalAuxiliary =
  'autoName' | 'endSummary' | 'sessionPurpose' | 'skillSelect' | 'taskProfile' | 'closeHint';

const AUXILIARY_LABELS: Record<OptionalAuxiliary, string> = {
  autoName: 'タブ名の自動付け直し',
  endSummary: '要約エージェント',
  sessionPurpose: '目的の要約',
  skillSelect: 'skill選択',
  taskProfile: '作業でモデル切替',
  closeHint: '終了の案内',
};

/** 省リソースで抑える機能を並べる順。 */
export const OPTIONAL_AUXILIARIES = Object.keys(AUXILIARY_LABELS) as OptionalAuxiliary[];

/** 状態行の文が変わりうる既存の設定。 */
export const LOW_RESOURCE_SETTINGS = [
  'agent.sessionAutoName.enabled',
  'agent.chat.endSummary.enabled',
  'agent.missionControl.sessionPurpose.enabled',
  'agent.chat.reflex.enabled',
  'agent.chat.skillSelect.enabled',
  'agent.chat.answererJudge.enabled',
  'agent.chat.taskProfile.enabled',
] as const;

/**
 * 省リソースの会話での実際の扱い。
 * - stopped: 既存設定では動くが、省リソースで止めている
 * - off: 既存設定か会話の種類により、元から動かない
 * - kept: 止めると会話の機能が欠けるため、続けている
 */
export type AuxiliaryStatus = 'stopped' | 'off' | 'kept';

/** 状態行の文。 */
export function describeLowResource(
  statuses: Readonly<Record<OptionalAuxiliary, AuxiliaryStatus>>,
): string {
  const labelsOf = (status: AuxiliaryStatus): string =>
    OPTIONAL_AUXILIARIES.filter((id) => statuses[id] === status)
      .map((id) => AUXILIARY_LABELS[id])
      .join('・');
  const stopped = labelsOf('stopped');
  const alreadyOff = labelsOf('off');
  const kept = labelsOf('kept');
  return [
    '省リソース: ON（この会話だけ）。',
    stopped === '' ? '設定で動く補助処理はありません。' : `止めている補助処理: ${stopped}。`,
    alreadyOff === '' ? '' : `元から動かないもの: ${alreadyOff}。`,
    kept === '' ? '' : `この会話では続けるもの: ${kept}。`,
    '承認・安全判定・完了の検証・自動引き継ぎは変わりません',
  ].join('');
}

/** `MementoLike`（実体は `context.globalState`）に保存するときのキー。 */
export const LOW_RESOURCE_SESSIONS_KEY = 'agent.lowResourceSessions';

/** 保存する会話の上限。超えたら古い印から捨てる。 */
export const MAX_LOW_RESOURCE_SESSIONS = 1000;

/** 省リソースにした会話の印。キーは `pinKeyFor` と同じ `<provider>:<sessionId>`。 */
export class LowResourceSessionStore {
  /**
   * 書き終えていない値。VS Codeの保存先は、書き込みに失敗しても読み出す値だけ新しくなる。
   * 読み出した値と比べるだけでは、失敗した分を書き直せない。
   */
  private readonly unsaved = new Map<string, boolean>();

  constructor(private readonly memento: MementoLike) {}

  has(key: string): boolean {
    return this.unsaved.get(key) ?? this.read().includes(key);
  }

  /** 値を保存する。前に失敗した分が残っていれば、別の会話の分も一緒に書く。 */
  async set(key: string, enabled: boolean): Promise<void> {
    const current = this.read();
    if (this.unsaved.size === 0 && current.includes(key) === enabled) {
      return;
    }
    this.unsaved.set(key, enabled);
    const writing = [...this.unsaved];
    const next = writing.reduce<string[]>((keys, [k, isOn]) => {
      const others = keys.filter((other) => other !== k);
      return isOn ? [...others, k] : others;
    }, current);
    await this.memento.update(LOW_RESOURCE_SESSIONS_KEY, next.slice(-MAX_LOW_RESOURCE_SESSIONS));
    for (const [k, isOn] of writing) {
      if (this.unsaved.get(k) === isOn) this.unsaved.delete(k);
    }
  }

  private read(): string[] {
    const saved = this.memento.get<unknown>(LOW_RESOURCE_SESSIONS_KEY, []);
    return Array.isArray(saved) ? saved.filter((key) => typeof key === 'string') : [];
  }
}
