import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ProfileBinding, ProfileResult } from '../../src/claude/profileStore';
import {
  decideProfileLaunch,
  profileLaunchFromTranscript,
  readSettingsIfExists,
  readSettingsIfExistsSync,
  resolveProfileRef,
  resumeProfileOutcome,
  shouldNoteProfileAuthExpired,
  type ProfileLaunchDeps,
} from '../../src/view/profileLaunch';

describe('readSettingsIfExists', () => {
  const missing = join(tmpdir(), `no-such-settings-${String(process.pid)}.json`);

  it('無ければundefined、読めなければ（ディレクトリなど）例外にする', async () => {
    expect(await readSettingsIfExists(missing)).toBeUndefined();
    expect(readSettingsIfExistsSync(missing)).toBeUndefined();
    await expect(readSettingsIfExists(tmpdir())).rejects.toThrow();
    expect(() => readSettingsIfExistsSync(tmpdir())).toThrow();
  });
});

function binding(reauthRequired = false): ProfileResult<ProfileBinding> {
  return {
    ok: true,
    value: {
      profile: { id: 'p1', cli: 'claude', name: '仕事', configDir: '/h/profiles/p1' },
      isolated: true,
      identity: 'a@example.com',
      reauthRequired,
    },
  };
}

function deps(overrides: Partial<ProfileLaunchDeps> = {}): ProfileLaunchDeps {
  return {
    store: {
      bindProfile: vi.fn(() => Promise.resolve(binding())),
      findDuplicateAccount: vi.fn(() => Promise.resolve(undefined)),
    },
    claudeHome: '/h',
    ensureLayout: vi.fn(() => Promise.resolve({ conflicted: [] as string[] })),
    shareMemory: vi.fn(() => Promise.resolve()),
    readDefaultSettings: vi.fn(() => Promise.resolve('{}')),
    warn: vi.fn(),
    ...overrides,
  };
}

