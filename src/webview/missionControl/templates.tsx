/**
 * 定型文の画面（Issue #2415）。定型文を検索・作成・編集・削除し、選んだ本文を指示欄へ挿入する。
 *
 * - 挿入は指示欄の文字を変えるだけで、送信もコマンドの実行もしない（`Composer`が受け持つ）
 * - 保存は版を照合する。別の画面で先に保存・削除されていたら、保存されている方と自分の編集を
 *   並べて示し、読み直すか上書きするかを選ばせる
 * - 削除はブラウザー版では出さない（Todoと同じ扱い）
 */
import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { searchTemplates, templateLabel, templateScopeLabel } from '../../provider/promptTemplates';
import type { Bridge, ReplyResult } from './bridge';
import type { McPromptTemplate, McTemplateScope } from './protocol';

/** 一覧に出す本文の冒頭の長さ。 */
const BODY_PREVIEW_CHARS = 80;

interface Draft {
  id?: string | undefined;
  revision?: number | undefined;
  title: string;
  body: string;
  scope: McTemplateScope;
}

/** 保存が競合したときの、保存されている方（消えていれば`null`）と自分の編集。 */
interface Conflict {
  stored: McPromptTemplate | null;
  mine: Draft;
}

const preview = (body: string): string => {
  const line = body.replace(/\s+/gu, ' ').trim();
  return line.length > BODY_PREVIEW_CHARS ? `${line.slice(0, BODY_PREVIEW_CHARS)}…` : line;
};

