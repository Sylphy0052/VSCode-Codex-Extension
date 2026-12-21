import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { AGY_MODES, isBrowserAgyMode } from '../../antigravity/protocol';
import type { Bridge, ReplyResult } from './bridge';
import { LOCAL_MODEL_STATUS_LABELS } from './localModels';
import type { McAntigravityLaunchRequest, McLocalEndpoint } from './protocol';

export type AntigravitySettings = Pick<
  McAntigravityLaunchRequest,
  'model' | 'mode' | 'localEndpoint' | 'localModel'
>;

/**
 * Antigravityで使えるモデルを聞く（Issue #2653）。`agy models`は時間がかかるので、
 * Antigravityを選んだときだけ聞く。聞いている間は`undefined`。
 */
export function useAntigravityModels(
  bridge: Bridge,
  cwd: string | undefined,
): ReplyResult | undefined {
  const [answer, setAnswer] = useState<{ cwd: string; result: ReplyResult }>();
  useEffect(() => {
    if (cwd === undefined) return;
    let active = true;
    setAnswer(undefined);
    void bridge.antigravityModels(cwd).then((result) => {
      if (active) setAnswer({ cwd, result });
    });
    return () => {
      active = false;
    };
  }, [bridge, cwd]);
  return answer !== undefined && answer.cwd === cwd ? answer.result : undefined;
}

/** Antigravityのモデルと実行モードの欄。 */
export function AntigravityFields(props: {
  /** ブラウザー版では、操作を自動で承認する実行モードを出さない。 */
  browser: boolean;
  models: ReplyResult | undefined;
  value: AntigravitySettings;
  disabled: boolean;
  onChange: (next: AntigravitySettings) => void;
  /** ローカルの推論先（Issue #2671）。登録があるときだけ選択欄を出す。 */
  localEndpoints?: readonly McLocalEndpoint[];
}): JSX.Element {
  const { models, value, onChange } = props;
  const localEndpoints = props.localEndpoints ?? [];
  const endpoint = localEndpoints.find((e) => e.id === value.localEndpoint);
  const modes = AGY_MODES.filter(([id]) => !props.browser || isBrowserAgyMode(id));
  const mode = modes.find(([id]) => id === (value.mode ?? ''));
  const list = models?.antigravityModels ?? [];
  const selected = value.model ?? '';
  // フォルダーを替えるなどで一覧から消えたモデルは、CLIの既定へ戻す
  const isGone = models !== undefined && selected !== '' && !list.some((m) => m.id === selected);
  useEffect(() => {
    if (isGone) onChange({ ...value, model: undefined });
  }, [isGone]);
  const status =
    models === undefined ? 'モデルの一覧を取り寄せ中…' : models.ok ? models.message : undefined;
  return (
    <>
      <div class="launch-grid">
        {localEndpoints.length === 0 ? null : (
          <label>
            推論先
            <select
              class="text-input"
              aria-label="Antigravityの推論先"
              value={value.localEndpoint ?? ''}
              disabled={props.disabled}
              onChange={(e) =>
                // クラウドのモデルの選択は、ローカルの推論先では使わない
                onChange({
                  ...(value.mode === undefined ? {} : { mode: value.mode }),
                  localEndpoint: e.currentTarget.value || undefined,
                })
              }
            >
              <option value="">外部のモデル（Antigravity）</option>
              {localEndpoints.map((e) => (
                <option key={e.id} value={e.id}>
                  ローカル: {e.label}
                </option>
              ))}
            </select>
          </label>
        )}
        {endpoint === undefined ? null : (
          <label>
            ローカルのモデル
            <select
              class="text-input"
              aria-label="Antigravityのローカルのモデル"
              value={value.localModel ?? ''}
              disabled={props.disabled || endpoint.models.length === 0}
              onChange={(e) =>
                onChange({ ...value, localModel: e.currentTarget.value || undefined })
              }
            >
              <option value="">選んでください</option>
              {endpoint.models.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.id} — {LOCAL_MODEL_STATUS_LABELS[model.status]}
                </option>
              ))}
            </select>
          </label>
        )}
        <label hidden={value.localEndpoint !== undefined}>
          モデル
          <select
            class="text-input"
            aria-label="Antigravityのモデル"
            value={selected}
            disabled={props.disabled}
            onChange={(e) => onChange({ ...value, model: e.currentTarget.value || undefined })}
          >
            <option value="">CLIの既定</option>
            {selected !== '' && !list.some((m) => m.id === selected) ? (
              <option value={selected}>{selected}</option>
            ) : null}
            {list.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          実行モード
          <select
            class="text-input"
            aria-label="Antigravityの実行モード"
            value={value.mode ?? ''}
            disabled={props.disabled}
            onChange={(e) => onChange({ ...value, mode: e.currentTarget.value || undefined })}
          >
            {modes.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {mode === undefined ? null : <p class="notice">{mode[2]}</p>}
      {status === undefined ? null : (
        <p class="notice" role="status">
          {status}
        </p>
      )}
      {models?.ok === false ? (
        <p class="error" role="alert">
          {models.error ?? 'Antigravityを始められるか確かめられませんでした'}
        </p>
      ) : null}
    </>
  );
}
