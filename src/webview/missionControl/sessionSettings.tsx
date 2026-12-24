import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import { AutoModelRow } from './autoModelRow';
import type { Bridge, ControlResult } from './bridge';
import { BROWSER_UNAVAILABLE_REASON } from './browserLimits';
import { CapabilitiesSection } from './capabilitiesSection';
import { ConversationModelStatus } from './localModels';
import type {
  McApprovalLevel,
  McAutoModelRequest,
  McSession,
  McSessionCompaction,
  McSessionRoot,
  McSessionSettings,
  McSettingChangeAction,
} from './protocol';

/** 承認レベルの表示名（`src/provider/approvalLevel.ts`の`APPROVAL_LEVEL_LABELS`と同じ語）。 */
const APPROVAL_LABELS: Record<McApprovalLevel, string> = {
  ask: '全確認',
  auto: '自動判定',
  full: '全承認',
};
const APPROVAL_LEVELS: readonly McApprovalLevel[] = ['ask', 'auto', 'full'];

/** 承認レベルの変更が効く範囲の説明（Issue #2159）。 */
const SCOPE_LABELS: Record<McSessionSettings['approvalScope'], string> = {
  session: 'このセッションだけ',
  global: 'Codex全体の設定（タスク設定の無いCodexセッションすべての次のターンに効く）',
  task: 'タスクの設定で固定（変えられない）',
};

/** plan / fast modeの切り替えは通知で状態が変わるため、少し待ってから読み直す。 */
const REFETCH_AFTER_MS = 1_500;

function isApprovalLevel(value: string): value is McApprovalLevel {
  return (APPROVAL_LEVELS as readonly string[]).includes(value);
}

function labelOfModel(settings: McSessionSettings, slug: string): string {
  return settings.models.find((m) => m.slug === slug)?.label ?? (slug === '' ? '既定' : slug);
}

/**
 * 詳細ペインの設定欄（Issue #2159）。選んでいるセッションの今のmodel・effort・承認レベル・
 * plan / fast modeを出し、変える。model・effort・承認レベルは選んでから「変更する」
 * （Ctrl+Enter）でまとめて送る。↑ / ↓で選ぶたびに送らないため。
 */
