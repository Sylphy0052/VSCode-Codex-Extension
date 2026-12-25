import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type {
  ConversationFailure,
  ConversationFeature,
  ConversationTarget,
} from '../../provider/conversation';
import type { ConversationIdentity } from '../../provider/conversationIdentity';
import { loginHint } from '../../antigravity/protocol';
import { ArtifactPanel } from './artifactPanel';
import { DevServerPanel } from './devServerPanel';
import { PreviewPanel } from './previewPanel';
import type { Bridge } from './bridge';
import { DocumentPanel } from './documentPanel';
import { GitPanel } from './gitPanel';

const labels: Record<ConversationFeature, string> = {
  start: '開始',
  resume: '再開',
  send: '送信',
  interrupt: '中断',
  reject: '拒否',
  answerPrompt: '回答',
  unsubscribe: '購読解除',
};
const failures: Record<ConversationFailure['reason'], string> = {
  unsupported: 'この操作には対応していません。接続先を確認してください。',
  unauthenticated: loginHint,
  denied: '操作が拒否されました。権限を確認してください。',
  stale: '会話が更新されました。再読込してください。',
  cancelled: '操作を取り消しました。再読込してください。',
  failed: '接続または操作に失敗しました。再読込して結果を確認してください。',
  timeout: '応答がありません。再送する前に再読込して結果を確認してください。',
};

/** 実行先とアカウントの表示。確認できないアカウントは「未確認」と出す（Issue #2403）。 */
function identityLabel(identity: ConversationIdentity | undefined): string {
  if (identity === undefined) return '';
  return ` · ${identity.rootLabel} · ${identity.displayName ?? '未確認'}`;
}

function targetLabel(t: ConversationTarget): string {
  return [
    t.provider,
    t.environmentId,
    t.accountRef,
    t.sessionId,
    t.windowId,
    t.rootId,
    t.generation,
  ].join(' / ');
}

export function ConversationControls({ bridge }: { bridge: Bridge }) {
  const rejectionRef = useRef<HTMLButtonElement>(null);
  const channel = bridge.conversations;
  const [, update] = useState(0);
  useLayoutEffect(() => channel.subscribe(() => update((n) => n + 1)), [channel]);
  const view = channel.view;
  const controls = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    if (view?.focusRequest && view.focusRequest === view.approvalId && controls.current) {
      controls.current.open = true;
      rejectionRef.current?.focus();
      rejectionRef.current?.scrollIntoView({ block: 'nearest' });
    } else if (view?.reveal && controls.current) {
      controls.current.open = true;
      controls.current.querySelector('select')?.focus();
    }
  }, [view]);
  useLayoutEffect(() => {
    if (!channel.openCount || !controls.current) return;
    controls.current.open = true;
    controls.current.querySelector('select')?.focus();
  }, [channel, channel.openCount]);
  if (!view) return null;
  const selected = view.entries.find((entry) => entry.key === view.selected);
  const button = (feature: ConversationFeature) => {
    if (!selected) return null;
    const capability = selected.capabilities[feature];
    const reason =
      capability === 'supported' ? '' : capability === 'denied' ? '（権限不足）' : '（未対応）';
    return (
      <button
        type="button"
        class="btn"
        key={feature === 'reject' ? (view.approvalId ?? feature) : feature}
        ref={feature === 'reject' ? rejectionRef : null}
        disabled={channel.busy || !!reason || (feature === 'send' && !channel.draft.trim())}
        onClick={() =>
          channel.dispatch({
            action: 'execute',
            key: selected.key,
            expectedRevision: selected.revision,
            feature,
            ...(feature === 'reject' && view.approvalId
              ? { pendingRequestId: view.approvalId }
              : {}),
            ...(feature === 'send' ? { text: channel.draft } : {}),
          })
        }
      >
        {labels[feature]}
        {reason}
      </button>
    );
  };
  return (
    <details ref={controls}>
      <summary class="pane-title">会話の接続（{view.entries.length}）</summary>
      <div class="toolbar">
        <select
          class="search"
          aria-label="接続する会話"
          value={view.selected ?? ''}
          onChange={(e) => channel.dispatch({ action: 'select', key: e.currentTarget.value })}
        >
          <option value="">
            {view.entries.length ? '会話を選択' : '登録済みの接続先がありません'}
          </option>
          {view.entries.map(({ key, target: t, identity }) => (
            <option key={key} value={key}>
              {targetLabel(t)}
              {identityLabel(identity)}
            </option>
          ))}
        </select>
        <button type="button" class="btn" onClick={() => channel.dispatch({ action: 'reload' })}>
          再読込
        </button>
        {selected && (
          <>
            {view.subscribed ? (
              button('unsubscribe')
            ) : (
              <>
                {button('start')}
                {button('resume')}
              </>
            )}
            {view.running && button('interrupt')}
            {view.approval && button('reject')}
            <textarea
              class="search"
              aria-label="会話の下書き"
              value={channel.draft}
              onInput={(e) => {
                channel.draft = e.currentTarget.value;
              }}
            />
            {button('send')}
          </>
        )}
      </div>
      <div role="status">
        {view.failure
          ? failures[view.failure.reason]
          : channel.busy
            ? '処理中…'
            : view.completed
              ? labels[view.completed] + 'しました'
              : ''}
      </div>
      {view.warning && (
        <div class="notice" role="alert">
          {view.warning}
        </div>
      )}
      {/* 関連文書・成果物はVS Codeの選択欄やエディタで開くので、ブラウザーでは出さない（Issue #2518。中身の表示は#2519） */}
      {selected && view.subscribed && !channel.busy && bridge.browser !== true && (
        <DocumentPanel
          key={'document-' + selected.key}
          conversationKey={selected.key}
          revision={selected.revision}
          bridge={bridge}
        />
      )}
      {selected && view.subscribed && !channel.busy && bridge.browser !== true && (
        <ArtifactPanel
          key={'artifact-' + selected.key}
          conversationKey={selected.key}
          revision={selected.revision}
          bridge={bridge}
        />
      )}
      {/* 起動の確認はVS Codeに出すので、ブラウザーでは出さない。会話の処理中も止められるよう残す（Issue #2430） */}
      {selected && view.subscribed && bridge.browser !== true && (
        <DevServerPanel
          key={'dev-server-' + selected.key}
          conversationKey={selected.key}
          bridge={bridge}
        />
      )}
      {selected && view.subscribed && !channel.busy && (
        <PreviewPanel
          key={'preview-' + selected.key}
          conversationKey={selected.key}
          revision={selected.revision}
          bridge={bridge}
        />
      )}
      {selected && view.subscribed && !channel.busy && (
        <GitPanel key={selected.key} session={{ conversationKey: selected.key }} bridge={bridge} />
      )}
      {!selected &&
        Array.from(channel.disconnectedDrafts, ([key, { target, text }]) => (
          <label key={key}>
            切断した会話の下書き（{targetLabel(target)}）
            <textarea class="search" readOnly value={text} />
          </label>
        ))}
      {view.output && <pre>{view.output}</pre>}
    </details>
  );
}