describe('decideProfileLaunch', () => {
  it('解決できればレイアウトとauto-memoryの共有を整えて起動情報を返す', async () => {
    const d = deps();
    expect(await decideProfileLaunch('p1', '/w', d)).toEqual({
      kind: 'ok',
      launch: {
        id: 'p1',
        name: '仕事',
        configDir: '/h/profiles/p1',
        settingsPath: '/h/settings.json',
      },
    });
    expect(d.ensureLayout).toHaveBeenCalledWith('/h/profiles/p1', '/h');
    expect(d.shareMemory).toHaveBeenCalledWith('/h/profiles/p1', '/h', '/w');
    expect(d.warn).not.toHaveBeenCalled();
  });

  it('既定のsettings.jsonが無ければ、--settingsを渡さずに起動する（#2610）', async () => {
    const d = deps({ readDefaultSettings: vi.fn(() => Promise.resolve(undefined)) });
    expect(await decideProfileLaunch('p1', '/w', d)).toEqual({
      kind: 'ok',
      launch: { id: 'p1', name: '仕事', configDir: '/h/profiles/p1' },
    });
    expect(d.warn).not.toHaveBeenCalled();
  });

  it('プロファイル側に別の実体があって共有できなかったものは、起動を続けてログに残す', async () => {
    const d = deps({ ensureLayout: vi.fn(() => Promise.resolve({ conflicted: ['hooks'] })) });
    expect(await decideProfileLaunch('p1', '/w', d)).toMatchObject({ kind: 'ok' });
    expect(d.warn).toHaveBeenCalledWith(expect.stringContaining('hooks'));
  });

  it('保存先が無い・未登録なら理由を返し、既定のアカウントで開かない', async () => {
    expect(await decideProfileLaunch('p1', '/w', deps({ store: undefined }))).toMatchObject({
      kind: 'error',
    });
    const missing = deps({
      store: {
        bindProfile: () => Promise.resolve({ ok: false, reason: '未登録' }),
        findDuplicateAccount: () => Promise.resolve(undefined),
      },
    });
    expect(await decideProfileLaunch('p9', '/w', missing)).toEqual({
      kind: 'error',
      message: 'プロファイルで開けません: 未登録',
    });
  });

  it('未ログインならログインを案内し、重複の確認もauto-memoryの共有もしない', async () => {
    const d = deps({
      store: {
        bindProfile: () => Promise.resolve(binding(true)),
        findDuplicateAccount: vi.fn(() => Promise.resolve(undefined)),
      },
    });
    expect(await decideProfileLaunch('p1', '/w', d)).toEqual({
      kind: 'loginRequired',
      name: '仕事',
      configDir: '/h/profiles/p1',
    });
    expect(d.shareMemory).not.toHaveBeenCalled();
  });

  it('同じアカウントのプロファイルがあれば止める', async () => {
    const d = deps({
      store: {
        bindProfile: () => Promise.resolve(binding()),
        findDuplicateAccount: () => Promise.resolve('既定のアカウント'),
      },
    });
    const decision = await decideProfileLaunch('p1', '/w', d);
    expect(decision.kind).toBe('error');
    expect(decision.kind === 'error' && decision.message).toContain('既定のアカウント');
  });

  it('既定のsettings.jsonに資格情報があれば止める', async () => {
    const d = deps({
      readDefaultSettings: () => Promise.resolve('{"apiKeyHelper":"/bin/key"}'),
    });
    const decision = await decideProfileLaunch('p1', '/w', d);
    expect(decision.kind === 'error' && decision.message).toContain('apiKeyHelper');
    expect(d.ensureLayout).not.toHaveBeenCalled();
  });

  it('レイアウトの準備や索引の読み込みが失敗しても例外にせず理由を返す', async () => {
    const layout = deps({ ensureLayout: () => Promise.reject(new Error('EACCES')) });
    expect(await decideProfileLaunch('p1', '/w', layout)).toEqual({
      kind: 'error',
      message: 'プロファイルの準備に失敗しました: EACCES',
    });
    const broken = deps({
      store: {
        bindProfile: () => Promise.reject(new Error('索引が壊れています')),
        findDuplicateAccount: () => Promise.resolve(undefined),
      },
    });
    expect(await decideProfileLaunch('p1', '/w', broken)).toMatchObject({ kind: 'error' });
  });

  it('既定のsettings.jsonを読めなければ（無いのでなく）止める', async () => {
    const d = deps({ readDefaultSettings: () => Promise.reject(new Error('EACCES')) });
    expect(await decideProfileLaunch('p1', '/w', d)).toEqual({
      kind: 'error',
      message: 'プロファイルの準備に失敗しました: EACCES',
    });
  });

  it('auto-memoryの共有に失敗しても知らせるだけで起動する', async () => {
    const d = deps({ shareMemory: () => Promise.reject(new Error('EPERM')) });
    expect(await decideProfileLaunch('p1', '/w', d)).toMatchObject({ kind: 'ok' });
    expect(d.warn).toHaveBeenCalledWith(expect.stringContaining('EPERM'));
  });
});

describe('profileLaunchFromTranscript', () => {
  const names = new Map([['p1', '仕事']]);

  const transcript = '/h/profiles/p1/projects/-w/s.jsonl';
  const noSettings = (): undefined => undefined;

  it('プロファイルの履歴なら、その設定ディレクトリで起動する', () => {
    expect(
      profileLaunchFromTranscript(
        '/h',
        transcript,
        names,
        () => true,
        () => '{}',
      ),
    ).toEqual({
      kind: 'profile',
      launch: {
        id: 'p1',
        name: '仕事',
        configDir: '/h/profiles/p1',
        settingsPath: '/h/settings.json',
      },
    });
  });

  it('既定のsettings.jsonが無ければ、--settingsを渡さず案内も出さない（#2610）', () => {
    expect(profileLaunchFromTranscript('/h', transcript, names, () => true, noSettings)).toEqual({
      kind: 'profile',
      launch: { id: 'p1', name: '仕事', configDir: '/h/profiles/p1' },
    });
  });

  it('既定の履歴・不明な履歴では使わない', () => {
    expect(
      profileLaunchFromTranscript('/h', '/h/projects/-w/s.jsonl', names, () => true, noSettings),
    ).toBeUndefined();
    expect(
      profileLaunchFromTranscript('/h', undefined, names, () => true, noSettings),
    ).toBeUndefined();
  });

  it('削除済みのプロファイルの履歴は、削除済みとして返す', () => {
    expect(profileLaunchFromTranscript('/h', transcript, names, () => false, noSettings)).toEqual({
      kind: 'deleted',
      id: 'p1',
    });
  });

  it('既定のsettings.jsonに資格情報があるか読めなければ、--settingsを渡さずに開く', () => {
    const withKey = profileLaunchFromTranscript(
      '/h',
      transcript,
      names,
      () => true,
      () => '{"env":{"ANTHROPIC_BASE_URL":"https://example.invalid"}}',
    );
    expect(withKey).toMatchObject({ kind: 'profile', launch: { id: 'p1' } });
    expect(withKey?.kind === 'profile' && withKey.launch.settingsPath).toBeUndefined();
    expect(withKey?.kind === 'profile' && withKey.notice).toContain('env.ANTHROPIC_BASE_URL');

    const unreadable = profileLaunchFromTranscript(
      '/h',
      transcript,
      names,
      () => true,
      () => {
        throw new Error('EACCES');
      },
    );
    expect(unreadable?.kind === 'profile' && unreadable.launch.settingsPath).toBeUndefined();
    expect(unreadable?.kind === 'profile' && unreadable.notice).toContain('EACCES');
  });
});

