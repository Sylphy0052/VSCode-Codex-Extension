import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildActivityRecord } from '../../src/activity/record';
import { claudeRootArgs } from '../../src/claude/rootArgs';
import { applyRootsToCodexConfig, readOnlyFileChangeDenier } from '../../src/codex/rootPolicy';
import type { CodexConfig } from '../../src/codex/types';
import { attributeToRoot, authorizeRoots } from '../../src/session/rootGrants';
import { parseSessionRoots } from '../../src/view/sessionHub';

describe('rootGrants (Issue #2420)', () => {
  let dir: string;
  let a: string;
  let b: string;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rootgrants-')));
    a = path.join(dir, 'repoA');
    b = path.join(dir, 'repoB');
    fs.mkdirSync(a);
    fs.mkdirSync(b);
    fs.writeFileSync(path.join(a, 'same.txt'), 'a');
    fs.writeFileSync(path.join(b, 'same.txt'), 'b');
    fs.symlinkSync(b, path.join(a, 'linkB'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('実パスへ正規化し、symlinkで指したルートも同じ実パスになる', () => {
    const result = authorizeRoots([{ path: path.join(dir, 'linkOfB'), access: 'read' }], a);
    expect(result.ok).toBe(false);
    fs.symlinkSync(b, path.join(dir, 'linkOfB'));
    const ok = authorizeRoots([{ path: path.join(dir, 'linkOfB'), access: 'read' }], a);
    expect(ok.ok && ok.grants[0]?.realPath).toBe(b);
  });

  it('重複・入れ子・cwdとの重なり・相対パスを拒否する', () => {
    const nested = path.join(b, 'sub');
    fs.mkdirSync(nested);
    expect(authorizeRoots([{ path: a, access: 'read' }], a).ok).toBe(false);
    expect(authorizeRoots([{ path: dir, access: 'read' }], a).ok).toBe(false);
    expect(
      authorizeRoots(
        [
          { path: b, access: 'read' },
          { path: nested, access: 'write' },
        ],
        a,
      ).ok,
    ).toBe(false);
    expect(
      authorizeRoots(
        [
          { path: b, access: 'read' },
          { path: path.join(a, '..', 'repoB'), access: 'write' },
        ],
        a,
      ).ok,
    ).toBe(false);
    expect(authorizeRoots([{ path: 'repoB', access: 'read' }], a).ok).toBe(false);
  });

  it('..で始まる名前のフォルダを親扱いせず、glob文字を含むパスは拒否する', () => {
    const odd = path.join(dir, '..odd');
    fs.mkdirSync(odd);
    const star = path.join(dir, 'a*b');
    fs.mkdirSync(star);
    expect(authorizeRoots([{ path: odd, access: 'read' }], a).ok).toBe(true);
    expect(authorizeRoots([{ path: star, access: 'read' }], a).ok).toBe(false);
  });

  it('リンク経由のパスも実パスの最長一致でルートへ帰属させる', () => {
    const result = authorizeRoots([{ path: b, access: 'read' }], a);
    if (!result.ok) throw new Error(result.reason);
    expect(attributeToRoot(path.join(a, 'linkB', 'same.txt'), result.grants)?.access).toBe('read');
    expect(attributeToRoot(path.join(b, 'new', 'file.txt'), result.grants)?.realPath).toBe(b);
    expect(attributeToRoot(path.join(a, 'same.txt'), result.grants)).toBeUndefined();
  });

  it('Claudeの起動引数: add-dirは全ルート、settingsは読取専用があるときだけ1回', () => {
    expect(claudeRootArgs([])).toEqual([]);
    const writeOnly = claudeRootArgs([{ realPath: b, access: 'write' }]);
    expect(writeOnly).toEqual(['--add-dir', b]);
    const args = claudeRootArgs([{ realPath: b, access: 'read' }]);
    expect(args.slice(0, 2)).toEqual(['--add-dir', b]);
    expect(args.filter((x) => x === '--settings')).toHaveLength(1);
    const settings = JSON.parse(args[args.indexOf('--settings') + 1] ?? '{}') as {
      permissions: { deny: string[] };
      sandbox: Record<string, unknown>;
    };
    expect(settings.permissions.deny).toEqual([`Edit(/${b}/**)`]);
    expect(settings.sandbox).toMatchObject({
      allowUnsandboxedCommands: false,
      failIfUnavailable: true,
      filesystem: { denyWrite: [b] },
    });
  });

  const base = {
    sandbox: 'workspace-write',
    bypassApprovalsAndSandbox: false,
    sandboxWritableRoots: ['/x'],
  } as unknown as CodexConfig;

  it('Codex: 書込ルートだけwritableRootsへ足し、分離できない設定はworkspace-writeへ引き上げる', () => {
    const cfg = applyRootsToCodexConfig(
      base,
      [
        { path: b, access: 'write' },
        { path: path.join(dir, 'none'), access: 'read' },
      ],
      a,
    );
    // 存在しないルートがあれば権限を狭める側へ倒し、書込ルートも足さない
    expect(cfg.sandboxWritableRoots).toEqual(['/x']);
    const ok = applyRootsToCodexConfig(base, [{ path: b, access: 'write' }], a);
    expect(ok.sandboxWritableRoots).toEqual(['/x', b]);
    const full = applyRootsToCodexConfig(
      { ...base, sandbox: 'danger-full-access', bypassApprovalsAndSandbox: true },
      [{ path: b, access: 'read' }],
      a,
    );
    expect(full.sandbox).toBe('workspace-write');
    expect(full.bypassApprovalsAndSandbox).toBe(false);
    expect(applyRootsToCodexConfig(base, undefined, a)).toBe(base);
  });

  it.each(['read', 'write'] as const)(
    'Codex: read-onlyは追加ルート（%s）があってもworkspace-writeへ引き上げない',
    (access) => {
      const roots = [{ path: b, access }];
      const readOnly = applyRootsToCodexConfig({ ...base, sandbox: 'read-only' }, roots, a);
      expect(readOnly.sandbox).toBe('read-only');
      // 全承認が勝つ設定は読み取り専用にならないので、これまでどおり引き上げる
      const bypass = applyRootsToCodexConfig(
        { ...base, sandbox: 'read-only', bypassApprovalsAndSandbox: true },
        roots,
        a,
      );
      expect(bypass.sandbox).toBe('workspace-write');
      expect(bypass.bypassApprovalsAndSandbox).toBe(false);
    },
  );

  it('Codex: 読取専用ルートへの変更（リンク経由・パス不明を含む）は承認カードなしで拒否する', () => {
    const roots = [{ path: b, access: 'read' as const }];
    const deny = readOnlyFileChangeDenier(
      () => roots,
      () => a,
    );
    expect(deny([path.join(b, 'same.txt')])).toBe(true);
    expect(deny([path.join(a, 'linkB', 'same.txt')])).toBe(true);
    expect(deny(['linkB/same.txt'])).toBe(true);
    expect(deny([path.join(a, 'same.txt')])).toBe(false);
    expect(deny(undefined)).toBe(true);
    const writeOnly = readOnlyFileChangeDenier(
      () => [{ path: b, access: 'write' }],
      () => a,
    );
    expect(writeOnly([path.join(b, 'same.txt')])).toBe(false);
  });

  it('parseSessionRoots: 形が違う値を捨てる', () => {
    expect(parseSessionRoots([{ path: '/r', access: 'read' }])).toEqual([
      { path: '/r', access: 'read' },
    ]);
    expect(parseSessionRoots([{ path: '/r', access: 'rw' }])).toBeUndefined();
    expect(parseSessionRoots('x')).toBeUndefined();
    expect(
      parseSessionRoots(Array.from({ length: 9 }, () => ({ path: '/r', access: 'read' }))),
    ).toBeUndefined();
  });
});

describe('編集ファイルの帰属（Issue #2420）', () => {
  it('別のリポジトリを指すリンクの編集は、リンクの先のファイルで示す（Issue #2785）', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rootgrants-link-')));
    try {
      const a = path.join(dir, 'repoA');
      const b = path.join(dir, 'repoB');
      fs.mkdirSync(a);
      fs.mkdirSync(path.join(b, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(b, 'docs', 'target.md'), 'b');
      fs.symlinkSync(path.join(b, 'docs', 'target.md'), path.join(a, 'link.md'));
      const record = buildActivityRecord({
        now: new Date('2026-12-24T00:00:00Z'),
        timeZoneOffsetMinutes: -540,
        source: 'claude-code',
        cwd: a,
        sessionId: 's',
        kind: 'result',
        text: 'done',
        editedFiles: [path.join(a, 'link.md'), path.join(b, 'docs', 'new.md')],
        roots: [b],
      });
      expect(record?.text).toContain('[edit: repoB:docs/target.md, repoB:docs/new.md]');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('追加ルートの中の編集はリポジトリ名付きで示し、同名ファイルを取り違えない', () => {
    const record = buildActivityRecord({
      now: new Date('2026-12-18T00:00:00Z'),
      timeZoneOffsetMinutes: -540,
      source: 'claude-code',
      cwd: '/w/repoA',
      sessionId: 's',
      kind: 'result',
      text: 'done',
      editedFiles: ['/w/repoA/same.txt', '/w/repoB/same.txt'],
      roots: ['/w/repoB'],
    });
    expect(record?.text).toContain('[edit: same.txt, repoB:same.txt]');
  });
});
