/**
 * Mission Control段階5（Issue #2149）の画面部品。セッションの閉じる・archive・delete、
 * 開始ダイアログの起動オプション、履歴の検索と再開。
 */
import type { JSX } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import {
  HISTORY_BODY_QUERY_MIN,
  HistoryBodySearchStatus,
  HistoryPreview,
  useHistoryBodySearch,
} from './historySearch';
import { LineageTimelineView, useLineageNav } from './lineageTimelineView';
import { ProviderIcon } from './icons';
import {
  LOCAL_MODEL_STATUS_LABELS,
  LocalModelFreshness,
  LocalServerStatus,
  ManageModelsButton,
  ModelMemoryLine,
} from './localModels';
import { historyRef, orderByGroup } from './sessionGroupRefs';
import { HistoryGroups, useGroupSelection } from './sessionGroups';
import { SettingSources } from './settingSources';
import {
  EMPTY_HISTORY_FILTER,
  LIFECYCLE_LABELS,
  emptyHistoryText,
  filterHistory,
  filterHistoryWithBody,
  historyRepos,
  type McHistoryFilter,
} from './logic';
import type {
  McHistoryItem,
  McLineageTarget,
  McHistorySearchHit,
  McLaunchChoices,
  McLaunchSettings,
  McPresetPreview,
  McPresetRow,
  McLifecycleOp,
  McLocalEndpoint,
  McProvider,
  McSettingOrigin,
  McSettingSource,
} from './protocol';

const PROVIDER_LABELS: Record<McProvider, string> = { codex: 'Codex', claude: 'Claude' };

/** Claude Codeにはarchiveの仕組みが無いので、閉じる操作だけに対応する。 */
export function supportsArchive(provider: McProvider): boolean {
  return provider === 'codex';
}

/**
 * providerを変えたときなどに、候補に無くなった値を外す。プリセットはproviderが違えば外す。
 */
export function normalizeLaunchSettings(
  provider: McProvider,
  settings: McLaunchSettings,
  choices: McLaunchChoices | undefined,
): McLaunchSettings {
  if (choices === undefined) {
    return settings;
  }
  const list = choices.providers[provider];
  const approval = list.approvals.some((a) => a.value === settings.approval)
    ? settings.approval
    : undefined;
  // 登録が一覧から消えていても選択を残す。黙って外すと、外部のモデルで起動してしまう（Issue #2422）
  if (settings.localEndpoint !== undefined) {
    return {
      approval,
      localEndpoint: settings.localEndpoint,
      localModel: settings.localModel,
    };
  }
  const preset = choices.presets.find((p) => p.name === settings.preset && p.provider === provider);
  const model = list.models.find((m) => m.slug === settings.model);
  const baseModel = list.models.find((m) => m.slug === (preset?.model || list.current.model));
  const efforts = (model ?? baseModel)?.efforts ?? list.efforts;
  return {
    preset: preset?.name,
    model: model?.slug,
    effort:
      settings.effort !== undefined && efforts.includes(settings.effort)
        ? settings.effort
        : undefined,
    approval,
    // プロファイルは一覧に無くなったIDを外す（Issue #2427）
    profile: profilesFor(choices, provider).some((p) => p.id === settings.profile)
      ? settings.profile
      : undefined,
  };
}

/** そのプロバイダーで選べるプロファイル（Issue #2427）。 */
function profilesFor(
  choices: McLaunchChoices,
  provider: McProvider,
): ReadonlyArray<{ id: string; name: string }> {
  return (provider === 'claude' ? choices.claudeProfiles : choices.codexProfiles) ?? [];
}