export function TemplatesDialog(props: {
  bridge: Bridge;
  /** 選んだ会話のrepoKey。プロジェクト用の範囲を決める。 */
  repoKey: string | undefined;
  onClose: () => void;
  /**
   * 選んだ定型文を指示欄へ挿入する。`expectedRevision`は一覧で見ていた版。挿入しなかったら
   * 理由の文を返す（版が変わった、開いた後に指示欄が変わった）。
   */
  onInsert: (template: McPromptTemplate, expectedRevision: number) => string | undefined;
}): JSX.Element {
  const { bridge, repoKey } = props;
  const [templates, setTemplates] = useState<McPromptTemplate[] | undefined>(undefined);
  /** プロジェクト用に使えるrepoKey。`null`ならこの会話ではプロジェクト用を使えない。 */
  const [projectRepo, setProjectRepo] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const [draft, setDraft] = useState<Draft | undefined>(undefined);
  const [conflict, setConflict] = useState<Conflict | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const queryRef = useRef<HTMLInputElement | null>(null);

  /** 閉じた後に届いた応答で、状態を変えたり挿入したりしないための印。 */
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  /** 応答の一覧を反映する。一覧が無い応答（不正な入力など）は今の一覧を残す。 */
  const apply = (result: ReplyResult): void => {
    if (result.templates !== undefined) {
      setTemplates(result.templates);
      setProjectRepo(result.templateRepo ?? null);
    }
  };

  const reload = (): Promise<ReplyResult> =>
    bridge.templates(repoKey).then((result) => {
      if (!alive.current) return result;
      apply(result);
      if (!result.ok) setError(result.error ?? '定型文を読み込めませんでした');
      return result;
    });

  useEffect(() => {
    void reload();
    queryRef.current?.focus();
    // 開いたときに1回だけ読む
  }, []);

  const all = templates ?? [];
  const items = searchTemplates(all, query);
  const index = Math.min(cursor, Math.max(items.length - 1, 0));
  const selected = items[index];

  /** 処理中か。`busy`の再描画を待たずに二重押下・キーの連打を止める。 */
  const busyRef = useRef(false);
  /** 削除を確かめている定型文（1回目の押下で控え、2回目で消す）。 */
  const [confirmDelete, setConfirmDelete] = useState<string | undefined>(undefined);

  const run = (task: () => Promise<void>): void => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    void task()
      .catch(() => {
        if (alive.current) setError('定型文の操作に失敗しました');
      })
      .finally(() => {
        busyRef.current = false;
        if (alive.current) setBusy(false);
      });
  };

  /**
   * 最新の一覧を読み直してから挿入する。版の照合は`onInsert`（`editTemplate`）が、
   * 一覧で見ていた版を期待する版として行う。
   */
  const insert = (template: McPromptTemplate | undefined): void => {
    if (template === undefined) return;
    run(async () => {
      const result = await reload();
      if (!alive.current || !result.ok) return;
      const latest = result.templates?.find(
        (t) => t.id === template.id && t.scope === template.scope,
      );
      if (latest === undefined) {
        setNotice('この定型文は別の画面で削除されました');
        return;
      }
      const refused = props.onInsert(latest, template.revision);
      if (refused !== undefined) setNotice(refused);
    });
  };

  const save = (value: Draft): void => {
    run(async () => {
      const result = await bridge.templateSave(repoKey, value);
      if (!alive.current) return;
      apply(result);
      if (result.ok) {
        setDraft(undefined);
        setConflict(undefined);
      } else if (result.templateConflict !== undefined) {
        setConflict({ stored: result.templateConflict, mine: value });
      } else {
        setError(result.error ?? '定型文を保存できませんでした');
      }
    });
  };

  const remove = (template: McPromptTemplate): void => {
    if (confirmDelete !== `${template.scope}:${template.id}`) {
      setConfirmDelete(`${template.scope}:${template.id}`);
      return;
    }
    setConfirmDelete(undefined);
    run(async () => {
      const result = await bridge.templateDelete(repoKey, template);
      if (!alive.current) return;
      apply(result);
      if (!result.ok) setError(result.error ?? '定型文を削除できませんでした');
    });
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    // 背後の画面のキー（一覧の操作・英字のアクセスキー）へ届けない
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (conflict !== undefined) setConflict(undefined);
      else if (draft !== undefined) setDraft(undefined);
      else props.onClose();
      return;
    }
    // 検索欄の↑ / ↓・Enterで一覧を選んで挿入する（フォームの入力中は奪わない）
    if (draft !== undefined || conflict !== undefined || e.target !== queryRef.current) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setCursor(Math.min(Math.max(index + step, 0), Math.max(items.length - 1, 0)));
      setConfirmDelete(undefined);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      insert(selected);
    }
  };

  return (
    <div class="help" role="dialog" aria-label="定型文" onKeyDown={onKeyDown}>
      <div class="help-box history-box">
        <h2>定型文</h2>
        {conflict !== undefined ? (
          <ConflictView
            conflict={conflict}
            busy={busy}
            onReload={() => {
              const { stored } = conflict;
              setConflict(undefined);
              setDraft(stored === null ? undefined : { ...stored });
            }}
            onOverwrite={() => {
              const { stored, mine } = conflict;
              // 消えていたら作り直す。残っていれば保存されている版を指定して上書きする
              save(
                stored === null
                  ? { title: mine.title, body: mine.body, scope: mine.scope }
                  : { ...mine, id: stored.id, revision: stored.revision },
              );
            }}
          />
        ) : draft !== undefined ? (
          <TemplateForm
            draft={draft}
            projectAvailable={projectRepo !== null}
            busy={busy}
            onChange={setDraft}
            onSave={() => save(draft)}
            onCancel={() => setDraft(undefined)}
          />
        ) : (
          <>
            <input
              ref={queryRef}
              class="text-input"
              type="search"
              placeholder="名前・本文で検索（↑ / ↓で選び、Enterで挿入）"
              aria-label="名前・本文で検索"
              value={query}
              onInput={(e) => {
                setQuery(e.currentTarget.value);
                setCursor(0);
              }}
            />
            {templates === undefined ? <p class="notice">定型文を読み込み中…</p> : null}
            {templates !== undefined && items.length === 0 ? (
              <p class="empty">
                {all.length === 0 ? '定型文はまだありません。' : '一致する定型文はありません。'}
              </p>
            ) : null}
            <div class="history-list" role="listbox" aria-label="定型文の一覧">
              {items.map((t, i) => (
                <div
                  key={`${t.scope}:${t.id}`}
                  class={i === index ? 'row selected' : 'row'}
                  role="option"
                  aria-selected={i === index}
                  onClick={() => {
                    setCursor(i);
                    setConfirmDelete(undefined);
                  }}
                  onDblClick={() => insert(t)}
                >
                  <span />
                  <span class="row-title">{templateLabel(t, all)}</span>
                  <span class="row-meta">{templateScopeLabel(t.scope)}</span>
                  <span class="row-sub">{preview(t.body)}</span>
                </div>
              ))}
            </div>
            {projectRepo === null ? (
              <p class="notice">
                この会話のリポジトリが分からないため、プロジェクト用の定型文は使えません。
              </p>
            ) : null}
          </>
        )}
        {notice === undefined ? null : <p class="notice">{notice}</p>}
        {error === undefined ? null : (
          <p class="error" role="alert">
            {error}
          </p>
        )}
        {draft === undefined && conflict === undefined ? (
          <div class="actions">
            <button
              type="button"
              class="btn primary"
              disabled={busy || selected === undefined}
              onClick={() => insert(selected)}
            >
              挿入
            </button>
            <button
              type="button"
              class="btn"
              disabled={busy}
              onClick={() => {
                setNotice(undefined);
                setDraft({ title: '', body: '', scope: 'personal' });
              }}
            >
              新規…
            </button>
            <button
              type="button"
              class="btn"
              disabled={busy || selected === undefined}
              onClick={() => {
                if (selected === undefined) return;
                setNotice(undefined);
                setDraft({ ...selected });
              }}
            >
              編集…
            </button>
            {bridge.browser === true ? null : (
              <button
                type="button"
                class="btn"
                disabled={busy || selected === undefined}
                onClick={() => {
                  if (selected !== undefined) remove(selected);
                }}
              >
                {selected !== undefined && confirmDelete === `${selected.scope}:${selected.id}`
                  ? 'もう一度押すと削除'
                  : '削除'}
              </button>
            )}
            <button type="button" class="btn" onClick={props.onClose}>
              閉じる
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function TemplateForm(props: {
  draft: Draft;
  projectAvailable: boolean;
  busy: boolean;
  onChange: (draft: Draft) => void;
  onSave: () => void;
  onCancel: () => void;
}): JSX.Element {
  const { draft } = props;
  const editing = draft.id !== undefined;
  const titleRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    titleRef.current?.focus();
  }, []);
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
        範囲
        <select
          class="text-input"
          value={draft.scope}
          // 範囲は編集で変えない（変えるときは作り直す）
          disabled={editing}
          onChange={(e) =>
            props.onChange({ ...draft, scope: e.currentTarget.value as McTemplateScope })
          }
        >
          <option value="personal">個人用（すべての会話）</option>
          <option value="project" disabled={!props.projectAvailable && draft.scope !== 'project'}>
            プロジェクト用（この会話のリポジトリ）
          </option>
        </select>
      </label>
      <label>
        本文（改行や行頭の/も、そのまま文字として挿入します）
        <textarea
          class="text-input composer-input"
          rows={8}
          value={draft.body}
          onInput={(e) => props.onChange({ ...draft, body: e.currentTarget.value })}
        />
      </label>
      <div class="actions">
        <button
          type="button"
          class="btn primary"
          disabled={props.busy || draft.title.trim() === '' || draft.body.trim() === ''}
          onClick={props.onSave}
        >
          {props.busy ? '保存中…' : '保存'}
        </button>
        <button type="button" class="btn" onClick={props.onCancel}>
          やめる
        </button>
      </div>
    </div>
  );
}

