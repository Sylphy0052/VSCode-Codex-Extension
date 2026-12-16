import { describe, expect, it } from 'vitest';
import {
  MAX_TEMPLATE_TOTAL_CHARS,
  MAX_TEMPLATES_PER_SCOPE,
  TEMPLATE_BODY_MAX,
  TEMPLATES_DROPPED_KEY,
  TEMPLATES_STATE_KEY,
  TemplateStore,
  deleteTemplate,
  listTemplates,
  parseTemplateInput,
  readTemplateState,
  saveTemplate,
  templateRepoKey,
  type TemplateState,
} from '../../src/view/missionControlTemplates';

const REPO = '/home/u/repo';
const EMPTY: TemplateState = { personal: [], projects: {} };
let counter = 0;
const nextId = (): string => `id${String(++counter)}`;

function mustOk(change: ReturnType<typeof saveTemplate>): TemplateState {
  if (!change.ok) throw new Error(JSON.stringify(change));
  return change.state;
}

describe('parseTemplateInput', () => {
  it('タイトルを1行にし、本文の改行をそろえる', () => {
    expect(
      parseTemplateInput({ title: ' a\n b ', body: '/clear\r\n次\0', scope: 'personal' }),
    ).toEqual({ title: 'a b', body: '/clear\n次', scope: 'personal' });
  });

  it('不正な入力は理由の文を返す', () => {
    expect(parseTemplateInput(null)).toBe('定型文の内容が不正です');
    expect(parseTemplateInput({ title: ' ', body: 'x', scope: 'personal' })).toBe(
      '名前を入れてください',
    );
    expect(typeof parseTemplateInput({ title: 'a', body: '  ', scope: 'personal' })).toBe('string');
    expect(parseTemplateInput({ title: 'a', body: 'x', scope: 'other' })).toBe(
      '個人用かプロジェクト用を選んでください',
    );
    expect(parseTemplateInput({ id: 'x', title: 'a', body: 'x', scope: 'personal' })).toBe(
      '定型文の版が不正です',
    );
  });
});

describe('templateRepoKey', () => {
  it('不明・空・制御文字のrepoKeyはプロジェクト用に使わない', () => {
    expect(templateRepoKey(REPO)).toBe(REPO);
    expect(templateRepoKey('(unknown)')).toBeUndefined();
    expect(templateRepoKey('')).toBeUndefined();
    expect(templateRepoKey('/a\nb')).toBeUndefined();
    expect(templateRepoKey(undefined)).toBeUndefined();
  });
});

describe('saveTemplate / listTemplates', () => {
  it('同名の個人用とプロジェクト用を作れ、一覧はそのrepoの分だけ出す', () => {
    let state = mustOk(
      saveTemplate(EMPTY, { title: '依頼', body: 'P', scope: 'personal' }, REPO, 1, nextId),
    );
    state = mustOk(
      saveTemplate(state, { title: '依頼', body: 'Q', scope: 'project' }, REPO, 2, nextId),
    );
    const listed = listTemplates(state, REPO);
    expect(listed.map((t) => [t.title, t.scope, t.revision])).toEqual([
      ['依頼', 'personal', 1],
      ['依頼', 'project', 1],
    ]);
    expect(listTemplates(state, '/other').map((t) => t.scope)).toEqual(['personal']);
    expect(listTemplates(state, undefined).map((t) => t.scope)).toEqual(['personal']);
  });

  it('repoKeyが使えない会話ではプロジェクト用を保存しない', () => {
    const change = saveTemplate(EMPTY, { title: 'a', body: 'b', scope: 'project' }, '(unknown)', 1);
    expect(change).toEqual({ ok: false, error: 'この会話ではプロジェクト用の定型文を使えません' });
  });

  it('編集は版を照合して1つ増やし、古い版なら保存されている方を返す', () => {
    const state = mustOk(
      saveTemplate(EMPTY, { title: 'a', body: 'b', scope: 'personal' }, undefined, 1, () => 'x'),
    );
    const edited = mustOk(
      saveTemplate(
        state,
        { id: 'x', revision: 1, title: 'a', body: 'B2', scope: 'personal' },
        undefined,
        5,
      ),
    );
    expect(edited.personal[0]).toMatchObject({ body: 'B2', revision: 2, updatedAt: 5 });
    const stale = saveTemplate(
      edited,
      { id: 'x', revision: 1, title: 'a', body: 'B3', scope: 'personal' },
      undefined,
      6,
    );
    expect(stale).toEqual({ ok: false, conflict: edited.personal[0] });
  });

  it('消えた定型文の編集は競合（null）にする', () => {
    expect(
      saveTemplate(
        EMPTY,
        { id: 'gone', revision: 1, title: 'a', body: 'b', scope: 'personal' },
        undefined,
        1,
      ),
    ).toEqual({ ok: false, conflict: null });
  });

  it('1つの範囲の件数に上限がある', () => {
    const personal = Array.from({ length: MAX_TEMPLATES_PER_SCOPE }, (_, i) => ({
      id: `t${String(i)}`,
      title: 't',
      body: 'b',
      scope: 'personal' as const,
      revision: 1,
      updatedAt: 0,
    }));
    const change = saveTemplate(
      { personal, projects: {} },
      { title: 'a', body: 'b', scope: 'personal' },
      undefined,
      1,
    );
    expect(change.ok).toBe(false);
  });
});

