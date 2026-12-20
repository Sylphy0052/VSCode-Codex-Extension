import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createReviewJail, mcpMasks } from '../../src/antigravity/reviewJail';

// 交代先の隔離はMCPの設定を空で覆う（Issue #2428）
describe.runIf(process.platform === 'linux')('交代先の隔離のMCP隠し', () => {
  let root: string;
  let home: string;
  let cwd: string;
  let config: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agy-takeover-test-'));
    home = join(root, 'home');
    cwd = join(root, 'work');
    config = join(home, '.gemini', 'config');
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    mkdirSync(config, { recursive: true });
    mkdirSync(join(cwd, '.agents'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), '{}');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const pairs = (args: string[], flag: string): string[][] => {
    const out: string[][] = [];
    args.forEach((a, i) => {
      if (a === flag) out.push([args[i + 1]!, args[i + 2]!]);
    });
    return out;
  };

  it('存在する利用者とプロジェクトの設定を、同じ空のファイルで覆い、pluginsは空にする', () => {
    const user = join(config, 'mcp_config.json');
    const project = join(cwd, '.agents', 'mcp_config.json');
    writeFileSync(user, '{"mcpServers":{"a":{}}}');
    writeFileSync(project, '{"mcpServers":{"b":{}}}');
    mkdirSync(join(config, 'plugins'));
    const hidden = join(root, 'hidden');
    mkdirSync(hidden);
    const masks = mcpMasks(home, cwd, hidden);
    const binds = pairs(masks, '--ro-bind');
    expect(binds.map(([, dest]) => dest).sort()).toEqual([project, user].sort());
    const sources = new Set(binds.map(([src]) => src));
    expect(sources.size).toBe(1);
    const [empty] = [...sources];
    expect(readFileSync(empty!, 'utf8')).toBe('');
    expect(empty!.startsWith(hidden)).toBe(true);
    expect(masks).toContain('--tmpfs');
    expect(masks[masks.indexOf('--tmpfs') + 1]).toBe(join(config, 'plugins'));
  });

  it('無い設定とpluginsは覆わない', () => {
    const hidden = join(root, 'hidden');
    mkdirSync(hidden);
    expect(mcpMasks(home, cwd, hidden)).toEqual([]);
    writeFileSync(join(cwd, '.agents', 'mcp_config.json'), '{}');
    const masks = mcpMasks(home, cwd, hidden);
    expect(pairs(masks, '--ro-bind').map(([, d]) => d)).toEqual([
      join(cwd, '.agents', 'mcp_config.json'),
    ]);
    expect(masks).not.toContain('--tmpfs');
  });

  it('交代先の隔離だけが覆い、従来の用途では覆わない', () => {
    const user = join(config, 'mcp_config.json');
    writeFileSync(user, '{}');
    mkdirSync(join(config, 'plugins'));
    const plain = createReviewJail(home, cwd);
    const plainArgs = plain.wrap('agy', ['acp']).args;
    expect(plainArgs).not.toContain(user);
    expect(plainArgs).not.toContain(join(config, 'plugins'));
    plain.dispose();

    const jail = createReviewJail(home, cwd, true);
    const { args } = jail.wrap('agy', ['acp']);
    expect(args.slice(-3)).toEqual(['--', 'agy', 'acp']);
    expect(pairs(args, '--ro-bind').map(([, d]) => d)).toContain(user);
    // 覆いは隔離の末尾（`--`の直前の並び）にあり、先の重ねを上書きできる
    expect(args.lastIndexOf(user)).toBeGreaterThan(args.indexOf('TMPDIR'));
    expect(args).toContain(join(config, 'plugins'));
    const empty = pairs(args, '--ro-bind').find(([, d]) => d === user)![0]!;
    expect(readFileSync(empty, 'utf8')).toBe('');
    // 空の設定は書ける一時フォルダーの外に置く
    const tmp = args[args.indexOf('TMPDIR') + 1]!;
    expect(empty.startsWith(tmp)).toBe(false);
    jail.dispose();
    return vi.waitFor(() => expect(existsSync(empty)).toBe(false));
  });
});