function ConflictView(props: {
  conflict: Conflict;
  busy: boolean;
  onReload: () => void;
  onOverwrite: () => void;
}): JSX.Element {
  const { stored, mine } = props.conflict;
  return (
    <div class="template-conflict">
      <p class="notice" role="alert">
        {stored === null
          ? 'この定型文は、編集している間に別の画面で削除されました。'
          : 'この定型文は、編集している間に別の画面で保存し直されました。'}
      </p>
      <div class="template-compare">
        <section>
          <h3>保存されている方{stored === null ? '' : `（版${String(stored.revision)}）`}</h3>
          {stored === null ? (
            <p class="empty">（削除済み）</p>
          ) : (
            <>
              <p>{stored.title}</p>
              <pre>{stored.body}</pre>
            </>
          )}
        </section>
        <section>
          <h3>自分の編集</h3>
          <p>{mine.title}</p>
          <pre>{mine.body}</pre>
        </section>
      </div>
      <div class="actions">
        <button type="button" class="btn" disabled={props.busy} onClick={props.onReload}>
          {stored === null ? '編集をやめる' : '保存されている方を読み直す'}
        </button>
        <button type="button" class="btn primary" disabled={props.busy} onClick={props.onOverwrite}>
          {stored === null ? '自分の編集で作り直す' : '自分の編集で上書きする'}
        </button>
      </div>
    </div>
  );
}
