import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { Bridge, ReplyResult } from './bridge';
import { AntigravityConversation } from './antigravityConversation';
import { AutoModelRow } from './autoModelRow';
import { BROWSER_UNAVAILABLE_REASON } from './browserLimits';
import { CapabilitiesSection } from './capabilitiesSection';
import { ACTIVITY_LABELS } from './logic';
import type {
  McAntigravityAction,
  McAntigravityModel,
  McAntigravitySession,
  McAntigravityTab,
} from './protocol';
import { ConversationModelStatus } from './localModels';
import { ReferencesDialog } from './references';
import { RootsRow } from './sessionSettings';
import { RestorePanel } from './restorePanel';
import { TakeoverPanel } from './takeoverPanel';
import { useTemplateInsertion } from './templateInsert';
import { TemplatesDialog } from './templates';

/** タブで開いているAntigravityの会話。一覧から操作できるのはこれだけ。 */
export type AntigravityTabSession = McAntigravitySession & { tab: McAntigravityTab };

export function isAntigravityTab(session: McAntigravitySession): session is AntigravityTabSession {
  return session.tab !== undefined;
}

const labelOf = (choices: readonly McAntigravityModel[] | undefined, id: string): string =>
  choices?.find((choice) => choice.id === id)?.label ?? id;

/** 一覧の行に出す、種別・モデル・実行モード・待ち行列。 */
export function antigravityFacts(session: McAntigravitySession): string {
  const { tab, model, mode } = session;
  return [
    tab === undefined ? '会話の接続' : 'タブ',
    labelOf(tab?.models, model),
    labelOf(tab?.modes, mode ?? ''),
    tab !== undefined && tab.queued > 0 ? `待ち行列${String(tab.queued)}件` : '',
  ]
    .filter((fact) => fact !== '')
    .join(' · ');
}