export function SessionSettingsPanel(props: {
  session: McSession;
  bridge: Bridge;
  onToast: (message: string) => void;
}): JSX.Element {
  const { session, bridge } = props;
  const [settings, setSettings] = useState<McSessionSettings | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [approval, setApproval] = useState('');
  const [reload, setReload] = useState(0);
  // 読み直しで選択欄を上書きするかの判断に使う、直前に受け取った設定とそのセッション
  const adopted = useRef<{ key: string; settings: McSessionSettings } | undefined>(undefined);

  /**
   * 受け取った設定を出す。同じセッションの読み直しでは、人が選び替えて未送信の欄は残し、
   * 選び替えていない欄だけ新しい値へ合わせる。
   */
  const adopt = (next: McSessionSettings): void => {
    const previous = adopted.current?.key === session.key ? adopted.current.settings : undefined;
    adopted.current = { key: session.key, settings: next };
    setSettings(next);
    if (previous === undefined) {
      setModel(next.model);
      setEffort(next.effort);
      setApproval(next.approvalLevel);
      return;
    }
    setModel((current) => (current === previous.model ? next.model : current));
    setEffort((current) => (current === previous.effort ? next.effort : current));
    setApproval((current) => (current === previous.approvalLevel ? next.approvalLevel : current));
  };

  // 別のセッションへ移ったら、前のセッションの設定を出したまま操作させない
  useEffect(() => {
    if (adopted.current !== undefined && adopted.current.key !== session.key) {
      adopted.current = undefined;
      setSettings(undefined);
      setError(undefined);
    }
  }, [session.key]);

  useEffect(() => {
    let stopped = false;
    void bridge.request(session, { action: 'sessionSettings' }).then((result) => {
      if (stopped) {
        return;
      }
      if (result.ok && result.settings !== undefined) {
        adopt(result.settings);
        setError(undefined);
      } else if (adopted.current?.key !== session.key) {
        setSettings(undefined);
        setError(result.error ?? '設定を取り寄せられませんでした');
      }
    });
    return () => {
      stopped = true;
    };
    // セッションが変わったとき・変更の後・セッションの動き（ターンの開始と終わり、modelの表示）が
    // 変わったときに読み直す。Claudeの承認レベルやplan / fast modeはCLIの通知で確定し、
    // タブ側で変えた値もここへは届かないため、取り寄せ直さないと古い値を出し続ける。
    // 自動選択の履歴は、これらが変わらないまま増えることがある（Issue #2761）
  }, [
    bridge,
    session.key,
    reload,
    session.activity,
    session.activitySince,
    session.model,
    session.autoModelAt,
  ]);

  if (settings === undefined) {
    return (
      <div class="session-settings">
        <h3>設定</h3>
        {error === undefined ? <p class="notice">読み込み中…</p> : <p class="error">{error}</p>}
      </div>
    );
  }

  const send = async (change: McSettingChangeAction): Promise<ControlResult> => {
    const result = await bridge.request(session, change);
    if (result.settings !== undefined) {
      adopt(result.settings);
    }
    return result;
  };

  const apply = async (): Promise<void> => {
    if (busy) {
      return;
    }
    // 先にmodelを変える。effortは変更後のmodelで選べる値かを受信側が確かめる
    const changes: McSettingChangeAction[] = [];
    if (model !== settings.model) {
      changes.push({ action: 'changeSetting', setting: 'model', value: model });
    }
    if (effort !== settings.effort) {
      changes.push({ action: 'changeSetting', setting: 'effort', value: effort });
    }
    if (approval !== settings.approvalLevel && isApprovalLevel(approval)) {
      changes.push({ action: 'changeSetting', setting: 'approvalLevel', value: approval });
    }
    if (changes.length === 0) {
      props.onToast('変わった設定はありません');
      return;
    }
    setBusy(true);
    setError(undefined);
    // Claudeの承認レベルは、CLIが新しい値を通知するまで応答に前の値が載る。少し待って読み直す
    const refetchLater = (): void => {
      setTimeout(() => setReload((n) => n + 1), REFETCH_AFTER_MS);
    };
    for (const change of changes) {
      const result = await send(change);
      if (!result.ok) {
        // 確認を取り消した「全承認」を欄に残すと、効いていない値が今の設定に見える（Issue #2797）
        if (change.setting === 'approvalLevel' && result.settings !== undefined) {
          setApproval(result.settings.approvalLevel);
        }
        setError(result.error ?? '設定を変えられませんでした');
        setBusy(false);
        refetchLater();
        return;
      }
    }
    setBusy(false);
    props.onToast('設定を変えました。次のターンから効きます');
    refetchLater();
  };

  const toggle = async (setting: 'planMode' | 'fastMode', value: boolean): Promise<void> => {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(undefined);
    const result = await send({ action: 'changeSetting', setting, value });
    setBusy(false);
    if (!result.ok) {
      setError(result.error ?? '切り替えられませんでした');
      return;
    }
    props.onToast(`${setting === 'planMode' ? 'Plan mode' : 'Fast mode'}の切り替えを送りました`);
    // 状態はCLIの通知で変わる。少し待ってから読み直す
    setTimeout(() => setReload((n) => n + 1), REFETCH_AFTER_MS);
  };

  const changeCompactThreshold = async (value: number | null): Promise<void> => {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(undefined);
    const result = await send({ action: 'changeSetting', setting: 'compactThreshold', value });
    setBusy(false);
    if (!result.ok) {
      setError(result.error ?? '自動圧縮のしきい値を変えられませんでした');
      return;
    }
    props.onToast(
      value === null
        ? '自動圧縮をCLIの既定に戻しました'
        : `自動圧縮のしきい値を${value}%にしました。次のターンの後から効きます`,
    );
  };

  const changeRoots = async (roots: McSessionRoot[]): Promise<void> => {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(undefined);
    const result = await send({ action: 'changeSetting', setting: 'roots', value: roots });
    setBusy(false);
    if (!result.ok) {
      setError(result.error ?? 'リポジトリを変えられませんでした');
      return;
    }
    props.onToast('追加するリポジトリを変えました。次の送信から効きます');
  };

  const changeAutoModel = async (value: McAutoModelRequest | null): Promise<void> => {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(undefined);
    const result = await send({ action: 'changeSetting', setting: 'autoModel', value });
    setBusy(false);
    if (!result.ok) {
      setError(result.error ?? 'モデルの自動選択を変えられませんでした');
      return;
    }
    props.onToast(
      value === null
        ? 'モデルの自動選択を解除しました'
        : 'モデルの自動選択を有効にしました。次の送信から効きます',
    );
  };

  const disabled = busy || !settings.editable;
  // ローカルの会話のモデルは起動時に決まる（Issue #2422）
  const modelLocked = disabled || settings.localInference !== undefined;
  const efforts = settings.models.find((m) => m.slug === model)?.efforts ?? [];
  // 承認レベルの変更はブラウザーからは許可していない（Issue #2517の許可表。#2518で無効表示）
  const approvalBrowserLocked = bridge.browser === true;
  const approvalLocked = disabled || settings.approvalScope === 'task' || approvalBrowserLocked;
  const summary = [
    `model: ${labelOfModel(settings, settings.model)}`,
    `effort: ${settings.effort === '' ? '既定' : settings.effort}`,
    `承認: ${isApprovalLevel(settings.approvalLevel) ? APPROVAL_LABELS[settings.approvalLevel] : 'カスタム'}（${SCOPE_LABELS[settings.approvalScope]}）`,
    `plan: ${settings.planMode ? 'ON' : 'OFF'}`,
    ...(settings.fastMode === undefined ? [] : [`fast: ${settings.fastMode ? 'ON' : 'OFF'}`]),
  ];
  return (
    <div class="session-settings" data-submit-scope>
      <h3>設定</h3>
      <p class="notice" data-settings-summary>
        {summary.join(' · ')}
      </p>
      {settings.editable ? null : (
        <p class="notice">入力欄を閉じたタブのため、設定は見るだけです。</p>
      )}
      <div class="launch-row">
        <select
          aria-label="model"
          data-settings-first
          value={model}
          disabled={modelLocked}
          onChange={(e) => {
            const slug = e.currentTarget.value;
            setModel(slug);
            const allowed = settings.models.find((m) => m.slug === slug)?.efforts ?? [];
            if (effort !== '' && !allowed.includes(effort)) {
              setEffort('');
            }
          }}
        >
          {settings.models.map((m) => (
            <option key={m.slug} value={m.slug}>
              {m.label}
            </option>
          ))}
        </select>
        <select
          aria-label="effort"
          value={effort}
          disabled={modelLocked || efforts.length === 0}
          onChange={(e) => setEffort(e.currentTarget.value)}
        >
          <option value="">既定</option>
          {efforts.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
        <select
          aria-label={`承認レベル（${SCOPE_LABELS[settings.approvalScope]}）`}
          value={approval}
          disabled={approvalLocked}
          title={approvalBrowserLocked ? BROWSER_UNAVAILABLE_REASON : undefined}
          onChange={(e) => setApproval(e.currentTarget.value)}
        >
          {isApprovalLevel(settings.approvalLevel) ? null : <option value="">カスタム</option>}
          {APPROVAL_LEVELS.map((level) => (
            <option key={level} value={level}>
              {APPROVAL_LABELS[level]}
            </option>
          ))}
        </select>
        <button
          type="button"
          class="btn primary"
          disabled={disabled}
          onClick={() => void apply()}
          data-submit
        >
          設定を変更する
        </button>
      </div>
      {settings.approvalScope === 'global' ? (
        <p class="notice">承認レベルはCodex全体の設定です。ほかのCodexセッションにも効きます。</p>
      ) : null}
      <div class="actions">
        <button
          type="button"
          class="btn"
          data-settings-plan
          disabled={disabled}
          onClick={() => void toggle('planMode', !settings.planMode)}
        >
          {settings.planMode ? 'Plan modeを抜ける' : 'Plan modeに入る'}
        </button>
        {settings.fastMode === undefined ? null : (
          <button
            type="button"
            class="btn"
            data-settings-fast
            disabled={disabled}
            onClick={() => void toggle('fastMode', settings.fastMode !== true)}
          >
            {settings.fastMode ? 'Fast modeをOFFにする' : 'Fast modeをONにする'}
          </button>
        )}
      </div>
      {settings.compaction === undefined ? null : (
        <CompactionRow
          key={session.key}
          compaction={settings.compaction}
          disabled={disabled}
          onChange={(value) => void changeCompactThreshold(value)}
        />
      )}
      {settings.autoModel === undefined ? null : (
        <AutoModelRow
          key={session.key}
          autoModel={settings.autoModel}
          models={settings.models}
          disabled={disabled}
          onChange={(value) => void changeAutoModel(value)}
        />
      )}
      {settings.localInference === undefined ? null : (
        <p class="muted" data-settings-local-inference>
          ローカルの推論先: {settings.localInference}。途中でmodelとeffortは変えられません
        </p>
      )}
      {settings.localModel === undefined ? null : (
        <ConversationModelStatus
          key={`${session.key} ${settings.localModel.endpointId}`}
          bridge={bridge}
          model={settings.localModel}
        />
      )}
      {settings.profile === undefined ? null : (
        <p class="muted" data-settings-profile>
          プロファイル: {settings.profile}
        </p>
      )}
      {settings.roots === undefined ? null : (
        <RootsRow
          key={session.key}
          roots={settings.roots}
          disabled={disabled || bridge.browser === true}
          lockedReason={bridge.browser === true ? BROWSER_UNAVAILABLE_REASON : undefined}
          onChange={(roots) => void changeRoots(roots)}
        />
      )}
      {error === undefined ? null : (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      <CapabilitiesSection
        sessionKey={session.key}
        load={() => bridge.request(session, { action: 'capabilities' })}
      />
    </div>
  );
}

/**
 * 会話に追加するリポジトリの一覧と、読み書きの切り替え・削除・追加（Issue #2420）。
 * 変更のたびに一覧の全体を送る。検証（実パス・重複・入れ子）は受信側が行う。
 */
export function RootsRow(props: {
  roots: McSessionRoot[];
  disabled: boolean;
  lockedReason: string | undefined;
  onChange: (roots: McSessionRoot[]) => void;
}) {
  const [path, setPath] = useState('');
  const [access, setAccess] = useState<McSessionRoot['access']>('read');
  const { roots, disabled } = props;
  const add = (): void => {
    const trimmed = path.trim();
    if (trimmed === '') {
      return;
    }
    props.onChange([...roots, { path: trimmed, access }]);
    setPath('');
  };
  return (
    <div class="session-roots" data-settings-roots title={props.lockedReason}>
      <h4>追加するリポジトリ</h4>
      {roots.length === 0 ? <p class="notice">なし（作業フォルダだけを扱います）</p> : null}
      <ul>
        {roots.map((root, index) => (
          <li key={root.path}>
            <code>{root.path}</code>
            <select
              aria-label={`${root.path}の権限`}
              value={root.access}
              disabled={disabled}
              onChange={(e) =>
                props.onChange(
                  roots.map((r, i) =>
                    i === index
                      ? { ...r, access: e.currentTarget.value as McSessionRoot['access'] }
                      : r,
                  ),
                )
              }
            >
              <option value="read">読み取りのみ</option>
              <option value="write">編集もできる</option>
            </select>
            <button
              type="button"
              class="btn"
              disabled={disabled}
              onClick={() => props.onChange(roots.filter((_, i) => i !== index))}
            >
              削除
            </button>
          </li>
        ))}
      </ul>
      <div class="actions">
        <input
          type="text"
          aria-label="追加するリポジトリの絶対パス"
          placeholder="/path/to/repo"
          value={path}
          disabled={disabled}
          onInput={(e) => setPath(e.currentTarget.value)}
        />
        <select
          aria-label="追加するリポジトリの権限"
          value={access}
          disabled={disabled}
          onChange={(e) => setAccess(e.currentTarget.value as McSessionRoot['access'])}
        >
          <option value="read">読み取りのみ</option>
          <option value="write">編集もできる</option>
        </select>
        <button type="button" class="btn" disabled={disabled || path.trim() === ''} onClick={add}>
          追加
        </button>
      </div>
    </div>
  );
}

/** どこが圧縮を担うかの説明（Issue #2417）。 */
function compactionNotice(compaction: McSessionCompaction): string | undefined {
  switch (compaction.effective) {
    case 'native':
      return `CLIの自動圧縮（使用率${compaction.nativePercent ?? '?'}%）が先に走るため、拡張からは要求しません。`;
    case 'unavailable':
      return '使用量かモデルの上限がまだ判らないため、しきい値を適用できません。';
    case 'extension':
      return compaction.nativePercent === undefined
        ? '拡張がターンの後に使用率を見て1回だけ圧縮を頼みます。CLIの既定の自動圧縮が先に走ることもあります。'
        : '拡張がターンの後に使用率を見て1回だけ圧縮を頼みます。';
    case 'default':
      return undefined;
  }
}

/**
 * 会話ごとの自動圧縮のしきい値（Issue #2417）。適用先はこの会話だけで、タブを再読込すると
 * CLIの既定へ戻る。
 */
export function CompactionRow(props: {
  compaction: McSessionCompaction;
  /** しきい値を指定できない理由（Issue #2720）。既定へ戻す操作は止めない。 */
  problem?: string | undefined;
  disabled: boolean;
  onChange: (value: number | null) => void;
}): JSX.Element {
  const { compaction } = props;
  const [draft, setDraft] = useState(
    compaction.thresholdPercent === undefined ? '' : String(compaction.thresholdPercent),
  );
  const parsed = Number(draft);
  const valid = draft !== '' && Number.isInteger(parsed) && parsed >= 1 && parsed <= 99;
  const notice = props.problem ?? compactionNotice(compaction);
  return (
    <div class="session-compaction" data-settings-compaction>
      <p class="notice">
        {`自動圧縮: ${compaction.thresholdPercent === undefined ? 'CLIの既定' : `使用率${compaction.thresholdPercent}%で圧縮`}`}
        {` · 今の使用率: ${compaction.usedPercent === undefined ? '不明' : `${compaction.usedPercent}%`}`}
        {' · 適用先: この会話だけ（再読込で既定に戻る）'}
      </p>
      {notice === undefined ? null : <p class="notice">{notice}</p>}
      {compaction.lastFailure === undefined ? null : (
        <p class="error">{`圧縮を頼めませんでした（使用率が下がるまで頼み直しません）: ${compaction.lastFailure}`}</p>
      )}
      <div class="launch-row">
        <input
          type="number"
          min={1}
          max={99}
          step={1}
          aria-label="自動圧縮のしきい値（使用率%）"
          placeholder="1〜99"
          value={draft}
          disabled={props.disabled || props.problem !== undefined}
          onInput={(e) => setDraft(e.currentTarget.value)}
        />
        <button
          type="button"
          class="btn"
          data-settings-compact-apply
          disabled={props.disabled || props.problem !== undefined || !valid}
          onClick={() => props.onChange(parsed)}
        >
          しきい値を設定する
        </button>
        <button
          type="button"
          class="btn"
          data-settings-compact-reset
          disabled={props.disabled || compaction.thresholdPercent === undefined}
          onClick={() => {
            setDraft('');
            props.onChange(null);
          }}
        >
          CLIの既定に戻す
        </button>
      </div>
    </div>
  );
}
