import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import { formatSkillTime } from './logic';
import type {
  McForgeItem,
  McForgeListing,
  McForgeState,
  McIssueListing,
  McRunsSnapshot,
} from './protocol';

const STATE_LABELS: Record<McForgeState, string> = {
  open: '開',
  closed: '閉',
  merged: 'merge済',
};

/**
 * 本文の開閉と取り寄せの状態。キーは`<区分>:<Issue番号>`。ロードマップ・着手順・Issue一覧に同じ
 * 番号が並んでも、押した所だけを開閉する
 */
type BodyState = { body: string } | { error: string } | { loading: symbol };

/**
 * ブラウザー版のIssue・PR/MRとロードマップ（Issue #2519）。VS Code版はリンク先のサイトや
 * VS Codeの拡張で見るので出さない。取り寄せは拡張ホストが`gh` / `glab`で行い、画面は結果だけを
 * 受け取る。外部由来の文章はテキストとして出し、HTMLとして解釈しない。
 */
export function ForgeDialog(props: {
  bridge: Bridge;
  folders: McRunsSnapshot['folders'];
  onClose: () => void;
}): JSX.Element {
  const { bridge, folders } = props;
  const [folderIndex, setFolderIndex] = useState(0);
  const [reload, setReload] = useState(0);
  const [forge, setForge] = useState<McForgeListing | string | undefined>(undefined);
  const [roadmaps, setRoadmaps] = useState<McIssueListing | string | undefined>(undefined);
  const [bodies, setBodies] = useState<ReadonlyMap<string, BodyState>>(new Map());
  const boxRef = useRef<HTMLDivElement | null>(null);
  // フォルダーが減って選んでいた位置が無くなったら先頭へ戻す。stateも戻し、後でフォルダーが
  // 増えたときに選択が別のフォルダーへ飛ばないようにする
  const index = folderIndex < folders.length ? folderIndex : 0;
  const folder = folders[index]?.path;
  useEffect(() => {
    if (folderIndex !== index) {
      setFolderIndex(index);
    }
  }, [folderIndex, index]);

  useEffect(() => {
    boxRef.current?.focus();
  }, []);
  useEffect(() => {
    if (folder === undefined) {
      return;
    }
    let live = true;
    setForge(undefined);
    setRoadmaps(undefined);
    void bridge.forgeListing(folder).then((result) => {
      if (live) {
        setForge(
          result.ok && result.forge !== undefined
            ? result.forge
            : (result.error ?? '一覧を取り寄せられませんでした'),
        );
      }
    });
    void bridge.issueList(folder).then((result) => {
      if (live) {
        setRoadmaps(
          result.ok && result.issues !== undefined
            ? result.issues
            : (result.error ?? 'ロードマップを取り寄せられませんでした'),
        );
      }
    });
    return () => {
      live = false;
    };
  }, [bridge, folder, reload]);
  // 開いた本文はフォルダーを替えたときだけ閉じる（再読み込みでは閉じない）。閉じると、
  // 前のフォルダーへの要求の応答は下の`toggleBody`で捨てられる
  useEffect(() => {
    setBodies(new Map());
  }, [folder]);

  const toggleBody = (key: string, issue: number): void => {
    if (folder === undefined) {
      return;
    }
    if (bodies.has(key)) {
      setBodies((current) => {
        const next = new Map(current);
        next.delete(key);
        return next;
      });
      return;
    }
    const request = Symbol('body');
    setBodies((current) => new Map(current).set(key, { loading: request }));
    void bridge.forgeIssueBody(folder, issue).then((result) => {
      setBodies((current) => {
        // 閉じた後・開き直した後・フォルダーを替えた後に届いた応答は捨てる
        const pending = current.get(key);
        if (pending === undefined || !('loading' in pending) || pending.loading !== request) {
          return current;
        }
        return new Map(current).set(
          key,
          result.ok && result.issueBody !== undefined
            ? { body: result.issueBody }
            : { error: result.error ?? '本文を取り寄せられませんでした' },
        );
      });
    });
  };

  const now = Date.now();
  const bodyOf = (key: string): JSX.Element | null => {
    const state = bodies.get(key);
    if (state === undefined) {
      return null;
    }
    if ('loading' in state) {
      return <p class="notice">本文を取り寄せ中…</p>;
    }
    if ('error' in state) {
      return <p class="error">{state.error}</p>;
    }
    return <pre class="forge-body">{state.body === '' ? '（本文なし）' : state.body}</pre>;
  };
  const bodyButton = (key: string, issue: number): JSX.Element => (
    <button
      type="button"
      class="btn"
      aria-expanded={bodies.has(key)}
      onClick={() => toggleBody(key, issue)}
    >
      {bodies.has(key) ? '本文を閉じる' : '本文'}
    </button>
  );
  const itemRow = (item: McForgeItem, withBody: boolean): JSX.Element => (
    <li key={String(item.number)} class="forge-item">
      <div class="forge-row">
        <span class={`forge-state forge-${item.state}`}>
          {item.draft === true ? '下書き' : STATE_LABELS[item.state]}
        </span>
        <span class="row-title">
          #{String(item.number)} {item.title}
        </span>
        <span class="row-meta">
          {item.updatedAt === undefined ? '' : formatSkillTime(item.updatedAt, now)}
        </span>
        {withBody ? bodyButton(`issue:${String(item.number)}`, item.number) : null}
      </div>
      {withBody ? bodyOf(`issue:${String(item.number)}`) : null}
    </li>
  );
  const pullLabel = typeof forge === 'object' && forge.host === 'gitlab' ? 'MR' : 'PR';

  return (
    <div class="help" role="dialog" aria-label="Issue・PR/MR">
      <div class="help-box history-box forge-box" ref={boxRef} tabIndex={-1}>
        <h2>Issue・PR/MR</h2>
        <div class="forge-controls">
          {folders.length > 1 ? (
            <label>
              フォルダー{' '}
              <select
                value={String(index)}
                onChange={(e) => setFolderIndex(Number(e.currentTarget.value))}
              >
                {folders.map((f, i) => (
                  <option key={f.path} value={String(i)}>
                    {f.label}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <span class="notice">フォルダー: {folders[0]?.label ?? '（なし）'}</span>
          )}
          <button
            type="button"
            class="btn"
            disabled={folder === undefined}
            onClick={() => setReload((n) => n + 1)}
          >
            再読み込み
          </button>
        </div>
        {folder === undefined ? <p class="error">開いているフォルダーがありません。</p> : null}

        <section aria-label="ロードマップ">
          <h3>ロードマップ</h3>
          {roadmaps === undefined && folder !== undefined ? (
            <p class="notice">取り寄せ中…</p>
          ) : null}
          {typeof roadmaps === 'string' ? <p class="error">{roadmaps}</p> : null}
          {typeof roadmaps === 'object' && roadmaps.roadmaps.length === 0 ? (
            <p class="notice">roadmapラベルの開いているIssueはありません。</p>
          ) : null}
          {typeof roadmaps === 'object' ? (
            <ul class="forge-list">
              {roadmaps.roadmaps.map((roadmap) => (
                <li key={String(roadmap.number)} class="forge-item">
                  <div class="forge-row">
                    <span class="forge-state forge-open">roadmap</span>
                    <span class="row-title">
                      #{String(roadmap.number)} {roadmap.title}
                    </span>
                    {bodyButton(`roadmap:${String(roadmap.number)}`, roadmap.number)}
                  </div>
                  {roadmap.children.length === 0 ? null : (
                    <ol class="forge-order" aria-label="着手順">
                      {roadmap.children.map((child) => {
                        const key = `child:${String(roadmap.number)}:${String(child.number)}`;
                        return (
                          <li key={String(child.number)} class={child.checked ? 'sent' : ''}>
                            <div class="forge-row">
                              <span class="row-title">
                                {child.checked ? '✓ ' : ''}#{String(child.number)} {child.title}
                              </span>
                              {bodyButton(key, child.number)}
                            </div>
                            {bodyOf(key)}
                          </li>
                        );
                      })}
                    </ol>
                  )}
                  {bodyOf(`roadmap:${String(roadmap.number)}`)}
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        <section aria-label="Issue">
          <h3>Issue（更新順、20件まで）</h3>
          {forge === undefined && folder !== undefined ? <p class="notice">取り寄せ中…</p> : null}
          {typeof forge === 'string' ? <p class="error">{forge}</p> : null}
          {typeof forge === 'object' && forge.issuesError !== undefined ? (
            <p class="error">{forge.issuesError}</p>
          ) : null}
          {typeof forge === 'object' ? (
            <ul class="forge-list">{forge.issues.map((item) => itemRow(item, true))}</ul>
          ) : null}
        </section>

        <section aria-label={pullLabel}>
          <h3>{pullLabel}（更新順、20件まで）</h3>
          {typeof forge === 'object' && forge.pullsError !== undefined ? (
            <p class="error">{forge.pullsError}</p>
          ) : null}
          {typeof forge === 'object' ? (
            <ul class="forge-list">{forge.pulls.map((item) => itemRow(item, false))}</ul>
          ) : null}
        </section>

        <div class="actions">
          <button type="button" class="btn" onClick={props.onClose}>
            閉じる（Esc）
          </button>
        </div>
      </div>
    </div>
  );
}
