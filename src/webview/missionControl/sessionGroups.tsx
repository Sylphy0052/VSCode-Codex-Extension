/**
 * 会話のグループ（Issue #2398）。履歴ダイアログで行を選んでグループを作る・足す。グループで
 * 絞ると保存した順に並び、並べ替え・名前の変更・除外・グループの削除ができる。
 *
 * ホストが保存するのは名前と参照（`<provider>:<会話ID>`）の順序だけ。所属と閲覧可否は、
 * 表示のたびに今の履歴の一覧と突き合わせて決める。一覧に無い参照は消さずに「利用不可」と出す。
 * どのCLIにも送らない（会話を開くのは履歴ダイアログの既存の操作だけ）。
 */
import type { JSX } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import type { Bridge, ReplyResult } from './bridge';
import type { McHistoryItem, McSessionGroup } from './protocol';
import { joinGroup, moveRef } from './sessionGroupRefs';

/** 利用不可の参照の表示。会話IDは長いので先頭だけ。 */
function missingLabel(ref: string): string {
  const colon = ref.indexOf(':');
  const provider = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' }[
    ref.slice(0, colon)
  ];
  return `${provider ?? ref.slice(0, colon)}の会話 ${ref.slice(colon + 1, colon + 9)}`;
}

const PROVIDER_LABEL: Record<McHistoryItem['provider'], string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

/**
 * 履歴ダイアログのグループの欄。`checked`は一覧で選んだ行の参照、`groupId`は絞り込みに使う
 * グループ（空なら絞らない）。
 */