describe('deleteTemplate', () => {
  const state = mustOk(
    saveTemplate(EMPTY, { title: 'a', body: 'b', scope: 'project' }, REPO, 1, () => 'p'),
  );

  it('版が合えば消し、空になったプロジェクトのキーも消す', () => {
    expect(deleteTemplate(state, 'p', 'project', 1, REPO)).toEqual({ ok: true, state: EMPTY });
  });

  it('版が違えば消さない', () => {
    expect(deleteTemplate(state, 'p', 'project', 2, REPO)).toEqual({
      ok: false,
      conflict: state.projects[REPO]?.[0],
    });
  });

  it('指定が不正なら理由を返す', () => {
    expect(deleteTemplate(state, 1, 'project', 1, REPO)).toEqual({
      ok: false,
      error: '定型文の指定が不正です',
    });
  });
});

describe('readTemplateState', () => {
  it('壊れた要素・idの重複・使えないrepoKeyを捨て、範囲は置き場所で決める', () => {
    const ok = { id: 'a', title: 't', body: 'b', revision: 1, updatedAt: 1, scope: 'project' };
    const state = readTemplateState({
      personal: [ok, ok, { id: 'b', title: '', body: 'x', revision: 1 }, 'junk'],
      projects: {
        [REPO]: [
          { ...ok, revision: 0 },
          { ...ok, id: 'c' },
        ],
        '(unknown)': [ok],
      },
    });
    expect(state.personal.map((t) => [t.id, t.scope])).toEqual([['a', 'personal']]);
    expect(Object.keys(state.projects)).toEqual([REPO]);
    expect(state.projects[REPO]?.map((t) => t.id)).toEqual(['c']);
    expect(readTemplateState('x')).toEqual(EMPTY);
  });
});

describe('本文の文字と合計の上限', () => {
  it('改行・タブは残し、ほかの制御文字と向きを変える文字を外す', () => {
    expect(
      parseTemplateInput({ title: 'a', body: 'x\ty\u0007\u202ez\nw', scope: 'personal' }),
    ).toMatchObject({ body: 'x\tyz\nw' });
  });

  it('合計の文字数が上限を超える保存は断り、減らす編集は通す', () => {
    const count = Math.ceil(MAX_TEMPLATE_TOTAL_CHARS / TEMPLATE_BODY_MAX);
    const personal = Array.from({ length: count }, (_, i) => ({
      id: `t${String(i)}`,
      title: 't',
      body: 'b'.repeat(TEMPLATE_BODY_MAX),
      scope: 'personal' as const,
      revision: 1,
      updatedAt: 0,
    }));
    const full = { personal, projects: {} };
    const add = saveTemplate(full, { title: 'a', body: 'b', scope: 'personal' }, undefined, 1);
    expect(add).toMatchObject({ ok: false });
    const shrink = saveTemplate(
      full,
      { id: 't0', revision: 1, title: 't', body: 'short', scope: 'personal' },
      undefined,
      1,
    );
    expect(shrink.ok).toBe(true);
  });
});

