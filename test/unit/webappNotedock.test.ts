import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// webapp/notedock.js は読み込み時に環境変数を読むため、偽のNoteDockを立ててから読む（Issue #2519）。
interface NoteDockModule {
  notes(
    projectId: string | null,
    query?: string | null,
  ): Promise<{
    error?: string;
    items?: { id: number; title: string; project: string; url: string }[];
    limit?: number;
  }>;
  note(noteId: string | null): Promise<{
    error?: string;
    id?: number;
    body?: string;
    truncated?: boolean;
  }>;
  NOTE_LIMIT: number;
  QUERY_LIMIT: number;
  BODY_LIMIT: number;
}

const requests: URL[] = [];
let detail: Record<string, unknown> = {};
let listing: Record<string, unknown>[] = [];
let status = 200;
let server: Server;
let mod: NoteDockModule;

const stamp = '2026-12-17T00:00:00Z';
const item = (id: number, projectId: number | null) => ({
  id,
  title: 'note ' + id,
  project_id: projectId,
  project_name: projectId === null ? null : 'p' + projectId,
  updated_at: stamp,
});

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push(url);
    res.setHeader('Content-Type', 'application/json');
    if (status !== 200) return res.writeHead(status).end('{}');
    if (url.pathname === '/api/auth/me') return res.end('{"id":1}');
    if (url.pathname === '/api/notes') return res.end(JSON.stringify({ items: listing }));
    if (url.pathname.startsWith('/api/notes/')) return res.end(JSON.stringify(detail));
    res.writeHead(404).end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  vi.stubEnv('NOTEDOCK_API_URL', 'http://127.0.0.1:' + port);
  vi.stubEnv('NOTEDOCK_TOKEN', 'token');
  vi.stubEnv('NOTEDOCK_PROJECTS', '{"MyApp":12}');
  vi.resetModules();
  const name = 'notedock';
  mod = (await import(`../../webapp/${name}.js`)) as unknown as NoteDockModule;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  requests.length = 0;
  status = 200;
  listing = [];
  detail = {};
});

const listRequest = () => requests.find((url) => url.pathname === '/api/notes');

describe('NoteDockの一覧と検索（#2519）', () => {
  it('上限100件で取得し、検索語を前後の空白を除いてqで渡す', async () => {
    listing = [item(1, 12)];
    const result = await mod.notes('12', '  設計  ');
    expect(result.items?.map((note) => note.id)).toEqual([1]);
    expect(result.limit).toBe(100);
    expect(listRequest()?.searchParams.get('page_size')).toBe(String(mod.NOTE_LIMIT));
    expect(listRequest()?.searchParams.get('project_id')).toBe('12');
    expect(listRequest()?.searchParams.get('q')).toBe('設計');
    // 期限切れトークンをゲスト扱いにしないよう、一覧の前に本人確認する。
    expect(requests[0]?.pathname).toBe('/api/auth/me');
  });

  it('空白だけの検索語はqを付けない', async () => {
    await mod.notes(null, '   ');
    expect(listRequest()?.searchParams.has('q')).toBe(false);
  });

  it('上限を超える検索語はNoteDockへ送らない', async () => {
    const result = await mod.notes(null, 'あ'.repeat(mod.QUERY_LIMIT + 1));
    expect(result.error).toContain('200文字以内');
    expect(requests).toHaveLength(0);
  });

  it('全プロジェクトの一覧は、登録外とプロジェクト無しのノートを除く', async () => {
    listing = [item(1, 12), item(2, 99), item(3, null)];
    const result = await mod.notes(null);
    expect(result.items?.map((note) => note.id)).toEqual([1]);
    expect(listRequest()?.searchParams.has('project_id')).toBe(false);
  });

  it('未登録のプロジェクトは取得しない', async () => {
    expect((await mod.notes('99')).error).toBe('未登録のプロジェクト');
    expect(requests).toHaveLength(0);
  });
});

describe('NoteDockのノート本文（#2519）', () => {
  it('登録済みプロジェクトのノートは本文を返す', async () => {
    detail = { ...item(5, 12), content_md: '# 見出し\n<script>x</script>' };
    const result = await mod.note('5');
    expect(result.id).toBe(5);
    expect(result.body).toBe('# 見出し\n<script>x</script>');
    expect(result.truncated).toBe(false);
    expect(requests.map((url) => url.pathname)).toEqual(['/api/auth/me', '/api/notes/5']);
  });

  it('登録外のプロジェクトのノートは本文を返さない', async () => {
    detail = { ...item(5, 99), content_md: '秘密' };
    const result = await mod.note('5');
    expect(result).toEqual({ error: '未登録のプロジェクト' });
  });

  it('上限を超える本文は切り詰めて知らせる', async () => {
    detail = { ...item(5, 12), content_md: 'a'.repeat(mod.BODY_LIMIT + 1) };
    const result = await mod.note('5');
    expect(result.body).toHaveLength(mod.BODY_LIMIT);
    expect(result.truncated).toBe(true);
  });

  it.each([null, '', '0', '-1', '1.5', '1e3', '../5', '12345678901234567'])(
    '不正なID %s はNoteDockへ送らない',
    async (value) => {
      expect((await mod.note(value)).error).toBe('ノートIDを確認してください');
      expect(requests).toHaveLength(0);
    },
  );

  it('応答のIDが違うときは返さない', async () => {
    detail = { ...item(6, 12), content_md: 'x' };
    expect((await mod.note('5')).error).toBe('ノートの形式を確認してください');
  });

  it('404はノートが見つからないと返す', async () => {
    status = 404;
    expect((await mod.note('5')).error).toBe('ノートが見つかりません');
  });

  it('401は認証情報の確認を促す', async () => {
    status = 401;
    expect((await mod.note('5')).error).toBe('認証情報と閲覧権限を確認してください');
  });
});
