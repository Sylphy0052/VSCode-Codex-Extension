import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import { DiffView } from './diffView';
import type { GitRequest, GitScreen, GitSelection } from './gitProtocol';
import type { McTarget } from './protocol';

function confirmation(screen: GitScreen, selection: GitSelection): string {
  if ('branch' in selection) {
    return selection.op === 'create'
      ? `${selection.branch}を作成して切り替える`
      : `${selection.branch}に切り替える`;
  }
  const stage = selection.op === 'stage';
  const file = (stage ? screen.unstaged : screen.staged)[selection.index]!;
  const warning = file.partial
    ? stage
      ? '部分ステージ済みです。残りの変更も含めます。'
      : '部分ステージ済みです。作業ファイルを残し、全変更を解除します。'
    : '';
  return warning + file.path + (stage ? 'をステージ' : 'のステージを解除');
}

export function GitPanel({
  session,
  bridge,
}: {
  session: McTarget | { conversationKey: string };
  bridge: Bridge;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [screen, setScreen] = useState<GitScreen>();
  const [message, setMessage] = useState('');
  const [branch, setBranch] = useState('');
  const run = (base: GitRequest): void => {
    // 追加したリポジトリを選んでいるときは、以降の要求も同じルートへ送る（Issue #2420）
    const request: GitRequest =
      base.root === undefined && screen ? { ...base, root: screen.root } : base;
    setBusy(true);
    setMessage('');
    void bridge.gitChange(session, request).then((result) => {
      setBusy(false);
      setScreen(result.git);
      setBranch('');
      setMessage(
        result.ok
          ? request.action === 'apply'
            ? '操作後の状態を読み直しました'
            : ''
          : (result.error ?? '更新して選び直してください'),
      );
    });
  };
  const read = (): void => run({ action: 'read' });
  if (!open)
    return (
      <button
        type="button"
        class="btn"
        onClick={() => {
          setOpen(true);
          read();
        }}
      >
        Gitを開く
      </button>
    );
  const preview = (selection: GitSelection): void => {
    if (screen) run({ action: 'preview', token: screen.token, selection });
  };
  return (
    <section class="git-panel" aria-label="Git" aria-busy={busy}>
      <header>
        <strong>Git</strong>
        <button type="button" class="btn" disabled={busy} onClick={read}>
          更新
        </button>
        <button
          type="button"
          class="btn"
          disabled={busy}
          onClick={() => {
            setScreen(undefined);
            setOpen(false);
          }}
        >
          閉じる
        </button>
        {screen && (
          <div>
            <span>リポジトリ</span>
            {screen.repository}
            <br />
            <span>作業場所</span>
            {screen.choices && screen.choices.length > 1 ? (
              <select
                aria-label="対象のリポジトリ"
                value={screen.root}
                disabled={busy}
                onChange={(e) => run({ action: 'read', root: e.currentTarget.value })}
              >
                {screen.choices.map((choice) => (
                  <option key={choice} value={choice}>
                    {choice}
                  </option>
                ))}
              </select>
            ) : (
              screen.root
            )}
            <br />
            <span>ブランチ</span>
            {screen.branch || 'HEAD切り離し'}（{screen.head.slice(0, 10) || '初回commit前'}）
          </div>
        )}
      </header>
      <div role="status">{busy ? 'Gitを確認中…' : message}</div>
      {screen &&
        (screen.preview ? (
          <div>
            <DiffView diff={screen.preview.diff} empty="テキストの差分はありません" />
            <button
              type="button"
              class="btn primary"
              disabled={busy}
              onClick={() => run({ action: 'apply', token: screen.token })}
            >
              {confirmation(screen, screen.preview.selection)}
            </button>
            <button type="button" class="btn" disabled={busy} onClick={read}>
              戻る
            </button>
          </div>
        ) : (
          <>
            <div>
              <input
                class="search"
                aria-label="新しいブランチ名"
                placeholder="新しいブランチ名"
                disabled={busy}
                value={branch}
                onInput={(event) => setBranch(event.currentTarget.value)}
              />
              <button
                type="button"
                class="btn"
                disabled={busy || !branch}
                onClick={() => preview({ op: 'create', branch })}
              >
                作成を確認
              </button>
              <select
                class="search"
                aria-label="切り替え先"
                disabled={busy}
                value=""
                onChange={(event) => preview({ op: 'switch', branch: event.currentTarget.value })}
              >
                <option value="" disabled>
                  ブランチを切り替え…
                </option>
                {screen.branches
                  .filter((name) => name !== screen.branch)
                  .map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
              </select>
            </div>
            {(['unstaged', 'staged'] as const).map((group) => (
              <div key={group}>
                <h3>
                  {group === 'staged' ? 'ステージ済み（index）' : '未ステージ（作業ツリー）'} ·{' '}
                  {screen[group].length}
                </h3>
                {screen[group].map((file, index) => (
                  <button
                    type="button"
                    class="btn git-file"
                    key={file.path}
                    disabled={busy}
                    onClick={() => preview({ op: group === 'staged' ? 'unstage' : 'stage', index })}
                  >
                    <span>{file.status}</span>
                    {file.from && file.from + ' → '}
                    {file.path}
                    {file.partial && '（部分ステージ）'}
                  </button>
                ))}
              </div>
            ))}
          </>
        ))}
    </section>
  );
}
