const { NOTEDOCK_API_URL, NOTEDOCK_WEB_URL, NOTEDOCK_TOKEN, NOTEDOCK_PROJECTS } = process.env;

function origin(value) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Invalid origin');
  }
  return url.origin;
}

function configure() {
  if (!NOTEDOCK_API_URL) return { error: '未設定' };
  try {
    const api = origin(NOTEDOCK_API_URL);
    const web = origin(NOTEDOCK_WEB_URL || api);
    const projects = JSON.parse(NOTEDOCK_PROJECTS || '{}');
    if (
      !projects ||
      typeof projects !== 'object' ||
      Array.isArray(projects) ||
      !Object.values(projects).every((id) => Number.isSafeInteger(id) && id > 0)
    ) {
      throw new Error('Invalid projects');
    }
    return { api, web, projects };
  } catch {
    return { error: '接続設定を確認してください' };
  }
}

const config = configure();
export const projects = config.projects ?? {};

async function get(path) {
  const response = await fetch(config.api + path, {
    headers: NOTEDOCK_TOKEN ? { Authorization: 'Bearer ' + NOTEDOCK_TOKEN } : {},
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('NoteDock API', { cause: response.status });
  }
  return response.json();
}

export async function notes(projectId) {
  if (config.error) return { error: config.error };
  const params = new URLSearchParams({
    page_size: '20',
    sort_by_pinned: 'false',
    sort_by: 'updated_at',
  });
  if (projectId !== null) {
    if (!Object.values(projects).includes(Number(projectId)))
      return { error: '未登録のプロジェクト' };
    params.set('project_id', String(Number(projectId)));
  }
  try {
    // /notesは期限切れトークンでもゲスト扱いになるため、先に本人確認する。
    if (NOTEDOCK_TOKEN) await get('/api/auth/me');
    const result = await get('/api/notes?' + params);
    if (!Array.isArray(result?.items)) return { error: 'ノート一覧の形式を確認してください' };
    const items = result.items.slice(0, 20).map((note) => {
      if (
        !Number.isSafeInteger(note.id) ||
        note.id < 1 ||
        typeof note.title !== 'string' ||
        !Number.isFinite(Date.parse(note.updated_at))
      )
        throw new Error('Invalid note');
      return {
        title: note.title.slice(0, 200),
        project: typeof note.project_name === 'string' ? note.project_name.slice(0, 100) : '',
        updated: new Date(note.updated_at).toISOString(),
        url: config.web + '/notes/' + note.id,
      };
    });
    return { items, guest: !NOTEDOCK_TOKEN };
  } catch (error) {
    if ([401, 403].includes(error.cause)) return { error: '認証情報と閲覧権限を確認してください' };
    return { error: 'ノートを取得できません。接続先とAPIの応答を確認してください' };
  }
}