const newOperationId = (): string =>
  `agy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

type SendAction = Extract<McAntigravityAction, { action: 'send' }>;

/** 会話ごとの下書きと、応答が無いまま打ち切った送信。別の行へ移っても残す。 */
export interface AntigravityDrafts {
  texts: Map<string, string>;
  unanswered: Map<string, SendAction>;
  /** 応答を待っている最後の送信の印。行を移って部品が作り直されても、処理中と分かるようにする */
  sending: Map<string, symbol>;
  /** 下書きを部品の外から書き換えたときに知らせる先。応答の前に行を移ると、送った側の部品は消えている */
  listeners: Set<(key: string) => void>;
}

export function newAntigravityDrafts(): AntigravityDrafts {
  return { texts: new Map(), unanswered: new Map(), sending: new Map(), listeners: new Set() };
}

/** 選んだAntigravityのタブの会話詳細（Issue #2654）。一覧から行える操作だけを出す。 */
export function AntigravityDetail(props: {
  session: AntigravityTabSession;
  bridge: Bridge;
  drafts: AntigravityDrafts;
  onToast: (message: string) => void;
}): JSX.Element {
  const { session, bridge, drafts } = props;
  const { tab } = session;
  const [draft, setDraftState] = useState(drafts.texts.get(session.key) ?? '');
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState('');
  /** 応答中に送る次の1件の送り方（Issue #2400）。送れたら待機へ戻す。 */
  const [nextMode, setNextMode] = useState<'wait' | 'interrupt'>('wait');
  // 再描画を待たずに読める実行中の印。キーの連打で同じ指示を別のIDで2回送らないようにする
  const isRunning = useRef(false);
  const isMounted = useRef(true);
  useEffect(
    () => () => {
      isMounted.current = false;
    },
    [],
  );
  // 送らないまま応答が終わったら、選んだ割り込みを次の応答へ持ち越さない
  useEffect(() => {
    if (session.activity === 'idle') setNextMode('wait');
  }, [session.activity]);
  useEffect(() => {
    const sync = (key: string): void => {
      if (key === session.key) setDraftState(drafts.texts.get(key) ?? '');
    };
    drafts.listeners.add(sync);
    return () => {
      drafts.listeners.delete(sync);
    };
  }, [drafts, session.key]);

  const setDraft = (text: string): void => {
    drafts.texts.set(session.key, text);
    setDraftState(text);
  };
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const templates = useTemplateInsertion({
    sessionKey: session.key,
    text: draft,
    setText: setDraft,
    inputRef,
  });
  const run = async (action: McAntigravityAction): Promise<ReplyResult | undefined> => {
    if (isRunning.current) return undefined;
    isRunning.current = true;
    setIsBusy(true);
    setError('');
    let result: ReplyResult;
    try {
      result = await bridge.antigravityControl(session, action);
    } catch (e) {
      result = { ok: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      isRunning.current = false;
      setIsBusy(false);
    }
    if (!result.ok) {
      const reason = result.error ?? '操作に失敗しました';
      setError(reason);
      // 行を移っていると理由の欄は出ないので、通知で知らせる
      if (!isMounted.current) props.onToast(reason);
    } else if (result.message) props.onToast(result.message);
    return result;
  };
  const send = async (): Promise<void> => {
    if (isBusy || draft.trim() === '') return;
    const { model, mode = '' } = session;
    // 割り込みは応答中だけ意味を持つ。待機中に送るときは送り方を付けない
    const sendMode = session.activity !== 'idle' && nextMode === 'interrupt' ? nextMode : undefined;
    // 応答待ちの送信と、応答が無いまま打ち切った送信は届いているかもしれない。
    // 同じ内容なら同じIDで送り、拡張側で2回目を送らないようにする。
    // 応答を待つ間に行を移って戻ると部品が作り直されるので、控えは送る前に書く
    const last = drafts.unanswered.get(session.key);
    const action: SendAction =
      last?.text === draft &&
      last.model === model &&
      last.mode === mode &&
      last.sendMode === sendMode
        ? last
        : {
            action: 'send',
            text: draft,
            model,
            mode,
            operationId: newOperationId(),
            ...(sendMode === undefined ? {} : { sendMode }),
          };
    if (isRunning.current) return;
    drafts.unanswered.set(session.key, action);
    // 同じ指示の送り直しは操作IDも同じなので、IDではなく呼び出しごとの印で見分ける
    const sending = Symbol(action.operationId);
    drafts.sending.set(session.key, sending);
    const result = await run(action);
    if (drafts.sending.get(session.key) === sending) drafts.sending.delete(session.key);
    if (result === undefined) return;
    if (result.timedOut !== true && drafts.unanswered.get(session.key) === action) {
      drafts.unanswered.delete(session.key);
    }
    // 送った本文がまだ下書きなら、送れたら消し、使えない引用があれば外した下書きへ替える
    // （Issue #2716）。応答の前に行を移って戻った部品にも知らせる
    const nextDraft = result.ok ? '' : result.citationDraft;
    if (nextDraft !== undefined && drafts.texts.get(session.key) === action.text) {
      drafts.texts.set(session.key, nextDraft);
      for (const listener of drafts.listeners) listener(session.key);
    }
    // 送り方は次の1件だけに効かせ、受け付けられたら既定の待機へ戻す
    if (result.ok) setNextMode('wait');
  };
  /** 送信の処理中に入れると送った文が消えずに残るので、その間は挿入を断る。 */
  const refuseWhileRunning = (insert: () => string | undefined): string | undefined =>
    isRunning.current || drafts.sending.has(session.key)
      ? '処理中のため、挿入しませんでした。終わってから挿入してください'
      : insert();
  const renderSetting = (
    name: 'model' | 'mode',
    label: string,
    choices: readonly McAntigravityModel[],
  ): JSX.Element => {
    const value = session[name] ?? '';
    return (
      <label>
        {label}
        <select
          class="text-input"
          aria-label={`Antigravityの${label}`}
          value={value}
          disabled={isBusy}
          onChange={(e) =>
            void run({ action: 'changeSetting', setting: name, value: e.currentTarget.value })
          }
        >
          {choices.some((choice) => choice.id === value) ? null : (
            <option value={value}>{value || '未選択'}</option>
          )}
          {choices.map((choice) => (
            <option key={choice.id} value={choice.id}>
              {choice.label}
            </option>
          ))}
        </select>
      </label>
    );
  };
  return (
    <div class="detail antigravity-detail">
      <h2>{session.title}</h2>
      <p class="notice" role="status">
        {tab.isStopping ? '停止の処理中' : ACTIVITY_LABELS[session.activity]}
        {tab.hasInterrupt ? ' · 割り込みの指示を停止後に送信' : ''}
        {tab.queued > 0 ? ` · 待ち行列${String(tab.queued)}件` : ''} · {session.cwdLabel}
      </p>
      <div class="actions">
        <button
          type="button"
          class="btn"
          disabled={isBusy}
          onClick={() => void run({ action: 'reveal' })}
        >
          タブを表示
        </button>
        {session.activity === 'idle' ? null : (
          <button
            type="button"
            class="btn"
            disabled={isBusy || tab.isStopping}
            onClick={() => void run({ action: 'interrupt' })}
          >
            中断
          </button>
        )}
      </div>
      <div class="launch-grid">
        {tab.models.length === 0 ? null : renderSetting('model', 'モデル', tab.models)}
        {/* 自動で承認する範囲を決めるので、ブラウザーからは変えられない。値は見せる */}
        {tab.modes.length === 0 ? null : bridge.browser === true ? (
          <p class="notice">
            実行モード: {labelOf(tab.modes, session.mode ?? '') || '未選択'}
            （変更はVS Codeで行います）
          </p>
        ) : (
          renderSetting('mode', '実行モード', tab.modes)
        )}
      </div>
      {tab.autoModel === undefined ? null : (
        <AutoModelRow
          key={session.key}
          autoModel={tab.autoModel}
          models={tab.models.map(({ id, label }) => ({ slug: id, label, efforts: [] }))}
          disabled={isBusy}
          onChange={(value) => void run({ action: 'changeSetting', setting: 'autoModel', value })}
        />
      )}
      {tab.localModel === undefined ? null : (
        <ConversationModelStatus
          key={`${session.key} ${tab.localModel.endpointId}`}
          bridge={bridge}
          model={tab.localModel}
        />
      )}
      {tab.roots === undefined ? null : (
        <RootsRow
          key={session.key}
          roots={tab.roots}
          disabled={isBusy || session.activity !== 'idle' || bridge.browser === true}
          lockedReason={
            bridge.browser === true
              ? BROWSER_UNAVAILABLE_REASON
              : session.activity === 'idle'
                ? 'リポジトリを変えると、タブを閉じて同じ会話を開き直します'
                : '応答中は変えられません'
          }
          onChange={(roots) =>
            void run({ action: 'changeSetting', setting: 'roots', value: roots }).then((result) => {
              if (result?.ok === true)
                props.onToast('追加するリポジトリを変えたため、会話を開き直しました');
            })
          }
        />
      )}
      <form
        class="composer"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <textarea
          ref={inputRef}
          class="text-input"
          rows={4}
          aria-label="Antigravityへの指示"
          placeholder="指示（Ctrl+Enterで送信）。応答中は待ち行列へ入ります"
          value={draft}
          readOnly={isBusy}
          onInput={(e) => {
            if (!templates.handleHistoryUndo(e)) setDraft(e.currentTarget.value);
          }}
          onPointerDown={templates.forgetUndoKey}
          onBlur={templates.forgetUndoKey}
          onKeyDown={(e) => {
            if (e.isComposing || isBusy || templates.handleUndoKey(e)) return;
            if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
            e.preventDefault();
            void send();
          }}
        />
        <div class="actions">
          <button type="submit" class="btn primary" disabled={isBusy || draft.trim() === ''}>
            {session.activity === 'idle'
              ? '送信'
              : nextMode === 'interrupt'
                ? '止めて送る'
                : '待ち行列へ入れる'}
          </button>
          {session.activity === 'idle' ? null : (
            <button
              type="button"
              class="btn"
              disabled={isBusy}
              aria-pressed={nextMode === 'interrupt'}
              title="次の1件だけ、今の応答を止めてから送る。止まったのを確かめてから送り、送信後は待機へ戻る"
              onClick={() => setNextMode((m) => (m === 'interrupt' ? 'wait' : 'interrupt'))}
            >
              {nextMode === 'interrupt' ? '次の1件: 割り込み' : '次の1件: 待機'}
            </button>
          )}
          <button
            type="button"
            class="btn"
            disabled={isBusy}
            title="定型文を選んで、入力欄の選択範囲へ挿入する（送信はしない）"
            onClick={() => templates.open('template')}
          >
            定型文…
          </button>
          <button
            type="button"
            class="btn"
            disabled={isBusy}
            title="この会話に共有された参照資料を、入力欄の選択範囲へ引用として挿入する（送信はしない）"
            onClick={() => templates.open('reference')}
          >
            参照資料…
          </button>
          {templates.canUndo ? (
            <button
              type="button"
              class="btn"
              disabled={isBusy}
              title="直前の挿入を取り消す（Ctrl+Z）"
              onClick={templates.undo}
            >
              挿入を取り消す
            </button>
          ) : null}
        </div>
      </form>
      {templates.openKind === 'reference' ? (
        <ReferencesDialog
          bridge={bridge}
          session={session}
          onClose={templates.close}
          onInsert={(citation) => refuseWhileRunning(() => templates.insertCitation(citation))}
        />
      ) : null}
      {templates.openKind !== 'template' ? null : (
        <TemplatesDialog
          bridge={bridge}
          repoKey={session.repoKey}
          onClose={templates.close}
          onInsert={(template, revision) =>
            refuseWhileRunning(() => templates.insert(template, revision))
          }
        />
      )}
      {error === '' ? null : (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      <p class="notice">承認と質問への回答はタブで扱います。</p>
      <AntigravityConversation
        key={'conversation-' + session.key}
        session={session}
        bridge={bridge}
      />
      <CapabilitiesSection
        sessionKey={session.key}
        load={() => bridge.antigravityCapabilities(session)}
      />
      {/* 交代先はVS Codeのタブで開くので、ブラウザーでは出さない（Issue #2428） */}
      {bridge.browser !== true && (
        <TakeoverPanel
          key={'takeover-' + session.key}
          session={{
            windowId: session.windowId,
            provider: 'antigravity',
            threadId: session.threadId,
          }}
          bridge={bridge}
        />
      )}
      {/* 分岐した会話はVS Codeのタブで開くので、ブラウザーでは出さない（Issue #2429） */}
      {bridge.browser !== true && (
        <RestorePanel
          key={'restore-' + session.key}
          session={{
            windowId: session.windowId,
            provider: 'antigravity',
            threadId: session.threadId,
          }}
          bridge={bridge}
        />
      )}
    </div>
  );
}
