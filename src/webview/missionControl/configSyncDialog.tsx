import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Bridge } from './bridge';
import type { McConfigCli, McConfigSyncItem, McConfigSyncPreview } from './protocol';

const CLI_OPTIONS: readonly { id: McConfigCli; label: string }[] = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'antigravity', label: 'Antigravity' },
];

const STATUS_LABEL: Record<McConfigSyncItem['status'], string> = {
  add: '追加',
  update: '更新（上書き）',
  same: '同じ',
  unsupported: '未対応',
};

const STATUS_ORDER: McConfigSyncItem['status'][] = ['add', 'update', 'unsupported', 'same'];

function describe(item: McConfigSyncItem): string {
  const s = item.summary;
  if (s === undefined) return '';
  const target = s.transport === 'stdio' ? (s.command ?? '') : (s.url ?? '');
  const keys = [
    s.envKeys.length > 0 ? `env: ${s.envKeys.join(', ')}` : '',
    s.headerKeys.length > 0 ? `headers: ${s.headerKeys.join(', ')}` : '',
  ].filter((part) => part !== '');
  return [`${s.transport} ${target}`, ...keys].join(' / ');
}

/** 設定の同期（Issue #2414）。同期元・同期先 → プレビュー → 反映。確認ダイアログは拡張ホストが出す。 */
export function ConfigSyncDialog(props: {
  bridge: Bridge;
  onClose: () => void;
  onDone: (message: string) => void;
}): JSX.Element {
  const { bridge } = props;
  const [from, setFrom] = useState<McConfigCli>('claude');
  const [to, setTo] = useState<McConfigCli>('codex');
  const [preview, setPreview] = useState<McConfigSyncPreview | undefined>(undefined);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const firstRef = useRef<HTMLSelectElement | null>(null);

  useEffect(() => {
    firstRef.current?.focus();
  }, []);

  const compare = (): void => {
    if (from === to) {
      setError('同期元と同期先は別のCLIを選んでください');
      return;
    }
    setBusy(true);
    setError(undefined);
    setPreview(undefined);
    void bridge.configSyncPreview(from, to).then((reply) => {
      setBusy(false);
      if (!reply.ok || reply.configSyncPreview === undefined) {
        setError(reply.error ?? '比較できませんでした');
        return;
      }
      setPreview(reply.configSyncPreview);
      setSelected(new Set());
    });
  };

  const apply = (): void => {
    if (preview === undefined || selected.size === 0) return;
    setBusy(true);
    setError(undefined);
    void bridge
      .configSyncApply(preview.from, preview.to, preview.destVersion, [...selected])
      .then((reply) => {
        setBusy(false);
        if (reply.ok && reply.configSyncApplied !== undefined) {
          props.onDone(`${String(reply.configSyncApplied.applied.length)}件を同期しました`);
          props.onClose();
          return;
        }
        setError(reply.error ?? '反映できませんでした');
        // 宛先が変わっていた・巻き戻した後は、画面の差分が古いので比較し直させる
        if (reply.stale === true) setPreview(undefined);
      });
  };

  const toggle = (id: string, on: boolean): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const select = (setter: (cli: McConfigCli) => void) => (e: Event) => {
    const value = (e.currentTarget as HTMLSelectElement).value;
    const found = CLI_OPTIONS.find((option) => option.id === value);
    if (found !== undefined) setter(found.id);
    setPreview(undefined);
  };

  const items = preview?.items ?? [];

  return (
    <div class="help" role="dialog" aria-label="設定の同期">
      <div class="help-box">
        <h2>設定の同期</h2>
        <p class="notice">
          ユーザー単位のMCPサーバーとスキルを、CLI間で写します。認証情報を含む設定は写しません。
        </p>
        <label class="check">
          同期元
          <select
            ref={firstRef}
            class="text-input"
            aria-label="同期元"
            value={from}
            disabled={busy}
            onChange={select(setFrom)}
          >
            {CLI_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label class="check">
          同期先
          <select
            class="text-input"
            aria-label="同期先"
            value={to}
            disabled={busy}
            onChange={select(setTo)}
          >
            {CLI_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <div class="actions">
          <button type="button" class="btn primary" disabled={busy} onClick={compare}>
            比較する
          </button>
        </div>
        {preview === undefined ? null : (
          <div data-testid="config-sync-preview">
            {STATUS_ORDER.map((status) => {
              const group = items.filter((item) => item.status === status);
              if (group.length === 0) return null;
              return (
                <section key={status} data-status={status}>
                  <h3>
                    {STATUS_LABEL[status]}（{String(group.length)}）
                  </h3>
                  {group.map((item) => (
                    <label key={item.id} class="check" data-item={item.id}>
                      {status === 'add' || status === 'update' ? (
                        <input
                          type="checkbox"
                          checked={selected.has(item.id)}
                          disabled={busy}
                          onChange={(e) =>
                            toggle(item.id, (e.currentTarget as HTMLInputElement).checked)
                          }
                        />
                      ) : null}
                      {item.kind === 'mcp' ? 'MCP' : 'スキル'} {item.name}
                      {item.reason === undefined ? '' : `（${item.reason}）`}
                      {describe(item) === '' ? '' : ` — ${describe(item)}`}
                    </label>
                  ))}
                </section>
              );
            })}
            {items.length === 0 ? <p class="notice">同期元に項目がありません。</p> : null}
            {preview.problems.length > 0 ? (
              <p class="notice">読めずに対象外にした項目: {preview.problems.join(' / ')}</p>
            ) : null}
          </div>
        )}
        {error === undefined ? null : (
          <p class="error" role="alert">
            {error}
          </p>
        )}
        <div class="actions">
          <button
            type="button"
            class="btn primary"
            disabled={busy || preview === undefined || selected.size === 0}
            onClick={apply}
          >
            選んだ{String(selected.size)}件を反映する
          </button>
          <button type="button" class="btn" disabled={busy} onClick={props.onClose}>
            閉じる（Esc）
          </button>
        </div>
      </div>
    </div>
  );
}
