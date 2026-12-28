import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatItem } from '../../src/appserver/chatState';
import { WorkspaceCheckpoints } from '../../src/chat/workspaceCheckpoints';
import { BACKUP_TTL_MS } from '../../src/restore/files';
import {
  Restorer,
  type RestoreBranch,
  type RestoreReport,
  type RunningSession,
} from '../../src/restore/restorer';

const ref = { provider: 'codex', sessionId: 'a' } as const;

let root: string;
let cwd: string;
let backups: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-'));
  cwd = path.join(root, 'work');
  backups = path.join(root, 'backups');
  fs.mkdirSync(path.join(cwd, 'sub'), { recursive: true });
});

afterEach(() => {
  fs.chmodSync(path.join(cwd, 'sub'), 0o755);
  fs.rmSync(root, { recursive: true, force: true });
});

const file = (name: string) => path.join(cwd, name);
const read = (name: string) =>
  fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8') : undefined;
const write = (name: string, text: string | undefined) =>
  text === undefined ? fs.rmSync(file(name)) : fs.writeFileSync(file(name), text);

function setup() {
  const checkpoints = new WorkspaceCheckpoints();
  let items: ChatItem[] = [];
  let seq = 0;
  const put = (over: Partial<ChatItem>) => {
    const item = { kind: 'agentMessage', text: '', detail: '', diffs: [], ...over } as ChatItem;
    items = items.some((i) => i.id === item.id)
      ? items.map((i) => (i.id === item.id ? item : i))
      : [...items, item];
    checkpoints.observe(cwd, { items, busy: true }, Date.now());
  };
  put({ id: 'start' });
  const state = {
    blocked: undefined as string | undefined,
    refusal: undefined as string | undefined,
    running: [] as RunningSession[],
    unsaved: [] as string[],
  };
  const branch = {
    open: vi.fn<RestoreBranch['open']>(async () => undefined),
    unused: '分岐は残る。',
  };
  const makeBranch = vi.fn(async (): Promise<RestoreBranch> => branch);
  const notify = vi.fn();
  const restorer = new Restorer({
    source: ({ sessionId }) =>
      sessionId === 'gone'
        ? undefined
        : {
            cwd,
            items: () => items,
            blocked: () => state.blocked,
            stateOf: (id) => checkpoints.stateOf(id, Date.now()),
            bodyOf: (hash) => checkpoints.bodyOf(hash),
            selectable: (id) => !id.startsWith('x'),
            check: async () => state.refusal,
            branch: makeBranch,
          },
    running: () => state.running,
    unsaved: (files) => files.filter((f) => state.unsaved.includes(f)),
    backupRoot: backups,
    notify,
    log: { warn: vi.fn() },
  });
  return {
    open: branch.open,
    branch,
    makeBranch,
    notify,
    put,
    restorer,
    state,
    say: (id: string, text = id) => put({ id, kind: 'userMessage', text }),
    /** AIが1ファイルを編集する。`undefined`は削除。 */
    edit: (name: string, text: string | undefined) => {
      const id = `edit${++seq}`;
      const base = { id, kind: 'fileChange', detail: name } as const;
      put({ ...base, status: 'inProgress' });
      write(name, text);
      put({ ...base, status: 'completed' });
    },
    async restore(messageId: string, report?: RestoreReport) {
      const { previewId } = await restorer.preview(ref, messageId);
      return restorer.apply(ref, previewId, report);
    },
  };
}

