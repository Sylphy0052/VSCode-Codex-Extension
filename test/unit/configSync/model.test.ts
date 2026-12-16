import { describe, expect, it } from 'vitest';
import {
  buildDiff,
  hashSkillFiles,
  parseAntigravityMcp,
  parseClaudeMcp,
  parseCodexMcp,
  parseMcpServers,
  selectItems,
  writeMcpEntry,
  type McpEntry,
} from '../../../src/configSync/model';

function entryOf(parsed: ReturnType<typeof parseClaudeMcp>): McpEntry {
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.entry;
}

describe('configSync/model 読み取り', () => {
  it('Claude Codeのstdioとhttpを読む', () => {
    const stdio = entryOf(
      parseClaudeMcp('a', { type: 'stdio', command: 'node', args: ['x.js'], env: { FOO: '1' } }),
    );
    expect(stdio).toMatchObject({
      transport: 'stdio',
      command: 'node',
      args: ['x.js'],
      env: { FOO: '1' },
    });
    const http = entryOf(parseClaudeMcp('b', { type: 'http', url: 'https://example.com/mcp' }));
    expect(http).toMatchObject({ transport: 'http', url: 'https://example.com/mcp' });
  });

  it('Claude Codeのsse・ws・type無しurlは未対応', () => {
    expect(parseClaudeMcp('s', { type: 'sse', url: 'https://e.com' }).ok).toBe(false);
    expect(parseClaudeMcp('w', { type: 'ws', url: 'wss://e.com' }).ok).toBe(false);
    expect(parseClaudeMcp('u', { url: 'https://e.com' }).ok).toBe(false);
  });

  it('Codexの正規化済み項目を読み、nullとenvironment_id=localは無視する', () => {
    const entry = entryOf(
      parseCodexMcp('a', {
        command: 'node',
        args: [],
        env: {},
        cwd: '/tmp',
        environment_id: 'local',
        enabled: false,
        startup_timeout_sec: null,
        tool_timeout_sec: null,
      }),
    );
    expect(entry).toMatchObject({ cwd: '/tmp', enabled: false });
  });

  it('Codexの写せない項目（bearer_token_env_var・タイムアウト）は未対応', () => {
    expect(parseCodexMcp('b', { url: 'https://e.com', bearer_token_env_var: 'T' }).ok).toBe(false);
    expect(parseCodexMcp('c', { command: 'x', startup_timeout_sec: 20 }).ok).toBe(false);
  });

  it('Antigravityのserver Urlとdisabledを読む', () => {
    const entry = entryOf(
      parseAntigravityMcp('r', { serverUrl: 'https://e.com/mcp', disabled: true }),
    );
    expect(entry).toMatchObject({ transport: 'http', url: 'https://e.com/mcp', enabled: false });
    expect(parseAntigravityMcp('o', { command: 'x', oauth: { a: 1 } }).ok).toBe(false);
  });

  it('不正なサーバー名は未対応', () => {
    expect(parseMcpServers('claude', { 'a.b/../c': { command: 'x' } })[0]?.ok).toBe(false);
  });
});

describe('configSync/model 書き出し', () => {
  const stdio: McpEntry = {
    name: 'a',
    transport: 'stdio',
    command: 'node',
    args: ['x.js'],
    env: {},
    cwd: '/tmp',
    url: undefined,
    headers: {},
    enabled: true,
  };

  it('Codexへは名前に「.」を含むサーバーを書かない（keyPathで入れ子になる）', () => {
    expect(writeMcpEntry('codex', { ...stdio, name: 'a.b' })).toMatchObject({ ok: false });
    expect(writeMcpEntry('antigravity', { ...stdio, name: 'a.b' }).ok).toBe(true);
  });

  it('Claude Codeはcwdと無効化を持てないので未対応、typeは必ず書く', () => {
    expect(writeMcpEntry('claude', stdio).ok).toBe(false);
    expect(writeMcpEntry('claude', { ...stdio, cwd: undefined, enabled: false }).ok).toBe(false);
    expect(writeMcpEntry('claude', { ...stdio, cwd: undefined })).toEqual({
      ok: true,
      value: { type: 'stdio', command: 'node', args: ['x.js'] },
    });
  });

  it('AntigravityはhttpをserverUrlで、無効をdisabledで書く', () => {
    const http: McpEntry = {
      ...stdio,
      transport: 'http',
      command: undefined,
      args: [],
      cwd: undefined,
      url: 'https://e.com/mcp',
      enabled: false,
    };
    expect(writeMcpEntry('antigravity', http)).toEqual({
      ok: true,
      value: { serverUrl: 'https://e.com/mcp', disabled: true },
    });
  });

  it('認証情報を含む項目は書かず、理由に値を含めない', () => {
    const withToken = { ...stdio, cwd: undefined, env: { API_TOKEN: 'sekrit-value' } };
    const result = writeMcpEntry('codex', withToken);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('sekrit-value');
    const auth = { ...stdio, transport: 'http' as const, headers: { Authorization: 'Bearer x' } };
    expect(writeMcpEntry('codex', auth).ok).toBe(false);
    const urlCred = { ...auth, headers: {}, url: 'https://u:p@e.com/mcp' };
    expect(writeMcpEntry('codex', urlCred).ok).toBe(false);
  });
});