describe('原型のキー', () => {
  it('`__proto__`のrepoKeyでも原型を書き換えず、自分の一覧として扱う', () => {
    const state = mustOk(
      saveTemplate(EMPTY, { title: 'a', body: 'b', scope: 'project' }, '__proto__', 1, () => 'x'),
    );
    const reread = readTemplateState(JSON.parse(JSON.stringify(state)));
    expect(Object.getPrototypeOf(reread.projects)).toBe(Object.prototype);
    expect(listTemplates(reread, '__proto__').map((t) => t.id)).toEqual(['x']);
    expect(listTemplates(EMPTY, '__proto__')).toEqual([]);
    expect(listTemplates(EMPTY, 'constructor')).toEqual([]);
  });
});

describe('TemplateStore', () => {
  it('続けて届いた保存を直列にし、両方を残す', async () => {
    const data = new Map<string, unknown>();
    const memento = {
      get: (k: string): unknown => data.get(k),
      update: async (k: string, v: unknown): Promise<void> => {
        await Promise.resolve();
        data.set(k, v);
      },
    };
    const store = new TemplateStore(memento, () => 10);
    await Promise.all([
      store.save({ title: 'a', body: '1', scope: 'personal' }, undefined),
      store.save({ title: 'b', body: '2', scope: 'project' }, REPO),
    ]);
    expect(store.list(REPO).map((t) => t.title)).toEqual(['a', 'b']);
    expect(data.has(TEMPLATES_STATE_KEY)).toBe(true);
  });

  it('書き込みに失敗したら失敗を返し、後続の保存は止めない', async () => {
    const data = new Map<string, unknown>();
    let fail = true;
    const memento = {
      get: (k: string): unknown => data.get(k),
      update: async (k: string, v: unknown): Promise<void> => {
        await Promise.resolve();
        if (fail) throw new Error('disk full');
        data.set(k, v);
      },
    };
    const store = new TemplateStore(memento, () => 10);
    const first = await store.save({ title: 'a', body: '1', scope: 'personal' }, undefined);
    expect(first).toEqual({ ok: false, error: '定型文を保存できませんでした' });
    fail = false;
    const second = await store.save({ title: 'b', body: '2', scope: 'personal' }, undefined);
    expect(second.ok).toBe(true);
    expect(store.list(undefined).map((t) => t.title)).toEqual(['b']);
  });

  it('読むときに捨てた要素があれば、書き戻す前に元の値を退避する', async () => {
    const raw = {
      personal: [
        { id: 'x', title: 'ok', body: 'b', scope: 'personal', revision: 1, updatedAt: 1 },
        { broken: true },
      ],
      projects: {},
    };
    const data = new Map<string, unknown>([[TEMPLATES_STATE_KEY, raw]]);
    const memento = {
      get: (k: string): unknown => data.get(k),
      update: (k: string, v: unknown): Promise<void> => {
        data.set(k, v);
        return Promise.resolve();
      },
    };
    const store = new TemplateStore(memento, () => 10);
    const change = await store.save({ title: 'n', body: '1', scope: 'personal' }, undefined);
    expect(change.ok).toBe(true);
    expect(data.get(TEMPLATES_DROPPED_KEY)).toEqual([raw]);
    // 捨てる要素が無くなった後の保存では、退避を足さない
    await store.save({ title: 'm', body: '2', scope: 'personal' }, undefined);
    expect(data.get(TEMPLATES_DROPPED_KEY)).toEqual([raw]);
  });

  it.each([
    ['個人用が配列でない', { personal: 'x', projects: {} }],
    ['プロジェクト用が配列でない', { personal: [], projects: { [REPO]: {} } }],
    ['projectsが配列', { personal: [], projects: [] }],
    ['値がオブジェクトでない', 'broken'],
  ])('形の崩れた値も退避し、退避は新しい3回分だけ残す: %s', async (_name, raw) => {
    const data = new Map<string, unknown>([[TEMPLATES_DROPPED_KEY, ['a', 'b', 'c']]]);
    data.set(TEMPLATES_STATE_KEY, raw);
    const memento = {
      get: (k: string): unknown => data.get(k),
      update: (k: string, v: unknown): Promise<void> => {
        data.set(k, v);
        return Promise.resolve();
      },
    };
    const store = new TemplateStore(memento, () => 10);
    const change = await store.save({ title: 'n', body: '1', scope: 'personal' }, undefined);
    expect(change.ok).toBe(true);
    expect(data.get(TEMPLATES_DROPPED_KEY)).toEqual(['b', 'c', raw]);
  });
});