export function HistoryGroups(props: {
  bridge: Bridge;
  items: readonly McHistoryItem[];
  checked: readonly string[];
  onClearChecked: () => void;
  groupId: string;
  onGroupChange: (group: McSessionGroup | undefined) => void;
}): JSX.Element {
  const { bridge, items, checked } = props;
  const [groups, setGroups] = useState<McSessionGroup[]>([]);
  const [newName, setNewName] = useState('');
  const [rename, setRename] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | undefined>();

  const active = groups.find((g) => g.id === props.groupId);
  const { members, missing } = useMemo(
    () => (active === undefined ? { members: [], missing: [] } : joinGroup(active, items)),
    [active, items],
  );

  const apply = (result: ReplyResult, done: string): McSessionGroup[] | undefined => {
    const next = result.groups;
    if (next !== undefined) {
      setGroups(next);
      // 絞り込みに使うグループを最新の内容へ差し替える。消えていたら（別の画面で削除された
      // ときを含む）絞り込みを外す
      if (props.groupId !== '') {
        props.onGroupChange(next.find((g) => g.id === props.groupId));
      }
    }
    if (!result.ok) {
      setMessage({ error: true, text: result.error ?? 'グループを保存できませんでした' });
      return undefined;
    }
    setMessage({ error: false, text: done });
    return next;
  };

  useEffect(() => {
    void bridge.groups().then((result) => {
      if (result.ok) setGroups(result.groups ?? []);
      else setMessage({ error: true, text: result.error ?? 'グループを読み込めませんでした' });
    });
  }, [bridge]);

  const save = async (
    group: Pick<McSessionGroup, 'name' | 'refs'> & Partial<Pick<McSessionGroup, 'id' | 'revision'>>,
    done: string,
  ): Promise<McSessionGroup | undefined> => {
    setBusy(true);
    const result = await bridge.groupSave(group);
    setBusy(false);
    const next = apply(result, done);
    if (next === undefined) return undefined;
    return result.savedGroup;
  };

  const create = async (): Promise<void> => {
    const name = newName.trim();
    if (name === '' || checked.length === 0) return;
    const saved = await save({ name, refs: [...checked] }, `グループ「${name}」を作りました`);
    if (saved !== undefined) {
      setNewName('');
      props.onClearChecked();
      props.onGroupChange(saved);
    }
  };

  const addChecked = async (): Promise<void> => {
    if (active === undefined || checked.length === 0) return;
    const refs = [...active.refs, ...checked.filter((ref) => !active.refs.includes(ref))];
    const saved = await save(
      { id: active.id, revision: active.revision, name: active.name, refs },
      `「${active.name}」へ${String(refs.length - active.refs.length)}件足しました`,
    );
    if (saved !== undefined) props.onClearChecked();
  };

  const editRefs = (refs: string[], done: string): void => {
    if (active === undefined) return;
    void save({ id: active.id, revision: active.revision, name: active.name, refs }, done);
  };

  const commitRename = async (): Promise<void> => {
    const name = rename?.trim() ?? '';
    if (active === undefined || name === '' || name === active.name) {
      setRename(undefined);
      return;
    }
    const saved = await save(
      { id: active.id, revision: active.revision, name, refs: active.refs },
      `名前を「${name}」にしました`,
    );
    if (saved !== undefined) setRename(undefined);
  };

  const remove = async (): Promise<void> => {
    if (active === undefined) return;
    setBusy(true);
    const result = await bridge.groupDelete({ id: active.id, revision: active.revision });
    setBusy(false);
    if (apply(result, `グループ「${active.name}」を削除しました（履歴は残っています）`)) {
      props.onGroupChange(undefined);
    }
  };

  // 名前の入力欄のEnterで、ダイアログの「開く」が走らないようにする
  const stopEnter = (e: KeyboardEvent, run: () => void): void => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      run();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.stopPropagation();
    }
  };

  return (
    <div class="history-groups" aria-label="会話のグループ">
      <div class="history-groups-bar">
        <select
          class="text-input"
          aria-label="グループで絞る"
          value={props.groupId}
          onChange={(e) => props.onGroupChange(groups.find((g) => g.id === e.currentTarget.value))}
        >
          <option value="">グループで絞らない</option>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}（{String(g.refs.length)}件）
            </option>
          ))}
        </select>
        {active === undefined ? (
          <>
            <input
              class="text-input"
              type="text"
              placeholder="新しいグループの名前"
              aria-label="新しいグループの名前"
              value={newName}
              onInput={(e) => setNewName(e.currentTarget.value)}
              onKeyDown={(e) => stopEnter(e, () => void create())}
            />
            <button
              type="button"
              class="btn"
              disabled={busy || checked.length === 0 || newName.trim() === ''}
              onClick={() => void create()}
            >
              選んだ{String(checked.length)}件でグループを作る
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              class="btn"
              disabled={busy || checked.every((ref) => active.refs.includes(ref))}
              onClick={() => void addChecked()}
            >
              選んだ会話を足す
            </button>
            {rename === undefined ? (
              <button
                type="button"
                class="btn"
                disabled={busy}
                onClick={() => setRename(active.name)}
              >
                名前を変える
              </button>
            ) : (
              <>
                <input
                  class="text-input"
                  type="text"
                  aria-label="グループの名前"
                  value={rename}
                  onInput={(e) => setRename(e.currentTarget.value)}
                  onKeyDown={(e) => stopEnter(e, () => void commitRename())}
                />
                <button
                  type="button"
                  class="btn"
                  disabled={busy}
                  onClick={() => void commitRename()}
                >
                  名前を保存
                </button>
              </>
            )}
            <button type="button" class="btn" disabled={busy} onClick={() => void remove()}>
              グループを削除
            </button>
          </>
        )}
      </div>
      {active === undefined ? null : (
        <ol class="history-group-members" aria-label={`「${active.name}」の会話`}>
          {members.map((member, i) => (
            <li key={member.ref} class={member.item === undefined ? 'missing' : undefined}>
              <span class="member-title">
                {member.item === undefined
                  ? `${missingLabel(member.ref)}（利用不可: 今の履歴の一覧にありません）`
                  : `${PROVIDER_LABEL[member.item.provider]} · ${member.item.title} · ${member.item.repoLabel}`}
              </span>
              <button
                type="button"
                class="btn"
                aria-label="上へ"
                disabled={busy || i === 0}
                onClick={() => editRefs(moveRef(active.refs, i, -1), '並べ替えました')}
              >
                ↑
              </button>
              <button
                type="button"
                class="btn"
                aria-label="下へ"
                disabled={busy || i === members.length - 1}
                onClick={() => editRefs(moveRef(active.refs, i, 1), '並べ替えました')}
              >
                ↓
              </button>
              <button
                type="button"
                class="btn"
                disabled={busy}
                onClick={() =>
                  editRefs(
                    active.refs.filter((ref) => ref !== member.ref),
                    'グループから外しました（履歴は残っています）',
                  )
                }
              >
                外す
              </button>
            </li>
          ))}
          {members.length === 0 ? <li class="empty">このグループに会話はありません。</li> : null}
        </ol>
      )}
      {active !== undefined && missing.length > 0 ? (
        <p class="notice">
          {String(missing.length)}
          件は今の履歴の一覧に無いため開けません。参照は残しています（CLIの記録が戻れば開けます）。
        </p>
      ) : null}
      {message === undefined ? null : (
        <p class={message.error ? 'error' : 'notice'} role={message.error ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
    </div>
  );
}