describe('会話とファイルをまとめて戻す（Issue #2429）', () => {
  it('選んだ発言の直前の内容へ全件戻してから、分岐した会話を開く', async () => {
    write('a.txt', '0');
    write('gone.txt', '消す前');
    const s = setup();
    s.say('u1');
    s.edit('a.txt', '1');
    s.say('u2', '二番目');
    s.edit('a.txt', '2');
    s.edit('a.txt', '3');
    s.edit('new.txt', '新規');
    s.edit('gone.txt', undefined);
    let seen: unknown;
    s.open.mockImplementation(async () => {
      seen = [read('a.txt'), read('new.txt'), read('gone.txt')];
    });

    const preview = await s.restorer.preview(ref, 'u2');
    expect(preview).toMatchObject({
      text: '二番目',
      untracked: 0,
      blocked: [],
      files: [
        { path: 'a.txt', action: 'write', changedLater: false },
        { path: 'new.txt', action: 'delete', changedLater: false },
        { path: 'gone.txt', action: 'create', changedLater: false },
      ],
    });
    expect(read('a.txt')).toBe('3');
    const message = await s.restorer.apply(ref, preview.previewId);

    expect(seen).toEqual(['1', undefined, '消す前']);
    expect([read('a.txt'), read('new.txt'), read('gone.txt')]).toEqual(['1', undefined, '消す前']);
    const kept = path.join(backups, fs.readdirSync(backups)[0] ?? '');
    expect(message).toContain(kept);
    expect(fs.readFileSync(path.join(kept, 'a.txt'), 'utf8')).toBe('3');
    expect(fs.readFileSync(path.join(kept, 'new.txt'), 'utf8')).toBe('新規');
    expect(s.notify).not.toHaveBeenCalled();
  });

  it.skipIf(process.getuid?.() === 0)(
    '2件目を書けなければ1件目を元へ返し、分岐した会話を開かない',
    async () => {
      write('a.txt', '0');
      write('sub/b.txt', '0');
      const s = setup();
      s.say('u1');
      s.edit('a.txt', '1');
      s.edit('sub/b.txt', '1');
      const { previewId } = await s.restorer.preview(ref, 'u1');
      fs.chmodSync(file('sub'), 0o555);
      await expect(s.restorer.apply(ref, previewId)).rejects.toThrow(
        /ファイルは戻す前の内容のままです。分岐は残る。/u,
      );
      expect([read('a.txt'), read('sub/b.txt')]).toEqual(['1', '1']);
      expect(s.open).not.toHaveBeenCalled();
    },
  );

  it('会話を分岐できなければ、ファイルに触れずに理由を返す', async () => {
    write('a.txt', '0');
    const s = setup();
    s.say('u1');
    s.edit('a.txt', '1');
    s.makeBranch.mockRejectedValue(new Error('fork failed'));
    await expect(s.restore('u1')).rejects.toThrow(/ファイルは戻していません: fork failed/u);
    expect(read('a.txt')).toBe('1');
    expect(fs.existsSync(backups)).toBe(false);
  });

  it('会話を開けなければ元へ返す。その間に別の変更が入ったファイルは上書きせず、控えの場所を示す', async () => {
    write('a.txt', '0');
    write('b.txt', '0');
    const s = setup();
    s.say('u1');
    s.edit('a.txt', '1');
    s.edit('b.txt', '1');
    s.open.mockImplementation(async () => {
      write('a.txt', '人の編集');
      throw new Error('開けない');
    });
    const error = await s.restore('u1').catch((e: Error) => e.message);
    const kept = path.join(backups, fs.readdirSync(backups)[0] ?? '');
    expect(error).toContain('開けない');
    expect(error).toContain('元へ返していません: a.txt。');
    expect(error).toContain(kept);
    expect([read('a.txt'), read('b.txt')]).toEqual(['人の編集', '1']);
    expect(fs.readFileSync(path.join(kept, 'a.txt'), 'utf8')).toBe('1');
  });

  it('失敗を画面が表示できるときは通知を重ねず、できないときは通知する（Issue #2338）', async () => {
    write('a.txt', '0');
    const s = setup();
    s.say('u1');
    s.edit('a.txt', '1');
    s.open.mockRejectedValue(new Error('開けない'));
    await expect(s.restore('u1', { delivered: () => true })).rejects.toThrow('開けない');
    expect(s.notify).not.toHaveBeenCalled();
    await expect(s.restore('u1', { delivered: () => false })).rejects.toThrow('開けない');
    expect(s.notify).toHaveBeenCalledTimes(1);
  });

  it('開いた後の起動の失敗は、画面があっても通知する（Issue #2338）', async () => {
    write('a.txt', '0');
    const s = setup();
    s.say('u1');
    s.edit('a.txt', '1');
    const lateFailure = vi.fn();
    await s.restore('u1', { delivered: () => true, lateFailure });
    s.open.mock.calls[0]?.[0]('起動できない');
    expect(s.notify).toHaveBeenCalledTimes(1);
    expect(lateFailure).toHaveBeenCalledWith(s.notify.mock.calls[0]?.[0]);
  });

  it('開いた後で起動の失敗が届いても、ファイルを元へ返して知らせる', async () => {
    write('a.txt', '0');
    const s = setup();
    s.say('u1');
    s.edit('a.txt', '1');
    await s.restore('u1');
    expect(read('a.txt')).toBe('0');
    s.open.mock.calls[0]?.[0]('起動できない');
    expect(read('a.txt')).toBe('1');
    expect(s.notify).toHaveBeenCalledWith(
      '会話とファイルを戻せませんでした: 起動できない。 ファイルは戻す前の内容のままです。',
    );
  });

  it('確かめた後に内容が変わったら、何も書かない', async () => {
    write('a.txt', '0');
    const s = setup();
    s.say('u1');
    s.edit('a.txt', '1');
    const first = await s.restorer.preview(ref, 'u1');
    write('a.txt', '人の編集');
    await expect(s.restorer.apply(ref, first.previewId)).rejects.toThrow('内容が変わりました');
    expect(s.makeBranch).not.toHaveBeenCalled();

    // 分岐を用意している間の変更でも止める
    s.makeBranch.mockImplementationOnce(async () => {
      write('a.txt', 'さらに編集');
      return s.branch;
    });
    await expect(s.restore('u1')).rejects.toThrow(/内容が変わりました.*分岐は残る。/u);
    expect(read('a.txt')).toBe('さらに編集');
    expect(s.open).not.toHaveBeenCalled();
    expect(fs.existsSync(backups)).toBe(false);
  });

  it('確かめた後にAIが別のファイルを変えたときも、確かめ直させる', async () => {
    write('a.txt', '0');
    const s = setup();
    s.say('u1');
    s.edit('a.txt', '1');
    const { previewId } = await s.restorer.preview(ref, 'u1');
    s.edit('b.txt', '1');
    await expect(s.restorer.apply(ref, previewId)).rejects.toThrow('内容が変わりました');
    expect(read('a.txt')).toBe('1');
  });

  it('戻せないファイルが1件でもあれば全体を断る', async () => {
    write('a.txt', '0');
    write('server.pem', '0');
    const s = setup();
    s.say('u1');
    s.edit('a.txt', '1');
    s.edit('server.pem', '1');
    const preview = await s.restorer.preview(ref, 'u1');
    expect(preview.blocked).toEqual([expect.stringContaining('server.pem')]);
    await expect(s.restorer.apply(ref, preview.previewId)).rejects.toThrow('戻せません');
    expect(read('a.txt')).toBe('1');
    expect(s.makeBranch).not.toHaveBeenCalled();
  });

  it('変更前の記録が無い編集があれば断り、失敗・拒否された編集は妨げない', async () => {
    write('a.txt', '0');
    const s = setup();
    s.say('u1');
    for (const status of ['declined', 'failed', 'エラー'])
      s.put({ id: status, kind: 'fileChange', detail: 'a.txt', status });
    expect((await s.restorer.preview(ref, 'u1')).blocked).toEqual([]);
    expect(s.restorer.list(ref)).toEqual([{ messageId: 'u1', text: 'u1', edits: 0 }]);
    s.put({ id: 'late', kind: 'fileChange', detail: 'a.txt', status: 'completed' });
    expect((await s.restorer.preview(ref, 'u1')).blocked).toHaveLength(1);
  });

  it('失敗と報告された編集でも、内容が変わっていれば戻す', async () => {
    write('a.txt', '0');
    const s = setup();
    s.say('u1');
    s.put({ id: 'e', kind: 'fileChange', detail: 'a.txt', status: 'inProgress' });
    write('a.txt', '途中まで');
    s.put({ id: 'e', kind: 'fileChange', detail: 'a.txt', status: 'failed' });
    await s.restore('u1');
    expect(read('a.txt')).toBe('0');
  });

  it('後からの変更と、記録できない操作の数を示す', async () => {
    write('a.txt', '0');
    const s = setup();
    s.say('u1');
    s.edit('a.txt', '1');
    s.put({ id: 'c', kind: 'commandExecution', status: 'completed' });
    write('a.txt', '人の編集');
    expect(await s.restorer.preview(ref, 'u1')).toMatchObject({
      untracked: 1,
      blocked: [],
      files: [{ path: 'a.txt', action: 'write', changedLater: true }],
    });
  });

  it('戻した後の文に、記録できず戻していない操作の数を出す（Issue #2684）', async () => {
    write('a.txt', '0');
    const s = setup();
    s.say('u0');
    s.put({ id: 'c0', kind: 'commandExecution', status: 'completed' });
    s.say('u1');
    s.edit('a.txt', '1');
    s.put({ id: 'c1', kind: 'commandExecution', status: 'completed' });
    s.put({ id: 'c2', kind: 'mcpToolCall', status: 'completed' });
    const message = await s.restore('u1');
    expect(message).toContain('1件のファイルを戻し');
    // 戻す先より前の操作（c0）は数えない
    expect(message).toContain(
      'コマンドなどの実行が2件あり、それによるファイルの変更は戻していません。',
    );
  });

  it('コマンドの実行だけなら、ファイルを戻したと書かない（Issue #2684）', async () => {
    const s = setup();
    s.say('u1');
    s.put({ id: 'c', kind: 'commandExecution', status: 'completed' });
    write('made.txt', 'シェルで作成');
    const message = await s.restore('u1');
    expect(read('made.txt')).toBe('シェルで作成');
    expect(message).not.toContain('件のファイルを戻し');
    expect(message).toContain('戻したファイルはありません。');
    expect(message).toContain('コマンドなどの実行が1件あり');
  });

  it('ファイルが既に戻す先と同じなら、戻したと書かない（Issue #2684）', async () => {
    write('a.txt', '0');
    const s = setup();
    s.say('u1');
    s.edit('a.txt', '1');
    write('a.txt', '0');
    const message = await s.restore('u1');
    expect(message).toContain('戻したファイルはありません。');
    expect(message).not.toContain('件のファイルを戻し');
  });

  it('拒否したコマンドは数えず、失敗したコマンドは数える（Issue #2684）', async () => {
    const s = setup();
    s.say('u1');
    s.put({ id: 'c1', kind: 'commandExecution', status: 'declined' });
    s.put({ id: 'c2', kind: 'commandExecution', status: 'failed' });
    expect(await s.restorer.preview(ref, 'u1')).toMatchObject({ untracked: 1 });
  });

  it('記録できない操作が無ければ、その文を出さない（Issue #2684）', async () => {
    write('a.txt', '0');
    const s = setup();
    s.say('u1');
    s.edit('a.txt', '1');
    expect(await s.restore('u1')).not.toContain('コマンドなどの実行');
  });

  it('会話が動いている・分岐できない・未保存の編集があるときは断る', async () => {
    write('a.txt', '0');
    const s = setup();
    s.say('u1');
    s.edit('a.txt', '1');
    Object.assign(s.state, { blocked: '応答中', refusal: '分岐不可', unsaved: [file('a.txt')] });
    const preview = await s.restorer.preview(ref, 'u1');
    expect(preview.blocked).toEqual(['分岐不可', '応答中', expect.stringContaining('未保存')]);
    await expect(s.restorer.apply(ref, preview.previewId)).rejects.toThrow('応答中');
    expect(read('a.txt')).toBe('1');
  });

  it('戻すファイルを含む場所で他の会話が動いていれば断る。自分と、入れ子の別worktreeは数えない', async () => {
    write('a.txt', '0');
    const s = setup();
    s.say('u1');
    s.edit('a.txt', '1');
    const other = { provider: 'claude', sessionId: 'b', title: 'ほか' } as const;
    s.state.running = [
      { ...ref, cwd, title: '自分' },
      { ...other, cwd: file('.claude/worktrees/x') },
    ];
    expect((await s.restorer.preview(ref, 'u1')).blocked).toEqual([]);
    // 場所の分からない会話（空文字）も、安全側に倒して断る
    for (const place of [cwd, root, '']) {
      s.state.running = [{ ...other, cwd: place }];
      expect((await s.restorer.preview(ref, 'u1')).blocked).toEqual([
        expect.stringContaining('ほか'),
      ]);
    }
  });

  it('確かめた内容は、その会話で1回だけ使える', async () => {
    write('a.txt', '0');
    const s = setup();
    s.say('u1');
    s.edit('a.txt', '1');
    const { previewId } = await s.restorer.preview(ref, 'u1');
    const stale = '確かめた内容が古くなりました';
    await expect(
      s.restorer.apply({ provider: 'claude', sessionId: 'a' }, previewId),
    ).rejects.toThrow(stale);
    await s.restorer.apply(ref, previewId);
    await expect(s.restorer.apply(ref, previewId)).rejects.toThrow(stale);
    expect(s.open).toHaveBeenCalledTimes(1);
  });

  it('復元を重ねて始めない', async () => {
    const s = setup();
    s.say('u1');
    let finish = (): void => undefined;
    s.open.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const first = s.restore('u1');
    await vi.waitFor(() => expect(s.open).toHaveBeenCalled());
    await expect(s.restore('u1')).rejects.toThrow('別の復元');
    finish();
    await first;
  });

  it('発言は新しい順に、選べるものだけを以後の変更の数と並べる', () => {
    const s = setup();
    s.say('u1', '最初\n  の発言');
    s.edit('a.txt', '1');
    s.say('x1');
    s.say('u2');
    s.edit('a.txt', '2');
    expect(s.restorer.list(ref)).toEqual([
      { messageId: 'u2', text: 'u2', edits: 1 },
      { messageId: 'u1', text: '最初 の発言', edits: 2 },
    ]);
    expect(() => s.restorer.list({ provider: 'codex', sessionId: 'gone' })).toThrow('タブ');
  });

  it('期限を過ぎた控えだけを消し、この機能が作っていないものは残す', async () => {
    write('a.txt', '0');
    const id = '00000000-0000-4000-8000-000000000000';
    const old = `${Date.now() - BACKUP_TTL_MS - 60_000}-${id}`;
    const recent = `${Date.now() - BACKUP_TTL_MS + 60_000}-${id}`;
    for (const name of [old, recent, 'memo'])
      fs.mkdirSync(path.join(backups, name), { recursive: true });
    const s = setup();
    s.say('u1');
    s.edit('a.txt', '1');
    await s.restore('u1');
    const left = fs.readdirSync(backups);
    expect(left).not.toContain(old);
    expect(left).toEqual(expect.arrayContaining([recent, 'memo']));
  });
});
