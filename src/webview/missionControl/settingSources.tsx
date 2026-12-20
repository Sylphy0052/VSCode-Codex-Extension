import type { JSX } from 'preact';
import type { McSettingSource } from './protocol';

/**
 * 設定値の採用経路の表示（Issue #2405）。Mission Controlの起動値の確認と、Antigravityの会話の
 * 選択欄で使う。値は拡張ホストでマスク済み。外部由来の文を含むので文字列として描くだけにする。
 */

/** 採用経路の1行。`origin`は呼び出し側の区分（Mission ControlとAntigravityで別）。 */
export type SettingSourceView = Omit<McSettingSource, 'origin'> & { origin: string };

const SOURCE_STATE_LABEL: Record<SettingSourceView['state'], string> = {
  winner: '採用',
  ignored: '無視',
  shadowed: '下位',
  unset: '未設定',
};

/** 値が空のとき「未確認」と出す区分。CLIの中で決まり、拡張機能からは値が分からない。 */
const UNKNOWN_ORIGINS: ReadonlySet<string> = new Set([
  'cliDefault',
  'cliNotice',
  'restored',
  'failed',
]);

export function SettingSources<T extends SettingSourceView>(props: {
  sources: readonly T[] | undefined;
  /** 読み上げ用の名前（例: `modelの採用経路（優先順位の高い順）`）。 */
  name: string;
  /** `shadowed`の表示名。既定は「下位」。 */
  shadowedLabel?: string | undefined;
  onOpen?: ((origin: T['origin']) => void) | undefined;
}): JSX.Element | null {
  const sources = props.sources;
  if (sources === undefined || sources.length === 0) return null;
  const shown = sources.filter((source) => source.state !== 'unset');
  const unset = sources.length - shown.length;
  const stateLabel = (state: SettingSourceView['state']): string =>
    state === 'shadowed' && props.shadowedLabel ? props.shadowedLabel : SOURCE_STATE_LABEL[state];
  return (
    <details>
      <summary>採用経路</summary>
      <ol aria-label={props.name}>
        {shown.map((source, index) => (
          <li key={index}>
            {source.state === 'winner' ? <strong>{source.label}</strong> : source.label}：
            {source.value || (UNKNOWN_ORIGINS.has(source.origin) ? '未確認' : '値なし')}（
            {stateLabel(source.state)}
            {source.note ? `、${source.note}` : ''}）
            {source.openable && props.onOpen && (
              <button type="button" class="btn" onClick={() => props.onOpen?.(source.origin)}>
                開く
              </button>
            )}
          </li>
        ))}
      </ol>
      {unset > 0 && <div class="row-sub">未設定の層: {unset}件</div>}
    </details>
  );
}
