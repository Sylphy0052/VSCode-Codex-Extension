import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { ReplyResult } from './bridge';
import type {
  CapabilitiesView,
  CapabilityItem,
  CapabilityKind,
  CapabilityList,
  CapabilityState,
} from '../../provider/capabilities';

const KIND_LABELS: Record<CapabilityKind, string> = {
  mcpServer: 'MCPサーバー',
  tool: 'ツール',
  skill: 'スキル',
  plugin: 'プラグイン',
};
const KIND_ORDER: readonly CapabilityKind[] = ['mcpServer', 'tool', 'skill', 'plugin'];

const STATE_LABELS: Record<CapabilityState, string> = {
  available: '使える',
  disabled: '無効',
  pending: '確認中',
  failed: '失敗',
  unsupported: '未対応',
};

/** 1つの段階の一覧を、種別ごとの表にして出す。 */
function CapabilityColumn(props: { title: string; list: CapabilityList }): JSX.Element {
  const { title, list } = props;
  return (
    <section class="capabilities-column" data-capabilities-phase={list.phase}>
      <h4>{title}</h4>
      {list.ok ? (
        <>
          {list.warnings.map((warning) => (
            <p class="notice" key={warning} data-capabilities-warning>
              {warning}
            </p>
          ))}
          {KIND_ORDER.map((kind) => {
            const items = list.items.filter((item) => item.kind === kind);
            return items.length === 0 ? null : (
              <CapabilityKindTable key={kind} kind={kind} items={items} />
            );
          })}
          {list.items.length === 0 ? <p class="notice">該当するものはありません。</p> : null}
        </>
      ) : (
        <p class="error" role="alert" data-capabilities-failure>
          {list.reason}
        </p>
      )}
    </section>
  );
}

function CapabilityKindTable(props: {
  kind: CapabilityKind;
  items: readonly CapabilityItem[];
}): JSX.Element {
  return (
    <table class="capabilities-table" data-capabilities-kind={props.kind}>
      <caption>{KIND_LABELS[props.kind]}</caption>
      <thead>
        <tr>
          <th scope="col">名前</th>
          <th scope="col">提供元</th>
          <th scope="col">状態</th>
          <th scope="col">理由</th>
        </tr>
      </thead>
      <tbody>
        {props.items.map((item) => (
          <tr key={`${item.origin}\u0000${item.name}`} data-capability-state={item.state}>
            <td>{item.name}</td>
            <td>{item.origin}</td>
            <td>{STATE_LABELS[item.state]}</td>
            <td>{item.reason ?? ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * 「使えるスキル・ツール」節。開いたときに1回取得し、再取得もできる。
 * 取得の方法は呼び出し側が決める（Claude・Codexは`control`、Antigravityは専用の要求）。
 * `sessionKey`が変わったら取り直す。
 */
export function CapabilitiesSection(props: {
  sessionKey: string;
  load: () => Promise<ReplyResult>;
}): JSX.Element {
  const { sessionKey, load } = props;
  const [view, setView] = useState<CapabilitiesView | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    // 取得中に別のセッションへ切り替わったら、古い応答は捨てる
    let stopped = false;
    setView(undefined);
    setError(undefined);
    setLoading(true);
    void load().then((result) => {
      if (stopped) {
        return;
      }
      setLoading(false);
      if (result.ok && result.capabilities !== undefined) {
        setView(result.capabilities);
      } else {
        setError(result.error ?? '使えるスキル・ツールを取り寄せられませんでした');
      }
    });
    return () => {
      stopped = true;
    };
    // 開いたとき（セッションが変わったとき）と、再取得ボタンを押したときだけ取る。loadは毎回作り直されるので依存に入れない
  }, [sessionKey, reload]);

  return (
    <div class="session-capabilities" data-capabilities>
      <h3>使えるスキル・ツール</h3>
      <div class="actions">
        <button
          type="button"
          class="btn"
          data-capabilities-reload
          disabled={loading}
          onClick={() => setReload((n) => n + 1)}
        >
          {loading ? '取得中…' : '再取得'}
        </button>
      </div>
      {error === undefined ? null : (
        <p class="error" role="alert" data-capabilities-error>
          {error}
        </p>
      )}
      {view === undefined ? null : (
        <div class="capabilities-columns">
          <CapabilityColumn title="起動予定" list={view.launch} />
          <CapabilityColumn title="実行時に登録済み" list={view.runtime} />
        </div>
      )}
    </div>
  );
}
