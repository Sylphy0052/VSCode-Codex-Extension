/**
 * 参照資料の画面（Issue #2416）。複数の会話で使い回す資料や要約を、出典・共有先・期限つきで
 * 管理し、選んだ会話で使えるものを指示欄へ引用として挿入する。
 *
 * - 「この会話で使える」はホストが共有先・期限・取消を照合した一覧だけを出す
 * - 挿入は指示欄の文字を変えるだけで、送信しない。送信の直前にホストがもう一度照合し、
 *   使えなくなった引用は送らずに下書きから外す
 * - 保存と削除、handoffからの取り込みはVS Codeの画面だけ（ブラウザー版では取消まで）
 */
import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { referenceDenial } from '../../provider/sharedReferences';
import type { Bridge, ReplyResult } from './bridge';
import type {
  McAllowedRef,
  McAntigravitySession,
  McReferenceInput,
  McSession,
  McSharedReference,
} from './protocol';

const BODY_PREVIEW_CHARS = 80;
const DAY_MS = 24 * 60 * 60 * 1000;
/** 期限の選択肢（日数）。無期限は作らない。 */
const LIFETIME_DAYS = [1, 7, 30, 90] as const;
const DEFAULT_LIFETIME_DAYS = 7;

type View = 'usable' | 'manage';

/** 参照資料の画面で選べる会話。 */
type DialogSession = McSession | McAntigravitySession;

/** 編集中の資料。`lifetimeDays`が`undefined`なら期限を変えない（編集のとき）。 */
export interface ReferenceDraft {
  id?: string | undefined;
  revision?: number | undefined;
  title: string;
  body: string;
  sourceLabel: string;
  sourceKind: 'manual' | 'handoff';
  allowed: McAllowedRef[];
  expiresAt?: number | undefined;
  lifetimeDays?: number | undefined;
}

const preview = (body: string): string => {
  const line = body.replace(/\s+/gu, ' ').trim();
  return line.length > BODY_PREVIEW_CHARS ? `${line.slice(0, BODY_PREVIEW_CHARS)}…` : line;
};

const formatTime = (ms: number): string =>
  new Date(ms).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' });

const providerLabel = (p: McAllowedRef & { kind: 'conversation' }): string =>
  p.provider === 'claude' ? 'Claude Code' : p.provider === 'codex' ? 'Codex' : 'Antigravity';

export function allowedLabel(a: McAllowedRef): string {
  return a.kind === 'project'
    ? `プロジェクト ${a.repoKey}`
    : `会話 ${providerLabel(a)} · ${a.threadId}`;
}

const sameAllowed = (a: McAllowedRef, b: McAllowedRef): boolean =>
  a.kind === 'project'
    ? b.kind === 'project' && a.repoKey === b.repoKey
    : b.kind === 'conversation' && a.provider === b.provider && a.threadId === b.threadId;

/** 選んだ会話の共有先（会話そのものと、分かればそのリポジトリ）。 */
function sessionAllowed(session: DialogSession | undefined): {
  conversation?: McAllowedRef;
  project?: McAllowedRef;
} {
  if (session === undefined) return {};
  return {
    conversation: { kind: 'conversation', provider: session.provider, threadId: session.threadId },
    ...(session.repoKey !== '' && session.repoKey !== '(unknown)'
      ? { project: { kind: 'project', repoKey: session.repoKey } as McAllowedRef }
      : {}),
  };
}

/** 管理の一覧に出す、選んだ会話から見た状態。 */
function statusFor(
  ref: McSharedReference,
  session: DialogSession | undefined,
  now: number,
): string {
  if (ref.revokedAt !== undefined) return '取消済み';
  if (!(now < ref.expiresAt)) return '期限切れ';
  if (session === undefined) return `${formatTime(ref.expiresAt)}まで`;
  const denial = referenceDenial(
    ref,
    { provider: session.provider, threadId: session.threadId, repoKey: session.repoKey },
    now,
  );
  return denial === undefined ? 'この会話で使える' : 'この会話には未共有';
}

