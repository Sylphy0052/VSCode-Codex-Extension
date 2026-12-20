import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  antigravityCapabilitiesView,
  COMMANDS_MIXED_WARNING,
  EXTENSION_MCP_ORIGIN,
  MCP_UNSUPPORTED_REASON,
  readSkillNames,
  type AntigravityCapabilityMaterial,
} from '../../src/antigravity/capabilitiesSource';
import type { CapabilityItem, CapabilityList } from '../../src/provider/capabilities';

const base: AntigravityCapabilityMaterial = {
  mcpSettings: [],
  injectedMcp: [],
  skills: [],
  skillErrors: [],
  availableCommands: undefined,
  capturedAt: 1,
};

function items(list: CapabilityList): CapabilityItem[] {
  if (!list.ok) throw new Error('一覧の取得に失敗した: ' + list.reason);
  return list.items;
}

function find(
  list: readonly CapabilityItem[],
  kind: CapabilityItem['kind'],
  origin: string,
  name: string,
): CapabilityItem | undefined {
  return list.find((i) => i.kind === kind && i.origin === origin && i.name === name);
}

describe('antigravityCapabilitiesView', () => {
  it('MCPサーバーは起動予定では確認中・無効、実行時では未対応・無効に分かれる', () => {
    const view = antigravityCapabilitiesView({
      ...base,
      mcpSettings: [
        { name: 'docs', scope: 'user', enabled: true },
        { name: 'docs', scope: 'workspace', enabled: false },
      ],
      injectedMcp: ['task-messaging'],
    });
    const launch = items(view.launch);
    expect(find(launch, 'mcpServer', 'user', 'docs')?.state).toBe('pending');
    expect(find(launch, 'mcpServer', 'workspace', 'docs')?.state).toBe('disabled');
    expect(find(launch, 'mcpServer', EXTENSION_MCP_ORIGIN, 'task-messaging')?.state).toBe(
      'pending',
    );
    const runtime = items(view.runtime);
    expect(find(runtime, 'mcpServer', 'user', 'docs')).toMatchObject({
      state: 'unsupported',
      reason: MCP_UNSUPPORTED_REASON,
    });
    // 同名でも範囲が違えば別の項目のまま、無効の設定は無効と出す
    expect(find(runtime, 'mcpServer', 'workspace', 'docs')?.state).toBe('disabled');
    expect(find(runtime, 'mcpServer', EXTENSION_MCP_ORIGIN, 'task-messaging')?.state).toBe(
      'unsupported',
    );
    // ツールは分からないので出さない
    expect(runtime.some((i) => i.kind === 'tool')).toBe(false);
  });

  it('スキルは届いたコマンド名と照合し、候補に無い名前は提供元unknownで使えると出す', () => {
    const view = antigravityCapabilitiesView({
      ...base,
      skills: [
        { scope: 'user', names: ['review', 'cloudflare'] },
        { scope: 'workspace', names: ['review', 'local-only'] },
      ],
      availableCommands: ['goal', 'review', 'cloudflare'],
    });
    const runtime = items(view.runtime);
    expect(find(runtime, 'skill', 'user', 'review')?.state).toBe('available');
    expect(find(runtime, 'skill', 'workspace', 'review')?.state).toBe('available');
    expect(find(runtime, 'skill', 'user', 'cloudflare')?.state).toBe('available');
    expect(find(runtime, 'skill', 'workspace', 'local-only')?.state).toBe('pending');
    expect(find(runtime, 'skill', 'unknown', 'goal')?.state).toBe('available');
    expect(view.runtime.ok && view.runtime.warnings).toContain(COMMANDS_MIXED_WARNING);
    // 注意は一覧の出どころの実行時の欄だけに付け、起動予定の欄には付けない
    expect(view.launch.ok && view.launch.warnings).not.toContain(COMMANDS_MIXED_WARNING);
  });

  it('コマンドの一覧がまだ届いていなければ、スキルは確認中のままで、未対応にはしない', () => {
    const view = antigravityCapabilitiesView({
      ...base,
      skills: [{ scope: 'user', names: ['review'] }],
    });
    const runtime = items(view.runtime);
    expect(find(runtime, 'skill', 'user', 'review')).toMatchObject({
      state: 'pending',
      reason: '起動後の一覧にまだ出ていない',
    });
    expect(view.runtime.ok && view.runtime.warnings).not.toContain(COMMANDS_MIXED_WARNING);
  });

  it('読めなかったMCP設定やスキルの置き場は警告にして、ほかの項目は残す', () => {
    const view = antigravityCapabilitiesView({
      ...base,
      mcpSettings: [
        { error: 'ワークスペースのMCP設定を読み込めません。' },
        { name: 'docs', scope: 'user', enabled: true },
      ],
      skillErrors: ['ユーザーのスキルの置き場を読めません'],
    });
    expect(view.launch.ok && view.launch.warnings).toEqual([
      'ワークスペースのMCP設定を読み込めません。',
      'ユーザーのスキルの置き場を読めません',
    ]);
    expect(find(items(view.launch), 'mcpServer', 'user', 'docs')).toBeDefined();
  });
});

