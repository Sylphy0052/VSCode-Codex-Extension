import { describe, expect, it } from 'vitest';
import {
  alignPluginSkillNames,
  readInitCapabilities,
  readMcpStatusCapabilities,
} from '../../src/claude/capabilitiesSource';

describe('readInitCapabilities', () => {
  it('initでなければundefined', () => {
    expect(readInitCapabilities({ type: 'assistant' })).toBeUndefined();
  });

  it('mcp__のツールを除き、pluginは名前だけ読む', () => {
    const result = readInitCapabilities({
      type: 'system',
      subtype: 'init',
      tools: ['Bash', 'mcp__a__t', 'Read', 1],
      skills: ['x', 'y'],
      plugins: [{ name: 'p', path: '/p' }, { path: '/q' }],
    });
    expect(result).toEqual({ builtinTools: ['Bash', 'Read'], skills: ['x', 'y'], plugins: ['p'] });
  });

  it('項目が無ければ空配列', () => {
    expect(readInitCapabilities({ type: 'system', subtype: 'init' })).toEqual({
      builtinTools: [],
      skills: [],
      plugins: [],
    });
  });
});

describe('readMcpStatusCapabilities', () => {
  it('一覧が無ければundefined', () => {
    expect(readMcpStatusCapabilities({})).toBeUndefined();
    expect(readMcpStatusCapabilities(undefined)).toBeUndefined();
  });

  it('コネクタの読み込み中は空の一覧と印を返す（CLI 2.1.351の実測）', () => {
    const result = readMcpStatusCapabilities({ mcpServers: [], connectorsPending: true });
    expect(result).toMatchObject({ candidates: [], observed: [], connectorsPending: true });
    expect(readMcpStatusCapabilities({ mcpServers: [] })?.connectorsPending).toBe(false);
  });

  it('状態ごとに観測と候補を作る', () => {
    const result = readMcpStatusCapabilities({
      mcpServers: [
        { name: 'a', status: 'connected', scope: 'user', tools: [{ name: 't1' }, { name: 't2' }] },
        { name: 'b', status: 'disabled' },
        { name: 'c', status: 'pending' },
        { name: 'd', status: 'needs-auth' },
        { name: 'e', status: 'failed', error: 'boom' },
        { name: 'f', status: 'failed' },
        { name: 'g', status: 'weird' },
        { status: 'connected' },
      ],
    });
    expect(result?.candidates).toEqual([
      { kind: 'mcpServer', origin: 'user', name: 'a', enabled: true },
      { kind: 'mcpServer', origin: 'mcp', name: 'b', enabled: false },
      { kind: 'mcpServer', origin: 'mcp', name: 'c', enabled: true },
      { kind: 'mcpServer', origin: 'mcp', name: 'd', enabled: true },
      { kind: 'mcpServer', origin: 'mcp', name: 'e', enabled: true },
      { kind: 'mcpServer', origin: 'mcp', name: 'f', enabled: true },
      { kind: 'mcpServer', origin: 'mcp', name: 'g', enabled: true },
    ]);
    expect(result?.observed).toEqual([
      { name: 'a', state: 'available', tools: ['t1', 't2'] },
      { name: 'b', state: 'disabled', tools: undefined },
      { name: 'c', state: 'pending', tools: undefined },
      { name: 'd', state: 'failed', reason: '認証が必要です', tools: undefined },
      { name: 'e', state: 'failed', reason: 'boom', tools: undefined },
      { name: 'f', state: 'failed', reason: '接続に失敗しました', tools: undefined },
      { name: 'g', state: 'pending', tools: undefined },
    ]);
  });
});

describe('alignPluginSkillNames（#2660）', () => {
  const unknown = (name: string) => ({ name, origin: 'unknown' });

  it('候補が接頭辞なしで、実行時だけプラグイン接頭辞付きなら候補名へそろえる', () => {
    expect(
      alignPluginSkillNames(
        [unknown('pdf'), { name: 'p', origin: 'plugin' }, unknown('own')],
        ['anthropic-skills:pdf', 'x:p', 'own', 'extra'],
      ),
    ).toEqual(['pdf', 'p', 'own', 'extra']);
  });

  it('ユーザー定義・プロジェクト定義の候補へは寄せない', () => {
    expect(
      alignPluginSkillNames(
        [
          { name: 'u', origin: 'user' },
          { name: 'q', origin: 'project' },
        ],
        ['a:u', 'a:q'],
      ),
    ).toEqual(['a:u', 'a:q']);
  });

  it('候補に無い接頭辞違いの同名スキルが2つあれば、どちらも寄せない', () => {
    expect(alignPluginSkillNames([unknown('pdf')], ['a:pdf', 'b:pdf'])).toEqual(['a:pdf', 'b:pdf']);
  });

  it('同名の接頭辞付きが候補にあれば、残りの1つだけを寄せる', () => {
    expect(alignPluginSkillNames([unknown('pdf'), unknown('b:pdf')], ['a:pdf', 'b:pdf'])).toEqual([
      'pdf',
      'b:pdf',
    ]);
  });

  it('接頭辞付きの名前が候補にあれば、その名前のまま照合する', () => {
    expect(alignPluginSkillNames([unknown('pdf'), unknown('a:pdf')], ['a:pdf'])).toEqual(['a:pdf']);
  });

  it('実行時に接頭辞なしの同名もあれば、接頭辞付きは別スキルとして残す', () => {
    expect(alignPluginSkillNames([unknown('pdf')], ['pdf', 'a:pdf'])).toEqual(['pdf', 'a:pdf']);
  });

  it('候補に無い名前と、接頭辞や名前が空のものは変えない', () => {
    expect(alignPluginSkillNames([unknown('x')], ['a:y', ':x', 'a:'])).toEqual(['a:y', ':x', 'a:']);
  });
});