/** ローカルの推論先とモデルの選択欄（Issue #2422）。接続先の登録があるときだけ出す。 */
function LocalInferenceFields(props: {
  endpoints: readonly McLocalEndpoint[];
  provider: McProvider;
  value: McLaunchSettings;
  disabled: boolean;
  onChange: (next: McLaunchSettings) => void;
}): JSX.Element {
  const { endpoints, value } = props;
  const endpoint = endpoints.find((e) => e.id === value.localEndpoint);
  return (
    <>
      <label>
        推論先
        <select
          class="text-input"
          aria-label="推論先"
          value={value.localEndpoint ?? ''}
          disabled={props.disabled}
          onChange={(e) =>
            // 外部のモデル向けの選択は、ローカルの推論先では使わない
            props.onChange({
              approval: value.approval,
              localEndpoint: e.currentTarget.value || undefined,
            })
          }
        >
          <option value="">外部のモデル（{PROVIDER_LABELS[props.provider]}）</option>
          {endpoints.map((e) => (
            <option key={e.id} value={e.id}>
              ローカル: {e.label}
            </option>
          ))}
        </select>
      </label>
      {endpoint === undefined ? null : (
        <label>
          ローカルのモデル
          <select
            class="text-input"
            aria-label="ローカルのモデル"
            value={value.localModel ?? ''}
            disabled={props.disabled || endpoint.models.length === 0}
            onChange={(e) =>
              props.onChange({ ...value, localModel: e.currentTarget.value || undefined })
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
    </>
  );
}

/** ローカルの推論先を選んだときの注意書き。推論が動く場所は確かめられないため、断定しない。 */
function LocalInferenceNotice(props: {
  bridge: Bridge;
  endpoint: McLocalEndpoint;
  provider: McProvider;
  /** 開始ダイアログで選んでいるモデル。 */
  modelId: string | undefined;
}): JSX.Element {
  const { endpoint } = props;
  return (
    <div class="notice" data-local-inference-notice>
      <ModelMemoryLine model={endpoint.models.find((model) => model.id === props.modelId)} />
      <LocalModelFreshness endpoint={endpoint} />
      <LocalServerStatus
        key={`${endpoint.id} ${endpoint.baseUrl}`}
        bridge={props.bridge}
        endpoint={endpoint}
      />
      {endpoint.error === undefined ? (
        <ManageModelsButton bridge={props.bridge} endpointId={endpoint.id} />
      ) : null}
      {endpoint.error === undefined && endpoint.models.length === 0 ? (
        <p class="error">導入済みのモデルがありません。</p>
      ) : null}
      <p>
        会話は「{endpoint.label}」（{endpoint.baseUrl}）へ送ります。推論が動く場所（利用者の申告）:{' '}
        {endpoint.runsOn ?? '未登録'}。この端末のURLでも、別の機械へ転送していることがあります。
      </p>
      <p>
        WebFetchなどのツール、MCP、hook、pluginは外部へ通信することがあります。会話の内容を外部のモデルへ渡す機能（セカンドオピニオンなど）と、途中でのモデルの変更は使えません。
      </p>
      {props.provider === 'codex' ? (
        <p>
          Codex本体は、ローカルの会話でもchatgpt.comとgithub.comへ接続することがあります。何を送っているかは確かめていません。
        </p>
      ) : null}
    </div>
  );
}

/** 開始ダイアログのmodel・effort・承認方針・プリセットの選択欄。 */
export function LaunchSettingsFields(props: {
  bridge: Bridge;
  choices: McLaunchChoices | undefined;
  provider: McProvider;
  value: McLaunchSettings;
  disabled: boolean;
  /** プリセットを使わない画面（複数案の比較）で、選択欄を出さない。 */
  hidePresets?: boolean;
  onChange: (next: McLaunchSettings) => void;
  /** プリセットを選んだら、そのproviderへ切り替える。 */
  onProvider: (provider: McProvider) => void;
}): JSX.Element | null {
  const { choices, provider, value } = props;
  if (choices === undefined) {
    return null;
  }
  const list = choices.providers[provider];
  const preset = choices.presets.find((p) => p.name === value.preset);
  const model = list.models.find((m) => m.slug === value.model);
  const baseModel = list.models.find((m) => m.slug === (preset?.model || list.current.model));
  const efforts = (model ?? baseModel)?.efforts ?? list.efforts;
  // 「既定」が何になるかを見せる。プリセットを選んでいればその値、無ければ拡張機能の設定
  const base = {
    model: preset?.model || list.current.model,
    effort: preset?.effort || list.current.effort,
    approval: preset?.approval || list.current.approval,
  };
  const baseLabel = preset === undefined ? '設定のまま' : 'プリセット指定';
  const approvalLabel = (v: string): string =>
    list.approvals.find((a) => a.value === v)?.label ?? v;
  const set = (patch: McLaunchSettings): void => props.onChange({ ...value, ...patch });
  const localEndpoints = choices.localEndpoints ?? [];
  const isLocal = value.localEndpoint !== undefined;
  const localEndpoint = localEndpoints.find((e) => e.id === value.localEndpoint);

  return (
    <>
      <div class="launch-grid">
        {localEndpoints.length > 0 || isLocal ? (
          <LocalInferenceFields
            endpoints={localEndpoints}
            provider={provider}
            value={value}
            disabled={props.disabled}
            onChange={props.onChange}
          />
        ) : null}
        {isLocal ? null : (
          <>
            {props.hidePresets ? null : (
              <label>
                プリセット
                <select
                  class="text-input"
                  aria-label="プリセット"
                  value={value.preset ?? ''}
                  disabled={props.disabled}
                  onChange={(e) => {
                    const name = e.currentTarget.value;
                    const next = choices.presets.find((p) => p.name === name);
                    if (next !== undefined && next.provider !== provider) {
                      props.onProvider(next.provider);
                      props.onChange({ preset: next.name });
                    } else {
                      props.onChange(
                        normalizeLaunchSettings(
                          provider,
                          { ...value, preset: next?.name },
                          choices,
                        ),
                      );
                    }
                  }}
                >
                  <option value="">使わない</option>
                  {choices.presets.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.name}（{PROVIDER_LABELS[p.provider]}）
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              model
              <select
                class="text-input"
                aria-label="model"
                value={value.model ?? ''}
                disabled={props.disabled}
                onChange={(e) => {
                  const slug = e.currentTarget.value;
                  const next = list.models.find((m) => m.slug === slug);
                  const nextEfforts = (next ?? baseModel)?.efforts ?? list.efforts;
                  set({
                    model: next?.slug,
                    effort:
                      value.effort !== undefined && nextEfforts.includes(value.effort)
                        ? value.effort
                        : undefined,
                  });
                }}
              >
                <option value="">
                  {baseLabel}
                  {base.model === '' ? '' : `（${base.model}）`}
                </option>
                {list.models.map((m) => (
                  <option key={m.slug} value={m.slug}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              effort
              <select
                class="text-input"
                aria-label="effort"
                value={value.effort ?? ''}
                disabled={props.disabled || efforts.length === 0}
                onChange={(e) => set({ effort: e.currentTarget.value || undefined })}
              >
                <option value="">
                  {baseLabel}
                  {base.effort === '' ? '' : `（${base.effort}）`}
                </option>
                {efforts.map((effort) => (
                  <option key={effort} value={effort}>
                    {effort}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        <label>
          承認方針
          <select
            class="text-input"
            aria-label="承認方針"
            value={value.approval ?? ''}
            disabled={props.disabled}
            onChange={(e) => set({ approval: e.currentTarget.value || undefined })}
          >
            <option value="">
              {baseLabel}
              {base.approval === '' ? '' : `（${approvalLabel(base.approval)}）`}
            </option>
            {list.approvals.map((a) => (
              <option key={a.value} value={a.value}>
                {a.label}
              </option>
            ))}
          </select>
        </label>
        {!isLocal && profilesFor(choices, provider).length > 0 ? (
          <label>
            プロファイル
            <select
              class="text-input"
              aria-label="プロファイル"
              value={value.profile ?? ''}
              disabled={props.disabled}
              onChange={(e) => set({ profile: e.currentTarget.value || undefined })}
            >
              <option value="">既定のアカウント</option>
              {profilesFor(choices, provider).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </div>
      {isLocal && localEndpoint !== undefined ? (
        <LocalInferenceNotice
          bridge={props.bridge}
          endpoint={localEndpoint}
          provider={provider}
          modelId={value.localModel}
        />
      ) : null}
    </>
  );
}

/** 複数選択（`x`）したセッションへまとめて行う操作の帯。 */
export function MarkBar(props: {
  count: number;
  /** ブラウザー版では削除を出さない（許可表で拒否される。Issue #2518）。 */
  hideDelete?: boolean;
  onOp: (op: McLifecycleOp) => void;
  onClear: () => void;
}): JSX.Element | null {
  if (props.count === 0) {
    return null;
  }
  return (
    <div class="mark-bar" role="group" aria-label="選択したセッションの操作">
      <span>{String(props.count)}件を選択中</span>
      <button
        type="button"
        class="btn"
        onClick={() => props.onOp('close')}
        title="閉じる（c）"
        data-key-label="c"
      >
        閉じる
      </button>
      <button
        type="button"
        class="btn"
        onClick={() => props.onOp('archive')}
        title="archive（e）"
        data-key-label="e"
      >
        archive
      </button>
      {props.hideDelete === true ? null : (
        <button
          type="button"
          class="btn"
          onClick={() => props.onOp('delete')}
          title="削除（Shift+D）"
          data-key-label="Shift+D"
        >
          削除
        </button>
      )}
      <button
        type="button"
        class="btn"
        onClick={props.onClear}
        title="選択を外す（Esc）"
        data-key-label="Esc"
      >
        選択を外す
      </button>
    </div>
  );
}

/** セッションの詳細に出す閉じる・archive・削除のボタン。 */
export function LifecycleButtons(props: {
  provider: McProvider;
  marked: boolean;
  /** ブラウザー版では削除を出さない（許可表で拒否される。Issue #2518）。 */
  hideDelete?: boolean;
  onOp: (op: McLifecycleOp) => void;
  onToggleMark: () => void;
}): JSX.Element {
  const archivable = supportsArchive(props.provider);
  const reason = archivable ? undefined : 'Claude Codeのセッションはarchive・削除できません';
  return (
    <div class="actions">
      <button
        type="button"
        class="btn"
        onClick={props.onToggleMark}
        title="複数選択（x）"
        data-key-label="x"
      >
        {props.marked ? '選択を外す' : '選択に加える'}
      </button>
      <button
        type="button"
        class="btn"
        onClick={() => props.onOp('close')}
        title="閉じる（c）"
        data-key-label="c"
      >
        {LIFECYCLE_LABELS.close}
      </button>
      <button
        type="button"
        class="btn"
        disabled={!archivable}
        onClick={() => props.onOp('archive')}
        title={reason ?? 'archive（e）。履歴から開き直せます'}
        data-key-label="e"
      >
        {LIFECYCLE_LABELS.archive}
      </button>
      {props.hideDelete === true ? null : (
        <button
          type="button"
          class="btn"
          disabled={!archivable}
          onClick={() => props.onOp('delete')}
          title={reason ?? '削除（Shift+D）。元に戻せません'}
          data-key-label="Shift+D"
        >
          {LIFECYCLE_LABELS.delete}
        </button>
      )}
    </div>
  );
}

/** 一度に描く履歴の上限。多いときは絞り込んでもらう。 */
const HISTORY_SHOWN_MAX = 200;

type HistoryState =
  | { status: 'loading' }
  | { status: 'ok'; items: McHistoryItem[]; omitted: number }
  | { status: 'error'; error: string };

function formatDate(ms: number): string {
  return ms > 0 ? new Date(ms).toLocaleString('ja-JP') : '日時不明';
}

/** 見出しと違うときだけ、依頼文の行を出す。 */
function historyPromptLine(item: McHistoryItem): string | undefined {
  const prompt = item.firstPrompt ?? item.handoffRequest;
  return prompt === undefined || prompt === item.title ? undefined : prompt;
}

/**
 * 履歴（archive済みを含む）の検索と再開（Issue #2149の3）。↑ / ↓で選び、Enterで開き直す。
 * Escは`App`のキー処理が受け持つ。
 *
 * 見出し・最初の依頼文・handoffに残った依頼文で、会話記録が消えたセッションも含めて全期間を
 * 探せる（Issue #2178）。会話記録が消えたセッションはEnterでhandoff台帳を開く。
 */
export function HistoryDialog(props: {
  bridge: Bridge;
  /** 開いたときの検索語（handoff台帳から「履歴でセッションを探す」で来たとき）。 */
  initialQuery?: string | undefined;
  /** 履歴を読み終えたら開く年表（会話画面の帯から来たとき。Issue #2742）。 */
  initialLineage?: McLineageTarget | undefined;
  onClose: () => void;
  /** 開き直した。`query`は開いたときの検索語（詳細ペインの会話内検索へ引き継ぐ）。 */
  onOpened: (message: string, item: McHistoryItem, query: string) => void;
  /** このセッションのhandoffを台帳で見る。 */
  onShowHandoffs: (sessionId: string) => void;
}): JSX.Element {
  const { bridge } = props;
  const [state, setState] = useState<HistoryState>({ status: 'loading' });
  const [filter, setFilter] = useState<McHistoryFilter>({
    ...EMPTY_HISTORY_FILTER,
    query: props.initialQuery ?? '',
  });
  const [cursor, setCursor] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const queryRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    void bridge.history().then((result) => {
      setState(
        result.ok
          ? { status: 'ok', items: result.history ?? [], omitted: result.historyOmitted ?? 0 }
          : { status: 'error', error: result.error ?? '履歴を取り寄せられませんでした' },
      );
    });
    queryRef.current?.focus();
  }, [bridge]);

  const items = state.status === 'ok' ? state.items : [];
  const repos = useMemo(() => historyRepos(items), [items]);
  // 本文も検索する（Issue #2397）。一致の抜粋だけを受け取り、本文は持たない
  const [bodyScope, setBodyScope] = useState(false);
  const { search: bodySearch, more: searchMore } = useHistoryBodySearch(
    bridge,
    bodyScope,
    filter.query,
    items,
  );
  // 会話のグループ（Issue #2398）。選んだ行の参照と、絞り込みに使うグループ
  const { checked, toggleChecked, clearChecked, group, setGroup } = useGroupSelection();
  const matched = useMemo(() => {
    const filtered = bodyScope
      ? filterHistoryWithBody(items, filter, bodySearch.hits)
      : filterHistory(items, filter);
    // グループで絞るときは、ほかの絞り込みに一致したものをグループの順に並べる
    return group === undefined ? filtered : orderByGroup(group, filtered);
  }, [items, filter, bodyScope, bodySearch.hits, group]);
  const shown = matched.slice(0, HISTORY_SHOWN_MAX);
  const index = Math.min(cursor, Math.max(shown.length - 1, 0));
  // 系列の年表（Issue #2742）。年表で選んだ会話へ一覧の選択を移す
  const lineage = useLineageNav();
  useEffect(() => {
    // 開いたときに1回だけ。CLIが残した分岐元は履歴の一覧から引くため、一覧が届いてから開く
    if (props.initialLineage === undefined || state.status !== 'ok') return;
    lineage.open(props.initialLineage.ref, props.initialLineage.focus);
  }, [state.status]);
  // `widened`: 絞り込みを外した後か（外しても見つからなければ諦める）
  const [focus, setFocus] = useState<{ ref: string; widened: boolean } | undefined>(undefined);
  useEffect(() => {
    if (focus === undefined) return;
    const at = shown.findIndex((item) => historyRef(item) === focus.ref);
    if (at >= 0) {
      setCursor(at);
      setFocus(undefined);
      return;
    }
    const item = items.find((row) => historyRef(row) === focus.ref);
    if (focus.widened || item === undefined) {
      setFocus(undefined);
      setError('選んだ会話を一覧に出せませんでした');
      return;
    }
    // 今の絞り込みでは見えない。絞り込みを外し、会話IDで探す
    setGroup(undefined);
    setBodyScope(false);
    setFilter({ ...EMPTY_HISTORY_FILTER, query: item.threadId });
    setFocus({ ref: focus.ref, widened: true });
    // `shown`は`matched`から毎回作り直すため、`matched`で見る
  }, [focus, matched]);

  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-history="${String(index)}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  const update = (patch: Partial<McHistoryFilter>): void => {
    setFilter((prev) => ({ ...prev, ...patch }));
    setCursor(0);
  };
  const selected = shown[index];
  const [preview, setPreview] = useState<{ item: McHistoryItem; text: string }>();
  const open = (item: McHistoryItem | undefined, resume = false): void => {
    if (item === undefined || busy) {
      return;
    }
    // 会話記録が消えたセッションは開き直せない。残っているhandoffを詳細として見せる
    if (item.transcriptMissing === true && item.opening?.status !== 'running') {
      if ((item.handoffCount ?? 0) > 0) {
        props.onShowHandoffs(item.threadId);
      } else {
        setError('会話記録が残っておらず、handoffもありません');
      }
      return;
    }
    setBusy(true);
    setError(undefined);
    setPreview(undefined);
    if (item.opening) {
      const mode = resume ? 'resume' : item.opening.status === 'running' ? 'terminal' : 'history';
      void bridge.openSession(item.opening, item.threadId, mode).then(({ opened, error }) => {
        setBusy(false);
        if (!opened || opened.kind === 'unknown') {
          setError(error ?? opened?.error ?? '状態不明です。履歴を開き直してください。');
        } else if (opened.kind === 'history') {
          if (mode === 'terminal') {
            setState((prev) =>
              prev.status === 'ok'
                ? {
                    ...prev,
                    items: prev.items.map((row) =>
                      row === item && row.opening
                        ? { ...row, opening: { ...row.opening, status: opened.status } }
                        : row,
                    ),
                  }
                : prev,
            );
          }
          const notice = mode === 'terminal' ? '端末を確認できないため履歴を表示します。\n' : '';
          setPreview({ item, text: notice + (opened.text || emptyHistoryText(item)) });
        } else {
          props.onOpened('「' + item.title + '」を開きました', item, filter.query.trim());
        }
      });
      return;
    }
    if (item.provider === 'antigravity') {
      setBusy(false);
      setError('状態不明です。履歴を開き直してください。');
      return;
    }
    void bridge.historyOpen(item.provider, item.threadId).then((result) => {
      setBusy(false);
      if (!result.ok) {
        setError(result.error ?? '開けませんでした');
        return;
      }
      props.onOpened(`「${item.title}」を開きました`, item, filter.query.trim());
    });
  };

  const { root: treeRoot, back: backRoot } = lineage;
  useEffect(() => {
    // 年表のボタンごとフォーカスが消えるので、開いたときと同じ検索欄へ戻す（矢印とEnterが効く）
    if (backRoot !== undefined) queryRef.current?.focus();
  }, [backRoot]);
  const onKeyDown = (e: KeyboardEvent): void => {
    // 年表を出している間、一覧は隠れている。年表のボタンは標準の操作に任せる
    if (treeRoot !== undefined) return;
    const target = e.target;
    // 日付欄・選択欄の矢印は値を変える標準の操作に任せる
    const ownsArrows =
      target instanceof HTMLSelectElement ||
      (target instanceof HTMLInputElement && target.type === 'date');
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !ownsArrows) {
      e.preventDefault();
      setCursor((c) => {
        const current = Math.min(c, Math.max(shown.length - 1, 0));
        return e.key === 'ArrowDown'
          ? Math.min(current + 1, Math.max(shown.length - 1, 0))
          : Math.max(current - 1, 0);
      });
      return;
    }
    if (
      e.key === 'Enter' &&
      !e.isComposing &&
      !(target instanceof HTMLButtonElement) &&
      !(target instanceof HTMLSelectElement)
    ) {
      e.preventDefault();
      open(shown[index]);
    }
  };

  return (
    <div class="help" role="dialog" aria-label="履歴" onKeyDown={onKeyDown}>
      <div
        class={treeRoot === undefined ? 'help-box history-box' : 'help-box history-box lineage-box'}
        style={{ maxHeight: '90vh', overflowY: 'auto' }}
      >
        <h2>
          {treeRoot === undefined
            ? '履歴（archive済み・会話記録が消えたものを含む）'
            : '会話の系列'}
        </h2>
        {/* 年表の間は、一覧にしか効かない部品を隠す（Issue #2810）。入力した内容は残す */}
        <div class="history-filter" hidden={treeRoot !== undefined}>
          <input
            ref={queryRef}
            class="text-input"
            type="search"
            placeholder={
              bodyScope
                ? '見出しと会話の本文（応答・コード）で検索（全期間）'
                : '見出し・依頼文・repo名・セッションIDで検索（全期間）'
            }
            aria-label="見出し・依頼文・repo名・セッションIDで検索"
            value={filter.query}
            onInput={(e) => update({ query: e.currentTarget.value })}
          />
          <label class="history-scope">
            <input
              type="checkbox"
              checked={bodyScope}
              onChange={(e) => {
                setBodyScope(e.currentTarget.checked);
                setCursor(0);
              }}
            />
            本文も検索
          </label>
          <select
            class="text-input"
            aria-label="repoで絞る"
            value={filter.repoKey}
            onChange={(e) => update({ repoKey: e.currentTarget.value })}
          >
            <option value="">すべてのrepo</option>
            {repos.map((repo) => (
              <option key={repo.key} value={repo.key}>
                {repo.label}
              </option>
            ))}
          </select>
          <input
            class="text-input"
            type="date"
            aria-label="この日から"
            value={filter.from}
            onInput={(e) => update({ from: e.currentTarget.value })}
          />
          <input
            class="text-input"
            type="date"
            aria-label="この日まで"
            value={filter.to}
            onInput={(e) => update({ to: e.currentTarget.value })}
          />
        </div>
        {state.status === 'ok' ? (
          <div hidden={treeRoot !== undefined}>
            <HistoryGroups
              bridge={bridge}
              items={items}
              omitted={state.omitted}
              checked={checked}
              onClearChecked={clearChecked}
              groupId={group?.id ?? ''}
              onGroupChange={(next) => {
                setGroup(next);
                setCursor(0);
              }}
            />
          </div>
        ) : null}
        {state.status === 'loading' ? <p class="notice">履歴を取り寄せ中…</p> : null}
        {state.status === 'error' ? <p class="error">{state.error}</p> : null}
        {treeRoot === undefined &&
        bodyScope &&
        state.status === 'ok' &&
        filter.query.trim() !== '' ? (
          <HistoryBodySearchStatus
            search={bodySearch}
            shortQuery={filter.query.trim().length < HISTORY_BODY_QUERY_MIN}
            onMore={searchMore}
          />
        ) : null}
        {treeRoot === undefined &&
        state.status === 'ok' &&
        matched.length === 0 &&
        !(bodyScope && bodySearch.running) ? (
          <p class="empty">一致する履歴はありません。</p>
        ) : null}
        {treeRoot === undefined ? null : (
          <LineageTimelineView
            key={treeRoot}
            bridge={bridge}
            root={treeRoot}
            chat={props.initialLineage?.ref}
            focus={lineage.focus}
            items={items}
            omitted={state.status === 'ok' ? state.omitted : 0}
            saved={lineage.saved(treeRoot)}
            onSelect={(ref, view) => {
              lineage.leave(treeRoot, view);
              setError(undefined);
              setFocus({ ref, widened: false });
            }}
            onOpen={(item, view) => {
              lineage.leave(treeRoot, view);
              // 履歴の本文は、一覧で選んでいる会話の分だけ出る
              setFocus({ ref: historyRef(item), widened: false });
              open(item);
            }}
            onError={setError}
            onClose={(view) => lineage.leave(treeRoot, view)}
          />
        )}
        {treeRoot === undefined && backRoot !== undefined ? (
          <div class="history-tree-bar">
            <button type="button" class="btn" onClick={() => lineage.open(backRoot)}>
              系列へ戻る
            </button>
          </div>
        ) : null}
        <div
          class="history-list"
          ref={listRef}
          role="listbox"
          aria-label="履歴の一覧"
          hidden={treeRoot !== undefined}
        >
          {shown.map((item, i) => (
            <div
              key={item.opening?.generation ?? historyRef(item)}
              data-history={String(i)}
              class={i === index ? 'row selected' : 'row'}
              role="option"
              aria-selected={i === index}
              onClick={() => setCursor(i)}
              onDblClick={() => open(item)}
            >
              <input
                type="checkbox"
                class="row-check"
                aria-label={`「${item.title}」を選ぶ`}
                checked={checked.includes(historyRef(item))}
                onClick={(e) => e.stopPropagation()}
                onDblClick={(e) => e.stopPropagation()}
                onChange={(e) => toggleChecked(historyRef(item), e.currentTarget.checked)}
              />
              {item.provider === 'antigravity' ? (
                <span>Antigravity</span>
              ) : (
                <ProviderIcon provider={item.provider} />
              )}
              <span class="row-title">{item.title}</span>
              <span class="row-meta">{formatDate(item.updatedAt)}</span>
              <button
                type="button"
                class="btn row-lineage"
                aria-label={`「${item.title}」の系列をたどる`}
                title="親子・分岐の系列をたどる"
                onClick={(e) => {
                  e.stopPropagation();
                  setCursor(i);
                  lineage.open(historyRef(item));
                }}
                onDblClick={(e) => e.stopPropagation()}
              >
                系列
              </button>
              <span class="row-sub" title={item.cwdFull}>
                {item.repoLabel}
                {item.opening &&
                  ' · ' +
                    { running: '稼働中', ended: '終了済み', unknown: '状態不明' }[
                      item.opening.status
                    ]}
                {item.archived ? ' · archive済み' : ''}
                {item.transcriptMissing === true ? ' · 会話記録なし' : ''}
                {(item.handoffCount ?? 0) > 0 ? ` · handoff ${String(item.handoffCount)}件` : ''}
              </span>
              {historyPromptLine(item) === undefined ? null : (
                <span class="row-sub prompt">{historyPromptLine(item)}</span>
              )}
              {bodyHitLine(bodyScope, bodySearch.hits, item)}
            </div>
          ))}
        </div>
        {treeRoot === undefined &&
          preview &&
          preview.item.opening?.generation === selected?.opening?.generation && (
            <HistoryPreview
              text={preview.text}
              query={bodyScope ? filter.query : ''}
              hit={
                bodyScope && preview.item.opening
                  ? bodySearch.hits.get(preview.item.opening.generation)
                  : undefined
              }
            />
          )}
        {treeRoot === undefined && matched.length > shown.length ? (
          <p class="notice">
            ほか{String(matched.length - shown.length)}件あります。絞り込んでください。
          </p>
        ) : null}
        {treeRoot === undefined && state.status === 'ok' && state.omitted > 0 ? (
          <p class="notice">
            件数が多いため、古い{String(state.omitted)}
            件のセッションは履歴に載せていません。handoffの本文はhandoff台帳（l）で探せます。
          </p>
        ) : null}
        {error === undefined ? null : (
          <p class="error" role="alert">
            {error}
          </p>
        )}
        <div class="actions">
          {/* 一覧の選択行に効くボタン。年表では、見ている会話と違う会話を開いてしまう */}
          {treeRoot === undefined ? (
            <>
              <button
                type="button"
                class="btn primary"
                disabled={busy || shown[index] === undefined}
                onClick={() => open(shown[index])}
              >
                {busy
                  ? '開いています…'
                  : selected?.opening?.status === 'running'
                    ? '復帰（Enter）'
                    : selected?.transcriptMissing === true
                      ? 'handoffを見る（Enter）'
                      : selected?.opening
                        ? '履歴を開く（Enter）'
                        : '再開（Enter）'}
              </button>
              {selected?.opening?.resumable && !selected.transcriptMissing && (
                <button
                  type="button"
                  class="btn"
                  disabled={busy}
                  onClick={() => open(selected, true)}
                >
                  再開
                </button>
              )}
              <button
                type="button"
                class="btn"
                disabled={(shown[index]?.handoffCount ?? 0) === 0}
                onClick={() => {
                  const item = shown[index];
                  if (item !== undefined) {
                    props.onShowHandoffs(item.threadId);
                  }
                }}
              >
                handoffを見る
              </button>
            </>
          ) : null}
          <button type="button" class="btn" disabled={busy} onClick={props.onClose}>
            {treeRoot === undefined ? '閉じる（Esc）' : '閉じる'}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 採用された層の表示名。どの層も採用されていなければ`undefined`。 */
export function winnerLabel(row: McPresetRow): string | undefined {
  return row.sources?.find((source) => source.state === 'winner')?.label;
}

/**
 * 起動値の確認（F076）と採用経路（Issue #2405）。`moved`は前回の確認から採用元だけが変わった
 * 行（キー → 前の採用元）。確認中は画面ごと外れるので、前回の値は呼び出し側が持つ。
 */
export function PresetPreview({
  preview,
  moved,
  onOpenSource,
}: {
  preview: McPresetPreview;
  moved?: ReadonlyMap<string, string | undefined> | undefined;
  onOpenSource?: ((key: McPresetRow['key'], origin: McSettingOrigin) => void) | undefined;
}): JSX.Element {
  const changed = preview.rows.filter((row) => row.reason);
  const unchanged = preview.rows.filter((row) => !row.reason);
  const origin = (row: McPresetRow): JSX.Element | null => {
    const winner = winnerLabel(row);
    return (
      <>
        {winner !== undefined && <span> 採用元: {winner}</span>}
        {moved?.has(row.key) && (
          <span role="status">（採用元が変わりました。前: {moved.get(row.key) ?? 'なし'}）</span>
        )}
      </>
    );
  };
  return (
    <section aria-label="起動値の確認" aria-live="polite" style={{ overflowWrap: 'anywhere' }}>
      <strong>起動値の確認</strong>
      {changed.map((row) => (
        <div key={row.key}>
          {row.key}：{row.requested || '未指定'} → {row.effective || 'CLIの設定'}（{row.reason}、
          {row.source}）{origin(row)}
          <SettingSources<McSettingSource>
            sources={row.sources}
            name={`${row.key}の採用経路（優先順位の高い順）`}
            onOpen={onOpenSource && ((origin) => onOpenSource(row.key, origin))}
          />
        </div>
      ))}
      {unchanged.length > 0 && (
        <details key={preview.revision} open={(moved?.size ?? 0) > 0 || undefined}>
          <summary>変更なし（{unchanged.length}件）</summary>
          {unchanged.map((row) => (
            <div key={row.key}>
              {row.key}：{row.effective || '指定なし'}（{row.source}）{origin(row)}
              <SettingSources<McSettingSource>
                sources={row.sources}
                name={`${row.key}の採用経路（優先順位の高い順）`}
                onOpen={onOpenSource && ((origin) => onOpenSource(row.key, origin))}
              />
            </div>
          ))}
        </details>
      )}
    </section>
  );
}

/** 本文で一致した行の抜粋（Issue #2397）。外部由来の文なので文字列として描くだけにする。 */
function bodyHitLine(
  bodyScope: boolean,
  hits: ReadonlyMap<number, McHistorySearchHit>,
  item: McHistoryItem,
): JSX.Element | null {
  const hit = bodyScope && item.opening ? hits.get(item.opening.generation) : undefined;
  if (hit === undefined) return null;
  return (
    <span class="row-sub prompt" title={hit.beyondPreview ? '直近の発話より前で一致' : undefined}>
      本文{hit.count >= 99 ? '99+' : String(hit.count)}件: {hit.excerpt}
    </span>
  );
}