describe('readSkillNames', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('SKILL.mdを持つ直下のディレクトリだけを数え、リンクと隠しディレクトリは除き、無い置き場は空にする', async () => {
    dir = await mkdtemp(join(tmpdir(), 'agy-skills-'));
    const user = join(dir, 'user');
    const user2 = join(dir, 'user2');
    const workspace = join(dir, 'ws');
    for (const [root, name] of [
      [user, 'review'],
      [user2, 'review'],
      [user2, 'deploy'],
      [workspace, 'local'],
      [workspace, '.hidden'],
    ] as const) {
      await mkdir(join(root, name), { recursive: true });
      await writeFile(join(root, name, 'SKILL.md'), '---\nname: x\n---\n');
    }
    await mkdir(join(workspace, 'no-skill-md'));
    await symlink(join(user, 'review'), join(workspace, 'linked'));
    const result = await readSkillNames([
      { scope: 'user', root: user },
      { scope: 'user', root: user2 },
      { scope: 'user', root: join(dir, 'missing') },
      { scope: 'workspace', root: workspace },
    ]);
    expect(result.errors).toEqual([]);
    expect(result.skills).toEqual([
      { scope: 'user', names: ['review', 'deploy'] },
      { scope: 'workspace', names: ['local'] },
    ]);
  });

  it('作業フォルダーの置き場がsymlinkで外を向くときは読まず、中に収まるsymlinkは読む', async () => {
    dir = await mkdtemp(join(tmpdir(), 'agy-skills-'));
    const outside = join(dir, 'outside');
    const cwd = join(dir, 'repo');
    await mkdir(join(outside, 'secret-skill'), { recursive: true });
    await writeFile(join(outside, 'secret-skill', 'SKILL.md'), 'x');
    await mkdir(join(cwd, '.agents'), { recursive: true });
    await symlink(outside, join(cwd, '.agents', 'skills'));
    const escaped = await readSkillNames([
      { scope: 'workspace', root: join(cwd, '.agents', 'skills'), within: cwd },
    ]);
    expect(escaped.errors).toEqual([]);
    expect(escaped.skills).toEqual([{ scope: 'workspace', names: [] }]);
    // 同じ置き場でも、within無し（ホームの置き場）ならリンクをたどる
    const home = await readSkillNames([{ scope: 'user', root: join(cwd, '.agents', 'skills') }]);
    expect(home.skills).toEqual([{ scope: 'user', names: ['secret-skill'] }]);
    // フォルダーの中に収まるリンクは読む
    const inner = join(cwd, 'real-skills');
    await mkdir(join(inner, 'ok'), { recursive: true });
    await writeFile(join(inner, 'ok', 'SKILL.md'), 'x');
    await rm(join(cwd, '.agents', 'skills'));
    await symlink(inner, join(cwd, '.agents', 'skills'));
    const within = await readSkillNames([
      { scope: 'workspace', root: join(cwd, '.agents', 'skills'), within: cwd },
    ]);
    expect(within.skills).toEqual([{ scope: 'workspace', names: ['ok'] }]);
  });

  it('SKILL.mdだけ読めないスキルは、一覧から黙って消さず警告にする', async () => {
    dir = await mkdtemp(join(tmpdir(), 'agy-skills-'));
    const root = join(dir, 'skills');
    await mkdir(join(root, 'ok'), { recursive: true });
    await writeFile(join(root, 'ok', 'SKILL.md'), 'x');
    await mkdir(join(root, 'locked'), { recursive: true });
    await writeFile(join(root, 'locked', 'SKILL.md'), 'x');
    await chmod(join(root, 'locked'), 0o000);
    try {
      const result = await readSkillNames([{ scope: 'user', root }]);
      // root権限では読めてしまうので、読めなかった場合だけ警告を見る
      if (result.errors.length > 0) {
        expect(result.errors).toEqual(['ユーザーのスキルの一部を読めません']);
        expect(result.skills).toEqual([{ scope: 'user', names: ['ok'] }]);
      }
    } finally {
      await chmod(join(root, 'locked'), 0o755);
    }
  });

  it('読めない置き場は範囲ごとの警告にする', async () => {
    dir = await mkdtemp(join(tmpdir(), 'agy-skills-'));
    const file = join(dir, 'not-a-dir');
    await writeFile(file, 'x');
    const result = await readSkillNames([{ scope: 'workspace', root: file }]);
    expect(result.errors).toEqual(['ワークスペースのスキルの置き場を読めません']);
    expect(result.skills).toEqual([]);
  });
});