export function ReferencesDialog(props: {
  bridge: Bridge;
  /** 選んだ会話。無ければ管理だけ（挿入はできない）。 */
  session: DialogSession | undefined;
  /** 開いたときに編集を始める下書き（handoff台帳からの取り込み）。 */
  initialDraft?: ReferenceDraft | undefined;
  onClose: () => void;
  /** 引用を指示欄へ挿入する。挿入しなかったら理由の文を返す。 */
  onInsert?: ((citation: string) => string | undefined) | undefined;
}): JSX.Element {
  const { bridge, session } = props;
  const canInsert = session !== undefined && props.onInsert !== undefined;
  const [view, setView] = useState<View>(canInsert ? 'usable' : 'manage');
  const [references, setReferences] = useState<McSharedReference[] | undefined>(undefined);
  const [cursor, setCursor] = useState(0);
  const [draft, setDraft] = useState<ReferenceDraft | undefined>(props.initialDraft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  /** 取消・削除を確かめている資料（1回目の押下で控え、2回目で実行する）。 */
  const [confirm, setConfirm] = useState<string | undefined>(undefined);
  const listRef = useRef<HTMLDivElement | null>(null);

  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  const load = (which: View): Promise<ReplyResult> =>
    bridge.references(which === 'usable' ? session : undefined).then((result) => {
      if (!alive.current) return result;
      if (result.references !== undefined) setReferences(result.references);
      if (!result.ok) setError(result.error ?? '参照資料を読み込めませんでした');
      return result;
    });

  useEffect(() => {
    setReferences(undefined);
    setCursor(0);
    setConfirm(undefined);
    // ブラウザー版は会話を指定した一覧しか受けない（会話の無い画面は台帳の保存からで、そこは出さない）
    if (bridge.browser === true && view !== 'usable') {
      setReferences([]);
      setError('参照資料の管理はVS Codeの画面で行ってください');
      return;
    }
    void load(view);
    // 表示を切り替えたときに読み直す
  }, [view]);

  useEffect(() => {
    listRef.current?.focus();
  }, []);

  const busyRef = useRef(false);
  const run = (task: () => Promise<void>): void => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    void task()
      .catch(() => {
        if (alive.current) setError('参照資料の操作に失敗しました');
      })
      .finally(() => {
        busyRef.current = false;
        if (alive.current) setBusy(false);
      });
  };

  const items = references ?? [];
  const index = Math.min(cursor, Math.max(items.length - 1, 0));
  const selected = items[index];
  const now = Date.now();
  const here = sessionAllowed(session);

  /** 挿入。ホストが共有先・期限・取消・版を照合して引用を返す。 */
  const insert = (ref: McSharedReference | undefined): void => {
    if (ref === undefined || session === undefined || props.onInsert === undefined) return;
    const onInsert = props.onInsert;
    run(async () => {
      const result = await bridge.referenceCite(session, ref);
      if (!alive.current) return;
      if (result.references !== undefined) setReferences(result.references);
      if (!result.ok || result.citation === undefined) {
        setError(result.error ?? '参照資料を挿入できませんでした');
        return;
      }
      const refused = onInsert(result.citation);
      if (refused !== undefined) setNotice(refused);
    });
  };

  /** 変更の応答を反映する。版が合わなければ一覧を読み直した上で理由を出す。 */
  const applyChange = (result: ReplyResult, fallback: string, scoped = false): boolean => {
    // 応答の一覧は、会話を指定した要求ならその会話で使えるもの、そうでなければ全件
    if (result.references !== undefined && (view === 'manage') !== scoped) {
      setReferences(result.references);
    }
    if (result.ok) return true;
    setError(result.error ?? fallback);
    if (result.referenceConflict !== undefined) setDraft(undefined);
    return false;
  };

  const save = (value: ReferenceDraft): void => {
    const expiresAt =
      value.lifetimeDays !== undefined ? Date.now() + value.lifetimeDays * DAY_MS : value.expiresAt;
    if (expiresAt === undefined) {
      setError('期限を選んでください');
      return;
    }
    const input: McReferenceInput = {
      id: value.id,
      revision: value.revision,
      title: value.title,
      body: value.body,
      source: { kind: value.sourceKind, label: value.sourceLabel },
      allowed: value.allowed,
      expiresAt,
    };
    run(async () => {
      const result = await bridge.referenceSave(input);
      if (!alive.current) return;
      if (applyChange(result, '参照資料を保存できませんでした')) {
        setDraft(undefined);
        if (view !== 'manage') setView('manage');
      }
    });
  };

  const twice = (key: string): boolean => {
    if (confirm === key) {
      setConfirm(undefined);
      return true;
    }
    setConfirm(key);
    return false;
  };

  const revoke = (ref: McSharedReference): void => {
    if (!twice(`revoke:${ref.id}`)) return;
    run(async () => {
      // 「この会話で使える」の表示から取り消したときは、一覧もその会話の分を受け取る
      const scope = view === 'usable' ? session : undefined;
      const result = await bridge.referenceRevoke(ref, scope);
      if (!alive.current) return;
      if (applyChange(result, '共有を取り消せませんでした', scope !== undefined)) {
        setNotice(
          '共有を取り消しました。未送信の下書きの引用は送信前に外れます。送信済みの内容と、待ち行列に入った指示の内容は取り戻せません',
        );
      }
    });
  };

  const remove = (ref: McSharedReference): void => {
    if (!twice(`delete:${ref.id}`)) return;
    run(async () => {
      const result = await bridge.referenceDelete(ref);
      if (!alive.current) return;
      applyChange(result, '参照資料を削除できませんでした');
    });
  };

  const edit = (ref: McSharedReference): void => {
    setNotice(undefined);
    setDraft({
      id: ref.id,
      revision: ref.revision,
      title: ref.title,
      body: ref.body,
      sourceLabel: ref.source.label,
      sourceKind: ref.source.kind,
      allowed: ref.allowed,
      expiresAt: ref.expiresAt,
    });
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    // 背後の画面のキー（一覧の操作・英字のアクセスキー）へ届けない
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (draft !== undefined) setDraft(undefined);
      else props.onClose();
      return;
    }
    if (draft !== undefined || e.target !== listRef.current) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setCursor(Math.min(Math.max(index + step, 0), Math.max(items.length - 1, 0)));
      setConfirm(undefined);
    } else if (e.key === 'Enter' && view === 'usable') {
      e.preventDefault();
      insert(selected);
    }
  };

  const tab = (value: View, label: string, disabled = false): JSX.Element => (
    <button
      type="button"
      class={view === value ? 'btn primary' : 'btn'}
      aria-pressed={view === value}
      disabled={disabled || busy || draft !== undefined}
      onClick={() => setView(value)}
    >
      {label}
    </button>
  );

  return (
    <div class="help" role="dialog" aria-label="参照資料" onKeyDown={onKeyDown}>
      <div class="help-box history-box">
        <h2>参照資料</h2>
        {draft !== undefined ? (
          <ReferenceForm
            draft={draft}
            here={here}
            busy={busy}
            onChange={setDraft}
            onSave={() => save(draft)}
            onCancel={() => setDraft(undefined)}
          />
        ) : (
          <>
            <div class="actions">
              {tab('usable', 'この会話で使える', !canInsert)}
              {/* 全件の一覧はVS Codeの画面だけ（共有先の外の資料も入るため。Issue #2416） */}
              {bridge.browser === true ? null : tab('manage', 'すべて（管理）')}
            </div>
            {references === undefined ? <p class="notice">参照資料を読み込み中…</p> : null}
            {references !== undefined && items.length === 0 ? (
              <p class="empty">
                {view === 'usable'
                  ? 'この会話に共有されている参照資料はありません。'
                  : '参照資料はまだありません。'}
              </p>
            ) : null}
            <div
              ref={listRef}
              class="history-list"
              role="listbox"
              tabIndex={0}
              aria-label="参照資料の一覧"
            >
              {items.map((r, i) => (
                <div
                  key={r.id}
                  class={i === index ? 'row selected' : 'row'}
                  role="option"
                  aria-selected={i === index}
                  onClick={() => {
                    setCursor(i);
                    setConfirm(undefined);
                  }}
                  onDblClick={() => (view === 'usable' ? insert(r) : undefined)}
                >
                  <span />
                  <span class="row-title">{r.title}</span>
                  <span class="row-meta">{statusFor(r, session, now)}</span>
                  <span class="row-sub">
                    {`出典: ${r.source.label} · 版${String(r.revision)} · ${preview(r.body)}`}
                  </span>
                </div>
              ))}
            </div>
            {view === 'manage' && selected !== undefined ? (
              <ReferenceDetail reference={selected} />
            ) : null}
          </>
        )}
        {notice === undefined ? null : <p class="notice">{notice}</p>}
        {error === undefined ? null : (
          <p class="error" role="alert">
            {error}
          </p>
        )}
        {draft === undefined ? (
          <div class="actions">
            {view === 'usable' ? (
              <button
                type="button"
                class="btn primary"
                disabled={busy || selected === undefined}
                onClick={() => insert(selected)}
              >
                挿入
              </button>
            ) : null}
            {bridge.browser === true ? null : (
              <button
                type="button"
                class="btn"
                disabled={busy}
                onClick={() => {
                  setNotice(undefined);
                  setDraft({
                    title: '',
                    body: '',
                    sourceLabel: '',
                    sourceKind: 'manual',
                    allowed: here.conversation === undefined ? [] : [here.conversation],
                    lifetimeDays: DEFAULT_LIFETIME_DAYS,
                  });
                }}
              >
                新規…
              </button>
            )}
            {view === 'manage' && bridge.browser !== true ? (
              <button
                type="button"
                class="btn"
                disabled={busy || selected === undefined || selected.revokedAt !== undefined}
                onClick={() => {
                  if (selected !== undefined) edit(selected);
                }}
              >
                編集…
              </button>
            ) : null}
            {view === 'manage' || bridge.browser === true ? (
              <button
                type="button"
                class="btn"
                disabled={busy || selected === undefined || selected.revokedAt !== undefined}
                onClick={() => {
                  if (selected !== undefined) revoke(selected);
                }}
              >
                {selected !== undefined && confirm === `revoke:${selected.id}`
                  ? 'もう一度押すと共有を取り消す'
                  : '共有を取り消す'}
              </button>
            ) : null}
            {view === 'manage' && bridge.browser !== true ? (
              <button
                type="button"
                class="btn"
                disabled={busy || selected === undefined}
                onClick={() => {
                  if (selected !== undefined) remove(selected);
                }}
              >
                {selected !== undefined && confirm === `delete:${selected.id}`
                  ? 'もう一度押すと削除'
                  : '削除'}
              </button>
            ) : null}
            <button type="button" class="btn" onClick={props.onClose}>
              閉じる
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** 管理の一覧で選んだ資料の共有先・期限・利用の記録。 */
function ReferenceDetail(props: { reference: McSharedReference }): JSX.Element {
  const r = props.reference;
  return (
    <div class="notice reference-detail">
      <div>
        {`期限: ${formatTime(r.expiresAt)}`}
        {r.revokedAt === undefined ? '' : ` · 取消: ${formatTime(r.revokedAt)}`}
      </div>
      <div>
        {r.allowed.length === 0
          ? '共有先: なし'
          : `共有先: ${r.allowed.map(allowedLabel).join('、')}`}
      </div>
      <div>
        {r.uses.length === 0
          ? '送信に使った記録はありません'
          : `直近の送信: ${r.uses
              .slice(0, 3)
              .map(
                (u) =>
                  `${u.provider} · ${u.threadId}（版${String(u.revision)}、${formatTime(u.at)}）`,
              )
              .join('、')}`}
      </div>
    </div>
  );
}

function ReferenceForm(props: {
  draft: ReferenceDraft;
  here: { conversation?: McAllowedRef; project?: McAllowedRef };
  busy: boolean;
  onChange: (draft: ReferenceDraft) => void;
  onSave: () => void;
  onCancel: () => void;
}): JSX.Element {
  const { draft, here } = props;
  const titleRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    titleRef.current?.focus();
  }, []);
  const has = (a: McAllowedRef | undefined): boolean =>
    a !== undefined && draft.allowed.some((b) => sameAllowed(a, b));
  const add = (a: McAllowedRef | undefined): void => {
    if (a === undefined || has(a)) return;
    props.onChange({ ...draft, allowed: [...draft.allowed, a] });
  };
  return (
    <div class="template-form">
      <label>
        名前
        <input
          ref={titleRef}
          class="text-input"
          type="text"
          value={draft.title}
          onInput={(e) => props.onChange({ ...draft, title: e.currentTarget.value })}
        />
      </label>
      <label>
        出典
        <input
          class="text-input"
          type="text"
          placeholder="例: 設計メモ、handoffのファイル名"
          value={draft.sourceLabel}
          onInput={(e) => props.onChange({ ...draft, sourceLabel: e.currentTarget.value })}
        />
      </label>
      <label>
        本文
        <textarea
          class="text-input"
          rows={8}
          value={draft.body}
          onInput={(e) => props.onChange({ ...draft, body: e.currentTarget.value })}
        />
      </label>
      <label>
        期限
        <select
          class="text-input"
          value={draft.lifetimeDays === undefined ? 'keep' : String(draft.lifetimeDays)}
          onChange={(e) => {
            const v = e.currentTarget.value;
            props.onChange({ ...draft, lifetimeDays: v === 'keep' ? undefined : Number(v) });
          }}
        >
          {draft.expiresAt === undefined ? null : (
            <option value="keep">{`変えない（${formatTime(draft.expiresAt)}まで）`}</option>
          )}
          {LIFETIME_DAYS.map((d) => (
            <option key={d} value={String(d)}>{`今から${String(d)}日`}</option>
          ))}
        </select>
      </label>
      <div>
        共有先
        {draft.allowed.length === 0 ? (
          <p class="notice">共有先がありません。どの会話からも使えません。</p>
        ) : (
          <ul class="reference-allowed">
            {draft.allowed.map((a) => (
              <li key={allowedLabel(a)}>
                {allowedLabel(a)}{' '}
                <button
                  type="button"
                  class="btn"
                  onClick={() =>
                    props.onChange({
                      ...draft,
                      allowed: draft.allowed.filter((b) => !sameAllowed(a, b)),
                    })
                  }
                >
                  外す
                </button>
              </li>
            ))}
          </ul>
        )}
        <div class="actions">
          <button
            type="button"
            class="btn"
            disabled={here.conversation === undefined || has(here.conversation)}
            onClick={() => add(here.conversation)}
          >
            この会話を追加
          </button>
          <button
            type="button"
            class="btn"
            disabled={here.project === undefined || has(here.project)}
            onClick={() => add(here.project)}
          >
            この会話のリポジトリを追加
          </button>
        </div>
      </div>
      <div class="actions">
        <button type="button" class="btn primary" disabled={props.busy} onClick={props.onSave}>
          保存
        </button>
        <button type="button" class="btn" onClick={props.onCancel}>
          やめる
        </button>
      </div>
    </div>
  );
}
