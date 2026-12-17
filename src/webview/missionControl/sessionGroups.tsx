/**
 * 会話のグループ（Issue #2398）。履歴ダイアログで行を選んでグループを作る・足す。グループで
 * 絞ると保存した順に並び、並べ替え・名前の変更・除外・グループの削除ができる。
 *
 * ホストが保存するのは名前と参照（`<provider>:<会話ID>`）の順序だけ。所属と閲覧可否は、
 * 表示のたびに今の履歴の一覧と突き合わせて決める。一覧に無い参照は消さずに「利用不可」と出す。
 * どのCLIにも送らない（会話を開くのは履歴ダイアログの既存の操作だけ）。
 */
import type { JSX } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Bridge, ReplyResult } from './bridge';
import type { McHistoryItem, McSessionGroup } from './protocol';
import { joinGroup, moveRef, type GroupMember } from './sessionGroupRefs';

const PROVIDER_LABEL: Record<McHistoryItem['provider'], string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

/** 利用不可の参照の表示。会話IDは長いので先頭だけ。 */
function missingLabel(ref: string): string {
  const colon = ref.indexOf(':');
  const provider = ref.slice(0, colon);
  const label = (PROVIDER_LABEL as Record<string, string | undefined>)[provider] ?? provider;
  return `${label}の会話 ${ref.slice(colon + 1, colon + 9)}`;
}

type GroupDraft = Pick<McSessionGroup, 'name' | 'refs'> &
  Partial<Pick<McSessionGroup, 'id' | 'revision'>>;

interface GroupMessage {
  error: boolean;
  text: string;
}

/**
 * グループの一覧と保存・削除。返事を待つ間は`busy`で操作を止める。返事が着いたときの絞り込みは
 * 送った時点ではなく今のグループIDで差し替える（待つ間に選び直された場合に備える）。
 */