describe('configSync/model 値からの認証情報検出', () => {
  const base: McpEntry = {
    name: 'a',
    transport: 'stdio',
    command: 'node',
    args: [],
    env: {},
    cwd: undefined,
    url: undefined,
    headers: {},
    enabled: true,
  };

  it('args・env値・headers値の秘密らしい値と、解釈できないurlは未対応', () => {
    expect(writeMcpEntry('codex', { ...base, args: ['--token=abcdef123'] }).ok).toBe(false);
    expect(writeMcpEntry('codex', { ...base, env: { FOO: 'ghp_' + 'a'.repeat(24) } }).ok).toBe(
      false,
    );
    const http = { ...base, transport: 'http' as const, command: undefined };
    expect(
      writeMcpEntry('codex', { ...http, headers: { 'X-Foo': 'Bearer abcdefghijkl' } }).ok,
    ).toBe(false);
    expect(writeMcpEntry('codex', { ...http, url: 'not a url' }).ok).toBe(false);
    expect(writeMcpEntry('codex', { ...base, args: ['--port=80'] }).ok).toBe(true);
  });

  it('画面向けの概要はurlのパスを含めない', () => {
    const diff = buildDiff({
      target: 'codex',
      fromMcp: [
        {
          ok: true,
          entry: {
            ...base,
            transport: 'http',
            command: undefined,
            url: 'https://e.com/p/abc123/mcp',
          },
        },
      ],
      toMcp: [],
      fromSkills: [],
      toSkills: [],
    });
    expect(diff.items[0]?.summary?.url).toBe('https://e.com');
  });

  it('宛先の同名項目が読めないときは上書きになると理由に出す', () => {
    const diff = buildDiff({
      target: 'codex',
      fromMcp: [{ ok: true, entry: base }],
      toMcp: [{ ok: false, name: 'a', reason: '項目(oauth)' }],
      fromSkills: [],
      toSkills: [],
    });
    expect(diff.items[0]).toMatchObject({ status: 'update' });
    expect(diff.items[0]?.reason).toContain('失われる');
  });
});

describe('configSync/model 差分と選択', () => {
  const from = parseMcpServers('codex', {
    added: { command: 'a' },
    changed: { command: 'b', args: ['1'] },
    same: { command: 'c' },
    secret: { command: 'd', env: { MY_PASSWORD: 'x' } },
  });
  const to = parseMcpServers('antigravity', {
    changed: { command: 'b', args: ['2'] },
    same: { command: 'c' },
  });
  const diff = buildDiff({
    target: 'antigravity',
    fromMcp: from,
    toMcp: to,
    fromSkills: [
      { name: 'new', hash: 'h1' },
      { name: 'diff', hash: 'h2' },
      { name: 'eq', hash: 'h3' },
      { name: '../bad', hash: 'h4' },
    ],
    toSkills: [
      { name: 'diff', hash: 'other' },
      { name: 'eq', hash: 'h3' },
    ],
  });
  const status = (id: string) => diff.items.find((i) => i.id === id)?.status;

  it('追加・更新・同じ・未対応に分ける', () => {
    expect(status('mcp:added')).toBe('add');
    expect(status('mcp:changed')).toBe('update');
    expect(status('mcp:same')).toBe('same');
    expect(status('mcp:secret')).toBe('unsupported');
    expect(status('skill:new')).toBe('add');
    expect(status('skill:diff')).toBe('update');
    expect(status('skill:eq')).toBe('same');
    expect(status('skill:../bad')).toBe('unsupported');
  });

  it('概要はenvとheadersの値を持たない', () => {
    const summary = diff.items.find((i) => i.id === 'mcp:changed')?.summary;
    expect(summary).toMatchObject({ envKeys: [], headerKeys: [] });
  });

  it('選択はadd/updateだけ通し、不正なidを拒否する', () => {
    expect(selectItems(diff, ['mcp:added', 'skill:diff']).ok).toBe(true);
    expect(selectItems(diff, ['mcp:same']).ok).toBe(false);
    expect(selectItems(diff, ['mcp:secret']).ok).toBe(false);
    expect(selectItems(diff, ['mcp:nothing']).ok).toBe(false);
    expect(selectItems(diff, ['mcp:added', 'mcp:added']).ok).toBe(false);
  });
});

describe('hashSkillFiles', () => {
  it('順序に依らず、中身とパスの違いで変わる', () => {
    const a = { path: 'SKILL.md', content: Buffer.from('x') };
    const b = { path: 'r/y.md', content: Buffer.from('y') };
    expect(hashSkillFiles([a, b])).toBe(hashSkillFiles([b, a]));
    expect(hashSkillFiles([a])).not.toBe(hashSkillFiles([{ ...a, content: Buffer.from('z') }]));
    expect(hashSkillFiles([a])).not.toBe(hashSkillFiles([{ ...a, path: 'o.md' }]));
  });
});
