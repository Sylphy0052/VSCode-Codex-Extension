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

function configure({ NOTEDOCK_API_URL, NOTEDOCK_WEB_URL, NOTEDOCK_PROJECTS }) {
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

// NoteDockの`page_size`の上限（`MAX_PAGE_SIZE`）。ページ送りはしない（Issue #2519）。
export const NOTE_LIMIT = 100;
// NoteDockの検索語の上限（`MAX_SEARCH_QUERY_LENGTH`）。
export const QUERY_LIMIT = 200;
// 画面へ返す本文の上限（文字数）。超えた分は切り、`truncated`で知らせる。
export const BODY_LIMIT = 200000;

function failure(error) {
  if ([401, 403].includes(error.cause)) return { error: '認証情報と閲覧権限を確認してください' };
  if (error.cause === 404) return { error: 'ノートが見つかりません' };
  return { error: 'ノートを取得できません。接続先とAPIの応答を確認してください' };
}

/**
 * 接続設定からNoteDockの窓口を作る（Issue #2519）。`env`は環境変数と同じ名前の項目を持つ。
 * 拡張は設定とSecretStorageから組み立てて渡し、単独起動は環境変数をそのまま渡す。
 */
export function createNoteDock(env = {}) {
  const token = env.NOTEDOCK_TOKEN;
  const config = configure(env);
  const projects = config.projects ?? {};

  async function get(path) {
    const response = await fetch(config.api + path, {
      headers: token ? { Authorization: 'Bearer ' + token } : {},
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('NoteDock API', { cause: response.status });
    }
    return response.json();
  }

  const registered = (id) => Number.isSafeInteger(id) && Object.values(projects).includes(id);

  function summary(note) {
    if (
      !Number.isSafeInteger(note?.id) ||
      note.id < 1 ||
      typeof note.title !== 'string' ||
      !Number.isFinite(Date.parse(note.updated_at))
    )
      throw new Error('Invalid note');
    return {
      id: note.id,
      title: note.title.slice(0, 200),
      project: typeof note.project_name === 'string' ? note.project_name.slice(0, 100) : '',
      updated: new Date(note.updated_at).toISOString(),
      url: config.web + '/notes/' + note.id,
    };
  }

  // /notesは期限切れトークンでもゲスト扱いになるため、先に本人確認する。
  async function confirmUser() {
    if (token) await get('/api/auth/me');
  }

  // 検索語はNoteDockがタイトルと本文から部分一致で探す。空白だけなら検索しない。
  async function notes(projectId, query = null) {
    if (config.error) return { error: config.error };
    const params = new URLSearchParams({
      page_size: String(NOTE_LIMIT),
      sort_by_pinned: 'false',
      sort_by: 'updated_at',
    });
    if (projectId !== null) {
      if (!registered(Number(projectId))) return { error: '未登録のプロジェクト' };
      params.set('project_id', String(Number(projectId)));
    }
    const term = typeof query === 'string' ? query.trim() : '';
    if (term.length > QUERY_LIMIT)
      return { error: '検索語は' + QUERY_LIMIT + '文字以内にしてください' };
    if (term) params.set('q', term);
    try {
      await confirmUser();
      const result = await get('/api/notes?' + params);
      if (!Array.isArray(result?.items)) return { error: 'ノート一覧の形式を確認してください' };
      // NoteDockは複数のプロジェクトIDで絞れないため、「全プロジェクト」は取得後に登録外を除く。
      const items = result.items
        .slice(0, NOTE_LIMIT)
        .filter((note) => projectId !== null || registered(note?.project_id))
        .map(summary);
      return { items, guest: !token, limit: NOTE_LIMIT };
    } catch (error) {
      return failure(error);
    }
  }

  // 本文はMarkdownの原文のまま返す。画面はテキストとして出し、HTMLとして解釈しない。
  async function note(noteId) {
    if (config.error) return { error: config.error };
    const id = Number(noteId);
    if (!/^[1-9][0-9]{0,15}$/.test(String(noteId ?? '')) || !Number.isSafeInteger(id))
      return { error: 'ノートIDを確認してください' };
    try {
      await confirmUser();
      const result = await get('/api/notes/' + id);
      if (result?.id !== id || typeof result.content_md !== 'string')
        return { error: 'ノートの形式を確認してください' };
      if (!registered(result.project_id)) return { error: '未登録のプロジェクト' };
      return {
        ...summary(result),
        body: result.content_md.slice(0, BODY_LIMIT),
        truncated: result.content_md.length > BODY_LIMIT,
        guest: !token,
      };
    } catch (error) {
      return failure(error);
    }
  }

  // 画面の「NoteDock」欄を出すかどうか。URLが不正でも出し、一覧の側で設定の誤りを知らせる。
  return { enabled: Boolean(env.NOTEDOCK_API_URL), projects, notes, note };
}

// 単独起動と、拡張の設定が空のときに使う既定の窓口。読み込み時に1回だけ作る。
export const defaultNoteDock = createNoteDock(process.env);
export const { projects, notes, note } = defaultNoteDock;
