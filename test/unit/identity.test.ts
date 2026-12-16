import { describe, expect, it } from 'vitest';
import type { AccountSnapshot } from '../../src/provider/account';
import { IdentityResolver, rootLabelFor } from '../../src/provider/identity';

const ok = (identity: string | undefined, loggedIn = true): AccountSnapshot => ({
  ok: true,
  account: { loggedIn, method: 'ChatGPTアカウント', identity, plan: undefined },
});

describe('IdentityResolver', () => {
  it('同じプロジェクトで異なる実行環境の会話に、表示名を入れ替えて出さない', () => {
    const r = new IdentityResolver();
    r.record('claude', 'local', r.begin('claude', 'local'), ok('a@example.com'), 1);
    r.record('claude', 'wsl', r.begin('claude', 'wsl'), ok('b@example.com'), 2);
    expect(r.resolveIdentity({ provider: 'claude', environmentId: 'local' }).displayName).toBe(
      'a@example.com',
    );
    expect(r.resolveIdentity({ provider: 'claude', environmentId: 'wsl' }).displayName).toBe(
      'b@example.com',
    );
    // 読んでいない実行環境は未確認
    const other = r.resolveIdentity({ provider: 'claude', environmentId: 'ssh-remote' });
    expect(other.verified).toBe(false);
    expect(other.displayName).toBeUndefined();
  });

  it('アカウント切替後に、切替前に始めた読み取りの応答が来ても古い表示名に戻らない', () => {
    const r = new IdentityResolver();
    const stale = r.begin('codex', 'local');
    r.invalidate('codex', 'local');
    const fresh = r.begin('codex', 'local');
    expect(r.record('codex', 'local', fresh, ok('new@example.com'), 2)).toBe(true);
    expect(r.record('codex', 'local', stale, ok('old@example.com'), 3)).toBe(false);
    expect(r.resolveIdentity({ provider: 'codex', environmentId: 'local' }).displayName).toBe(
      'new@example.com',
    );
  });

  it('認証の更新で、読み取り前は未確認に戻る', () => {
    const r = new IdentityResolver();
    r.record('codex', 'local', r.begin('codex', 'local'), ok('a@example.com'), 1);
    r.invalidate('codex', 'local');
    expect(r.resolveIdentity({ provider: 'codex', environmentId: 'local' }).verified).toBe(false);
  });

  it('同時に並ぶ3つの会話（provider違い）を取り違えない', () => {
    const r = new IdentityResolver();
    r.record('claude', 'local', r.begin('claude', 'local'), ok('c@example.com'), 1);
    r.record('codex', 'local', r.begin('codex', 'local'), ok('x@example.com'), 1);
    const names = (['claude', 'codex', 'antigravity'] as const).map(
      (provider) => r.resolveIdentity({ provider, environmentId: 'local' }).displayName,
    );
    expect(names).toEqual(['c@example.com', 'x@example.com', undefined]);
  });

  it('未ログイン・識別子なし・取得失敗は未確認で、制御文字は除く', () => {
    const r = new IdentityResolver();
    const g = (p: 'claude' | 'codex') => r.begin(p, 'local');
    r.record('claude', 'local', g('claude'), ok('a@example.com', false), 1);
    expect(r.resolveIdentity({ provider: 'claude', environmentId: 'local' }).verified).toBe(false);
    r.record('claude', 'local', g('claude'), ok(undefined), 1);
    expect(r.resolveIdentity({ provider: 'claude', environmentId: 'local' }).verified).toBe(false);
    r.record('claude', 'local', g('claude'), { ok: false, reason: 'x' }, 1);
    expect(r.resolveIdentity({ provider: 'claude', environmentId: 'local' }).verified).toBe(false);
    r.record('codex', 'local', g('codex'), ok('a\u001b[31m@example.com'), 1);
    const name = r.resolveIdentity({ provider: 'codex', environmentId: 'local' }).displayName;
    expect(name?.includes('\u001b')).toBe(false);
  });

  it('実行環境の表示名', () => {
    expect(rootLabelFor('local')).toBe('ローカル');
    expect(rootLabelFor('wsl')).toBe('WSL');
    expect(rootLabelFor('weird\nname')).not.toContain('\n');
  });

  it('同じ読み取りが重なっても、遅れて届いた古い応答は新しい結果を上書きしない', () => {
    const r = new IdentityResolver();
    const older = r.begin('claude', 'local');
    const newer = r.begin('claude', 'local');
    expect(r.record('claude', 'local', newer, ok('new@example.com'), 2)).toBe(true);
    expect(r.record('claude', 'local', older, ok('old@example.com'), 3)).toBe(false);
    expect(r.resolveIdentity({ provider: 'claude', environmentId: 'local' }).displayName).toBe(
      'new@example.com',
    );
  });

  it('未確認の記録は、直前に確認済みでも未確認へ戻す。別のproviderや環境へは影響しない', () => {
    const r = new IdentityResolver();
    r.record('claude', 'local', r.begin('claude', 'local'), ok('a@example.com'), 1);
    r.record('claude', 'wsl', r.begin('claude', 'wsl'), ok('w@example.com'), 1);
    r.record('codex', 'local', r.begin('codex', 'local'), ok('x@example.com'), 1);
    r.record('claude', 'local', r.begin('claude', 'local'), { ok: false, reason: 'x' }, 2);
    expect(r.resolveIdentity({ provider: 'claude', environmentId: 'local' }).verified).toBe(false);
    expect(r.resolveIdentity({ provider: 'claude', environmentId: 'wsl' }).verified).toBe(true);
    expect(r.resolveIdentity({ provider: 'codex', environmentId: 'local' }).verified).toBe(true);
  });
});

