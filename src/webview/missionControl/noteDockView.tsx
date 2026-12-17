import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { formatSkillTime } from './logic';
import {
  parseNoteDockConfig,
  parseNoteDockListing,
  parseNoteDockNote,
  type NoteDockConfig,
  type NoteDockListing,
  type NoteDockNote,
  type NoteDockRaw,
  type NoteDockRequest,
} from './noteDock';

/** NoteDockの検索語の上限（`webapp/notedock.js`の`QUERY_LIMIT`と同じ） */
export const NOTEDOCK_QUERY_LIMIT = 200;

type BodyState = { id: number } & (
  { note: NoteDockNote } | { error: string } | { loading: symbol }
);

/**
 * ブラウザー版のNoteDock欄（Issue #2519）。一覧・検索・本文の表示だけで、ノートの作成・編集は
 * しない。取り寄せはWebUIのサーバーが登録済みのプロジェクトの範囲で行う。本文はMarkdownの原文を
 * テキストとして出し、HTMLとして解釈しない。
 */
export function NoteDockDialog(props: {
  fetch: (request: NoteDockRequest) => Promise<NoteDockRaw>;
  onClose: () => void;
}): JSX.Element {
  const { fetch } = props;
  const [config, setConfig] = useState<NoteDockConfig | string | undefined>(undefined);
  const [project, setProject] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [reload, setReload] = useState(0);
  /** 設定を受け取った回数。一覧は設定が届くたびに取り直す（再読み込みで古い設定のまま取りに行かない） */
  const [loaded, setLoaded] = useState(0);
  const [listing, setListing] = useState<NoteDockListing | string | undefined>(undefined);
  const [body, setBody] = useState<BodyState | undefined>(undefined);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const enabled = typeof config === 'object' && config.enabled;

  useEffect(() => {
    boxRef.current?.focus();
  }, []);
  // 設定は開いたときと再読み込みのときに読み直す（拡張の設定の変更をReloadなしで拾う）
  useEffect(() => {
    let live = true;
    void fetch({ kind: 'config' }).then((raw) => {
      if (!live) {
        return;
      }
      const result = parseNoteDockConfig(raw);
      setConfig(result.ok ? result.value : result.error);
      setLoaded((n) => n + 1);
    });
    return () => {
      live = false;
    };
  }, [fetch, reload]);
  // 選んでいたプロジェクトが設定から消えたら「全プロジェクト」として扱い、stateも戻す。
  // 一覧はこの派生値で取るので、消えたIDで1回取りに行くことは無い
  const selected =
    project !== null &&
    typeof config === 'object' &&
    config.projects.some((entry) => entry.id === project)
      ? project
      : null;
  useEffect(() => {
    if (typeof config === 'object' && selected !== project) {
      setProject(selected);
    }
  }, [config, project, selected]);
  useEffect(() => {
    if (!enabled) {
      return;
    }
    let live = true;
    setListing(undefined);
    void fetch({ kind: 'list', project: selected, query }).then((raw) => {
      if (!live) {
        return;
      }
      const result = parseNoteDockListing(raw);
      setListing(result.ok ? result.value : result.error);
    });
    return () => {
      live = false;
    };
  }, [fetch, enabled, selected, query, loaded]);
  // 一覧を取り直したら開いていた本文を閉じる。前の要求の応答は下の`toggleBody`で捨てる
  useEffect(() => {
    setBody(undefined);
  }, [selected, query, reload]);
  // 閉じた後に届いた本文は捨てる
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  const toggleBody = (id: number): void => {
    if (body?.id === id) {
      setBody(undefined);
      return;
    }
    const request = Symbol('note');
    setBody({ id, loading: request });
    void fetch({ kind: 'item', id }).then((raw) => {
      if (!mounted.current) {
        return;
      }
      const result = parseNoteDockNote(raw);
      setBody((current) => {
        // 閉じた後・別のノートを開いた後に届いた応答は捨てる
        if (current === undefined || !('loading' in current) || current.loading !== request) {
          return current;
        }
        return result.ok ? { id, note: result.value } : { id, error: result.error };
      });
    });
  };

  const now = Date.now();
  const bodyOf = (id: number): JSX.Element | null => {
    if (body?.id !== id) {
      return null;
    }
    if ('loading' in body) {
      return <p class="notice">本文を取り寄せ中…</p>;
    }
    if ('error' in body) {
      return <p class="error">{body.error}</p>;
    }
    return (
      <div>
        <pre class="forge-body">{body.note.body === '' ? '（本文なし）' : body.note.body}</pre>
        {body.note.truncated ? (
          <p class="notice">長いため途中までを表示しています。続きはNoteDockで開いてください。</p>
        ) : null}
      </div>
    );
  };

  const submit = (event: Event): void => {
    event.preventDefault();
    setQuery(draft.trim());
  };

  return (
    <div class="help" role="dialog" aria-label="NoteDock">
      <div class="help-box history-box forge-box" ref={boxRef} tabIndex={-1}>
        <h2>NoteDock</h2>
        {config === undefined ? <p class="notice">設定を読み込み中…</p> : null}
        {typeof config === 'string' ? <p class="error">{config}</p> : null}
        {typeof config === 'object' && !config.enabled ? (
          <p class="notice">
            NoteDockの接続先が未設定です。VS Codeの設定 agent.missionControl.noteDockApiUrl
            に接続先を入れてください。
          </p>
        ) : null}
        {enabled ? (
          <form class="forge-controls" role="search" onSubmit={submit}>
            <label>
              プロジェクト{' '}
              <select
                value={selected === null ? '' : String(selected)}
                onChange={(e) => {
                  const value = e.currentTarget.value;
                  setProject(value === '' ? null : Number(value));
                }}
              >
                <option value="">全プロジェクト</option>
                {config.projects.map((entry) => (
                  <option key={String(entry.id)} value={String(entry.id)}>
                    {entry.name}
                  </option>
                ))}
              </select>
            </label>
            <input
              type="search"
              aria-label="キーワード"
              placeholder="タイトルと本文を検索"
              maxLength={NOTEDOCK_QUERY_LIMIT}
              value={draft}
              onInput={(e) => setDraft(e.currentTarget.value)}
            />
            <button type="submit" class="btn">
              検索
            </button>
            {query === '' ? null : (
              <button
                type="button"
                class="btn"
                onClick={() => {
                  setDraft('');
                  setQuery('');
                }}
              >
                検索をやめる
              </button>
            )}
            <button type="button" class="btn" onClick={() => setReload((n) => n + 1)}>
              再読み込み
            </button>
          </form>
        ) : null}
        {enabled && config.projects.length === 0 ? (
          <p class="notice">
            表示するプロジェクトが登録されていません。設定 agent.missionControl.noteDockProjects
            に表示名とプロジェクトIDを入れてください。
          </p>
        ) : null}

        {enabled ? (
          <section aria-label="ノート">
            <h3>
              {query === '' ? 'ノート' : `「${query}」の検索結果`}
              {typeof listing === 'object' ? `（更新順、${String(listing.limit)}件まで）` : ''}
            </h3>
            {listing === undefined ? <p class="notice">取り寄せ中…</p> : null}
            {typeof listing === 'string' ? <p class="error">{listing}</p> : null}
            {typeof listing === 'object' && listing.guest ? (
              <p class="notice">
                トークンが未設定のため、ゲストとして見えるノートだけを表示しています。
              </p>
            ) : null}
            {typeof listing === 'object' && listing.items.length === 0 ? (
              <p class="notice">
                {query === '' ? 'ノートはありません。' : '一致するノートはありません。'}
              </p>
            ) : null}
            {typeof listing === 'object' ? (
              <ul class="forge-list">
                {listing.items.map((item) => (
                  <li key={String(item.id)} class="forge-item">
                    <div class="forge-row">
                      <span class="row-title">{item.title === '' ? '（無題）' : item.title}</span>
                      <span class="row-meta">
                        {item.project}
                        {item.project === '' ? '' : ' '}
                        {formatSkillTime(Date.parse(item.updated), now)}
                      </span>
                      <button
                        type="button"
                        class="btn"
                        aria-expanded={body?.id === item.id}
                        onClick={() => toggleBody(item.id)}
                      >
                        {body?.id === item.id ? '本文を閉じる' : '本文'}
                      </button>
                      {item.url === undefined ? null : (
                        <a class="btn" href={item.url} target="_blank" rel="noopener noreferrer">
                          NoteDockで開く
                        </a>
                      )}
                    </div>
                    {bodyOf(item.id)}
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        ) : null}

        <div class="actions">
          <button type="button" class="btn" onClick={props.onClose}>
            閉じる（Esc）
          </button>
        </div>
      </div>
    </div>
  );
}