describe('resumeProfileOutcome', () => {
  it('削除済みならプロファイルを使わず、開けない理由を残す', () => {
    const r = resumeProfileOutcome({ kind: 'deleted', id: 'p1' });
    expect(r.launch).toBeUndefined();
    expect(r.notes[0]).toContain('削除されている');
  });

  it('開いた事実と、--settingsを渡さなかった理由を順に残す', () => {
    const launch = { id: 'p1', name: '仕事', configDir: '/h/profiles/p1' };
    expect(resumeProfileOutcome({ kind: 'profile', launch, notice: '理由' })).toEqual({
      launch,
      notes: ['プロファイル「仕事」の履歴から開きました', '理由'],
    });
    expect(resumeProfileOutcome({ kind: 'profile', launch }).notes).toHaveLength(1);
  });
});

describe('shouldNoteProfileAuthExpired', () => {
  const base = {
    turnFinished: true,
    disposed: false,
    hasProfile: true,
    turnFailed: true,
    turnAuthFailed: true,
    turnCompletionSeq: 3,
    lastNoticeSeq: undefined,
  };

  it('プロファイルの会話が認証切れで落ちたターンだけ案内する', () => {
    expect(shouldNoteProfileAuthExpired(base)).toBe(true);
    expect(shouldNoteProfileAuthExpired({ ...base, turnFinished: false })).toBe(false);
    expect(shouldNoteProfileAuthExpired({ ...base, disposed: true })).toBe(false);
    expect(shouldNoteProfileAuthExpired({ ...base, hasProfile: false })).toBe(false);
    expect(shouldNoteProfileAuthExpired({ ...base, turnFailed: false })).toBe(false);
    expect(shouldNoteProfileAuthExpired({ ...base, turnAuthFailed: undefined })).toBe(false);
  });

  it('同じターンには2回案内しない', () => {
    expect(shouldNoteProfileAuthExpired({ ...base, lastNoticeSeq: 3 })).toBe(false);
    expect(shouldNoteProfileAuthExpired({ ...base, lastNoticeSeq: 2 })).toBe(true);
  });
});

describe('resolveProfileRef（Issue #2427）', () => {
  const profiles = [
    { id: 'id-a', name: '試用' },
    { id: 'id-b', name: '会社' },
    { id: 'id-c', name: '会社' },
  ];

  it('IDの一致を名前より先に見る', () => {
    expect(resolveProfileRef('id-b', profiles)).toEqual({ ok: true, id: 'id-b' });
    expect(resolveProfileRef('id-x', [{ id: 'id-x', name: 'id-a' }, ...profiles])).toEqual({
      ok: true,
      id: 'id-x',
    });
  });

  it('名前が1件だけなら解決し、2件以上ならIDでの指定を求める', () => {
    expect(resolveProfileRef('試用', profiles)).toEqual({ ok: true, id: 'id-a' });
    const dup = resolveProfileRef('会社', profiles);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.reason).toContain('IDで指定');
  });

  it('0件なら登録済みの名前を添えて断る', () => {
    const none = resolveProfileRef('無い', profiles);
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.reason).toContain('「試用」');
    const empty = resolveProfileRef('無い', []);
    if (!empty.ok) expect(empty.reason).toContain('登録済みのプロファイルはありません');
  });
});