describe('IdentityResolver.track / around', () => {
  const resolve = (r: IdentityResolver) =>
    r.resolveIdentity({ provider: 'claude', environmentId: 'local' });

  it('表示名が変わったときだけ通知する', async () => {
    const r = new IdentityResolver();
    let calls = 0;
    const read = () => Promise.resolve(ok('a@example.com'));
    await r.track(
      'claude',
      'local',
      read,
      () => 1,
      () => calls++,
    );
    await r.track(
      'claude',
      'local',
      read,
      () => 2,
      () => calls++,
    );
    expect(calls).toBe(1);
  });

  it('読み取りが失敗したら未確認へ戻して例外を投げ、通知の失敗は読み取りに影響しない', async () => {
    const r = new IdentityResolver();
    await r.track(
      'claude',
      'local',
      () => Promise.resolve(ok('a@example.com')),
      () => 1,
      () => {
        throw new Error('publish失敗');
      },
    );
    expect(resolve(r).verified).toBe(true);
    await expect(
      r.track(
        'claude',
        'local',
        () => Promise.reject(new Error('boom')),
        () => 2,
        () => undefined,
      ),
    ).rejects.toThrow('boom');
    expect(resolve(r).verified).toBe(false);
  });

  it('認証を変える操作の最中に始めた読み取りの旧アカウントは残らず、終了時に通知する', async () => {
    const r = new IdentityResolver();
    let calls = 0;
    await r.track(
      'claude',
      'local',
      () => Promise.resolve(ok('old@example.com')),
      () => 1,
      () => undefined,
    );
    await r.around(
      'claude',
      'local',
      async () => {
        // 操作の最中に始まった読み取りは、旧アカウントを返しても捨てられる
        await r.track(
          'claude',
          'local',
          () => Promise.resolve(ok('old@example.com')),
          () => 2,
          () => undefined,
        );
        expect(resolve(r).verified).toBe(true);
      },
      () => calls++,
    );
    expect(resolve(r).verified).toBe(false);
    expect(calls).toBe(1);
  });

  it('操作が失敗しても、終了時に旧アカウントを消して通知する', async () => {
    const r = new IdentityResolver();
    let calls = 0;
    await r.track(
      'claude',
      'local',
      () => Promise.resolve(ok('old@example.com')),
      () => 1,
      () => undefined,
    );
    await expect(
      r.around(
        'claude',
        'local',
        () => Promise.reject(new Error('失敗')),
        () => calls++,
      ),
    ).rejects.toThrow('失敗');
    expect(resolve(r).verified).toBe(false);
    expect(calls).toBe(1);
  });
});
