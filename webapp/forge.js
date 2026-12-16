// 接続先は利用者が明示したリポジトリだけ。会話の内容やgitの設定からURLを組み立てない。
export function forgeLinks() {
  try {
    const repositories = JSON.parse(process.env.FORGE_REPOSITORIES || '{}');
    if (!repositories || typeof repositories !== 'object' || Array.isArray(repositories))
      throw new Error();
    return Object.fromEntries(
      Object.entries(repositories).map(([project, repository]) => {
        const url = new URL(repository);
        if (
          url.protocol !== 'https:' ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          url.pathname.split('/').filter(Boolean).length < 2
        )
          throw new Error();
        const github = url.hostname === 'github.com';
        const base = url.href.replace(/\/$/, '').replace(/\.git$/, '') + (github ? '/' : '/-/');
        return [
          project,
          {
            name: github ? 'GitHub' : 'GitLab',
            issues: base + 'issues',
            reviews: base + (github ? 'pulls' : 'merge_requests'),
          },
        ];
      }),
    );
  } catch {
    return null;
  }
}