function useSessionGroups(
  bridge: Bridge,
  groupId: string,
  onGroupChange: (group: McSessionGroup | undefined) => void,
): {
  groups: McSessionGroup[];
  busy: boolean;
  message: GroupMessage | undefined;
  save: (group: GroupDraft, done: string) => Promise<McSessionGroup | undefined>;
  remove: (group: McSessionGroup, done: string) => Promise<boolean>;
} {
  const [groups, setGroups] = useState<McSessionGroup[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<GroupMessage | undefined>();
  const groupIdRef = useRef(groupId);
  groupIdRef.current = groupId;
  const onGroupChangeRef = useRef(onGroupChange);
  onGroupChangeRef.current = onGroupChange;

  const replace = (next: McSessionGroup[]): void => {
    setGroups(next);
    // 絞り込みに使うグループを最新の内容へ差し替える。消えていたら（別の画面で削除された
    // ときを含む）絞り込みを外す
    if (groupIdRef.current !== '') {
      onGroupChangeRef.current(next.find((g) => g.id === groupIdRef.current));
    }
  };

  useEffect(() => {
    void bridge
      .groups()
      .catch((): ReplyResult => ({ ok: false }))
      .then((result) => {
        if (result.ok) setGroups(result.groups ?? []);
        else setMessage({ error: true, text: result.error ?? 'グループを読み込めませんでした' });
      });
  }, [bridge]);

  /** 返事を反映する。失敗で一覧が付いていなければ（時間切れなど）読み直して画面を合わせる。 */
  const run = async (
    send: () => Promise<ReplyResult>,
    done: string,
    failed: string,
  ): Promise<ReplyResult> => {
    setBusy(true);
    try {
      const result = await send().catch((): ReplyResult => ({ ok: false, error: failed }));
      if (result.groups !== undefined) replace(result.groups);
      if (result.ok) {
        setMessage({ error: false, text: done });
        return result;
      }
      setMessage({ error: true, text: result.error ?? failed });
      if (result.groups === undefined) {
        const latest = await bridge.groups().catch((): ReplyResult => ({ ok: false }));
        if (latest.ok) replace(latest.groups ?? []);
      }
      return result;
    } finally {
      setBusy(false);
    }
  };

  return {
    groups,
    busy,
    message,
    save: async (group, done) => {
      const result = await run(
        () => bridge.groupSave(group),
        done,
        'グループを保存できませんでした',
      );
      return result.ok ? result.savedGroup : undefined;
    },
    remove: async (group, done) => {
      const result = await run(
        () => bridge.groupDelete({ id: group.id, revision: group.revision }),
        done,
        'グループを削除できませんでした',
      );
      return result.ok;
    },
  };
}

// 名前の入力欄のEnterで、ダイアログの「開く」が走らないようにする
function stopEnter(e: KeyboardEvent, run: () => void): void {
  if (e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    e.stopPropagation();
    run();
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.stopPropagation();
  }
}

/** グループの会話の並び。並べ替え・外すは参照の配列を作り直して`onEdit`へ渡す。 */
function GroupMembers(props: {
  group: McSessionGroup;
  members: readonly GroupMember[];
  busy: boolean;
  onEdit: (refs: string[], done: string) => void;
}): JSX.Element {
  const { group, members, busy, onEdit } = props;
  return (
    <ol class="history-group-members" aria-label={`「${group.name}」の会話`}>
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
            onClick={() => onEdit(moveRef(group.refs, i, -1), '並べ替えました')}
          >
            ↑
          </button>
          <button
            type="button"
            class="btn"
            aria-label="下へ"
            disabled={busy || i === members.length - 1}
            onClick={() => onEdit(moveRef(group.refs, i, 1), '並べ替えました')}
          >
            ↓
          </button>
          <button
            type="button"
            class="btn"
            disabled={busy}
            onClick={() =>
              onEdit(
                group.refs.filter((ref) => ref !== member.ref),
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
  );
}

/** 一覧に無い参照の数の知らせ。一覧が上限で切られているときは、その可能性も書く。 */
function MissingNotice(props: { count: number; omitted: number }): JSX.Element | null {
  if (props.count === 0) return null;
  const reason =
    props.omitted > 0
      ? '今の履歴の一覧に無いため開けません（一覧は件数の上限で切られているため、古い会話は載っていないことがあります）。'
      : '今の履歴の一覧に無いため開けません。';
  return (
    <p class="notice">
      {String(props.count)}件は{reason}
      参照は残しています（CLIの記録が戻れば開けます）。
    </p>
  );
}

/** 選んだグループの操作（足す・名前を変える・削除）。 */
function ActiveGroupActions(props: {
  group: McSessionGroup;
  checked: readonly string[];
  busy: boolean;
  onAdd: () => void;
  onRename: (name: string) => Promise<boolean>;
  onRemove: () => void;
}): JSX.Element {
  const { group, checked, busy } = props;
  const [rename, setRename] = useState<string | undefined>(undefined);
  const commit = async (): Promise<void> => {
    if (busy) return;
    const name = rename?.trim() ?? '';
    if (name === '' || name === group.name || (await props.onRename(name))) setRename(undefined);
  };
  return (
    <>
      <button
        type="button"
        class="btn"
        disabled={busy || checked.every((ref) => group.refs.includes(ref))}
        onClick={props.onAdd}
      >
        選んだ会話を足す
      </button>
      {rename === undefined ? (
        <button type="button" class="btn" disabled={busy} onClick={() => setRename(group.name)}>
          名前を変える
        </button>
      ) : (
        <>
          <input
            class="text-input"
            type="text"
            aria-label="グループの名前"
            value={rename}
            disabled={busy}
            onInput={(e) => setRename(e.currentTarget.value)}
            onKeyDown={(e) => stopEnter(e, () => void commit())}
          />
          <button type="button" class="btn" disabled={busy} onClick={() => void commit()}>
            名前を保存
          </button>
        </>
      )}
      <button type="button" class="btn" disabled={busy} onClick={props.onRemove}>
        グループを削除
      </button>
    </>
  );
}

/** 履歴ダイアログで選んだ行の参照と、絞り込みに使うグループ。 */
export function useGroupSelection(): {
  checked: string[];
  toggleChecked: (ref: string, on: boolean) => void;
  clearChecked: () => void;
  group: McSessionGroup | undefined;
  setGroup: (group: McSessionGroup | undefined) => void;
} {
  const [checked, setChecked] = useState<string[]>([]);
  const [group, setGroup] = useState<McSessionGroup | undefined>(undefined);
  return {
    checked,
    toggleChecked: (ref, on) =>
      setChecked((prev) =>
        on ? [...prev.filter((r) => r !== ref), ref] : prev.filter((r) => r !== ref),
      ),
    clearChecked: () => setChecked([]),
    group,
    setGroup,
  };
}

/**
 * 履歴ダイアログのグループの欄。`checked`は一覧で選んだ行の参照、`groupId`は絞り込みに使う
 * グループ（空なら絞らない）。`omitted`は履歴の一覧が上限で切った件数。
 */
export function HistoryGroups(props: {
  bridge: Bridge;
  items: readonly McHistoryItem[];
  omitted: number;
  checked: readonly string[];
  onClearChecked: () => void;
  groupId: string;
  onGroupChange: (group: McSessionGroup | undefined) => void;
}): JSX.Element {
  const { items, checked, onGroupChange } = props;
  const { groups, busy, message, save, remove } = useSessionGroups(
    props.bridge,
    props.groupId,
    onGroupChange,
  );
  const [newName, setNewName] = useState('');

  const active = groups.find((g) => g.id === props.groupId);
  const { members, missing } = useMemo(
    () => (active === undefined ? { members: [], missing: [] } : joinGroup(active, items)),
    [active, items],
  );

  const create = async (): Promise<void> => {
    const name = newName.trim();
    if (busy || name === '' || checked.length === 0) return;
    const saved = await save({ name, refs: [...checked] }, `グループ「${name}」を作りました`);
    if (saved !== undefined) {
      setNewName('');
      props.onClearChecked();
      onGroupChange(saved);
    }
  };

  const update = (
    group: McSessionGroup,
    change: Partial<GroupDraft>,
    done: string,
  ): Promise<McSessionGroup | undefined> =>
    save(
      { id: group.id, revision: group.revision, name: group.name, refs: group.refs, ...change },
      done,
    );

  const addChecked = async (group: McSessionGroup): Promise<void> => {
    const refs = [...group.refs, ...checked.filter((ref) => !group.refs.includes(ref))];
    const added = String(refs.length - group.refs.length);
    if ((await update(group, { refs }, `「${group.name}」へ${added}件足しました`)) !== undefined) {
      props.onClearChecked();
    }
  };

  const removeGroup = async (group: McSessionGroup): Promise<void> => {
    if (await remove(group, `グループ「${group.name}」を削除しました（履歴は残っています）`)) {
      onGroupChange(undefined);
    }
  };

  return (
    <div class="history-groups" aria-label="会話のグループ">
      <div class="history-groups-bar">
        <select
          class="text-input"
          aria-label="グループで絞る"
          value={props.groupId}
          disabled={busy}
          onChange={(e) => onGroupChange(groups.find((g) => g.id === e.currentTarget.value))}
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
          <ActiveGroupActions
            key={active.id}
            group={active}
            checked={checked}
            busy={busy}
            onAdd={() => void addChecked(active)}
            onRename={async (name) =>
              (await update(active, { name }, `名前を「${name}」にしました`)) !== undefined
            }
            onRemove={() => void removeGroup(active)}
          />
        )}
      </div>
      {active === undefined ? null : (
        <GroupMembers
          group={active}
          members={members}
          busy={busy}
          onEdit={(refs, done) => void update(active, { refs }, done)}
        />
      )}
      {active === undefined ? null : (
        <MissingNotice count={missing.length} omitted={props.omitted} />
      )}
      {message === undefined ? null : (
        <p class={message.error ? 'error' : 'notice'} role={message.error ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
    </div>
  );
}
