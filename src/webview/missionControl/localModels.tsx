/** ローカルのモデルの読み込みの状態（Issue #2436）。起動画面と会話の設定欄で同じ表示を使う。 */
import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import type { McLocalEndpoint, McLocalModel, McLocalModelRef } from './protocol';

/** 前の応答を受け取ってから、次に聞くまでの間隔。 */
const POLL_MS = 5_000;

export const LOCAL_MODEL_STATUS_LABELS: Record<McLocalModel['status'], string> = {
  loading: '読み込み中',
  resident: '読み込み済み',
  otherVersion: '導入済み（別の版が読み込み済み）',
  installed: '導入済み',
  unknown: '導入済み（読み込みの状態は不明）',
};

/** 一覧を取れなかった接続先は、最後に分かった状態をその時刻のまま残す。 */
export function mergeLocalEndpoints(
  previous: readonly McLocalEndpoint[],
  next: readonly McLocalEndpoint[],
): McLocalEndpoint[] {
  return next.map((endpoint) => {
    const last = previous.find((e) => e.id === endpoint.id && e.baseUrl === endpoint.baseUrl);
    return endpoint.error === undefined || last === undefined || last.models.length === 0
      ? endpoint
      : { ...endpoint, models: last.models, observedAt: last.observedAt };
  });
}

/** `active`の間だけ、接続先とモデルの状態を繰り返し聞く。聞けなかったときは何も渡さない。 */
export function useLocalEndpointPolling(
  bridge: Bridge,
  active: boolean,
  onEndpoints: (endpoints: McLocalEndpoint[]) => void,
): void {
  const receive = useRef(onEndpoints);
  receive.current = onEndpoints;
  useEffect(() => {
    if (!active) {
      return undefined;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (): Promise<void> => {
      // 隠れている画面のために聞き続けない
      if (!document.hidden) {
        const result = await bridge.localEndpoints();
        if (stopped) {
          return;
        }
        if (result.ok && result.localEndpoints !== undefined) {
          receive.current(result.localEndpoints);
        }
      }
      timer = setTimeout(() => void read(), POLL_MS);
    };
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [bridge, active]);
}

/** 状態を聞いた時刻と、取れなかった理由。 */
export function LocalModelFreshness(props: { endpoint: McLocalEndpoint }): JSX.Element {
  const { endpoint } = props;
  return (
    <>
      {endpoint.error === undefined ? null : (
        <p class="error">モデルの一覧を取れません。{endpoint.error}</p>
      )}
      {endpoint.runningError === undefined ? null : (
        <p>
          読み込み済みのモデルを確かめられません。モデルを読み込んでいる間や解放した直後は、推論先の応答が遅れることがあります。
          {endpoint.runningError}
        </p>
      )}
      {endpoint.models.length === 0 ? null : (
        <p>モデルの状態は{new Date(endpoint.observedAt).toLocaleTimeString()}時点です。</p>
      )}
    </>
  );
}

/** 会話で使っているモデルが、今の推論先でどうなっているか。 */
export function describeConversationModel(
  ref: McLocalModelRef,
  endpoint: McLocalEndpoint | undefined,
): string {
  if (endpoint === undefined) {
    return '推論先の登録がありません';
  }
  if (ref.baseUrl !== undefined && ref.baseUrl !== endpoint.baseUrl) {
    return '推論先の登録が、会話を始めたときから変わっています';
  }
  const model = endpoint.models.find((m) => m.id === ref.modelId);
  if (model === undefined) {
    return endpoint.error === undefined ? '推論先に導入されていません' : '不明';
  }
  return model.digest === ref.modelDigest
    ? LOCAL_MODEL_STATUS_LABELS[model.status]
    : '会話を始めたときから、モデルの中身が変わっています';
}

/** 会話の設定欄に出す、使っているモデルの状態。 */
export function ConversationModelStatus(props: {
  bridge: Bridge;
  model: McLocalModelRef;
}): JSX.Element {
  const { bridge, model } = props;
  const [endpoints, setEndpoints] = useState<McLocalEndpoint[] | undefined>(undefined);
  useLocalEndpointPolling(bridge, true, (next) => {
    setEndpoints((previous) => mergeLocalEndpoints(previous ?? [], next));
  });
  const endpoint = endpoints?.find((e) => e.id === model.endpointId);
  return (
    <div class="muted" data-settings-local-model>
      <p>
        ローカルのモデルの状態:{' '}
        {endpoints === undefined ? '確認中…' : describeConversationModel(model, endpoint)}
      </p>
      {endpoint === undefined ? null : <LocalModelFreshness endpoint={endpoint} />}
    </div>
  );
}
