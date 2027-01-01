import { mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALLOWED, isAlive, Lab, REPOSITORY } from './publishLab';

const PAGE = `https://${REPOSITORY}`;
const SECRET = `token = "abc12345${'678x'}"`;

let lab: Lab;
beforeEach(() => {
  lab = new Lab();
  lab.says('gh', 'repo-view', {
    ...{ url: PAGE, isFork: false, defaultBranchRef: { name: 'main' } },
  });
  lab.says('gh', 'api-user', { login: 'Me' });
  lab.says('glab', 'repo-view', {
    ...{ web_url: PAGE, default_branch: 'main', forked_from_project: null },
  });
  lab.says('glab', 'api-user', { username: 'me' });
  gitHub();
  gitLab();
});
afterEach(() => vi.unstubAllEnvs());

/** ghが返すPR。 */
const gitHub = (change: object = {}): void =>
  lab.says('gh', 'pr-view', {
    ...{ url: `${PAGE}/pull/7`, state: 'OPEN', isCrossRepository: false },
    ...{ baseRefName: 'main', headRefName: 'feat/x', author: { login: 'me' } },
    ...change,
  });
/** glabが返すMR。 */
const gitLab = (change: object = {}): void =>
  lab.says('glab', 'mr-view', {
    ...{ web_url: `${PAGE}/-/merge_requests/7`, state: 'opened' },
    ...{ source_project_id: 1, target_project_id: 1, author: { username: 'me' } },
    ...{ target_branch: 'main', source_branch: 'feat/x', force_remove_source_branch: false },
    ...change,
  });

const passes = async (command: string, to = 'main'): Promise<void> => {
  expect(await lab.decide(command)).toMatchObject({ how: 'allow', to: `${REPOSITORY}の${to}` });
};
const asks = async (command: string, why: RegExp): Promise<void> => {
  const verdict = await lab.decide(command);
  expect(verdict).toMatchObject({ how: 'ask', reason: expect.stringMatching(why) as string });
};

const GH_CREATE = 'gh pr create --title t --body b --base main --head feat/x';
const GLAB_CREATE =
  'glab mr create --title t --description d --source-branch feat/x --target-branch main --yes';

describe('PRとMRの作成', () => {
  it.each([
    GH_CREATE,
    'gh pr create -t t -b b -B main -H feat/x -d',
    'gh pr create --title t --body b --head feat/x',
    `gh pr create --title t --body b --head feat/x -R ${REPOSITORY}`,
    `gh pr create --title t --body b --head feat/x -R ${PAGE}`,
    `${GH_CREATE} 2>&1 | tail -1`,
    GLAB_CREATE,
    'glab mr create -t t -d d -s feat/x -b main -y --remove-source-branch',
    `${GLAB_CREATE} -R ${PAGE}`,
  ])('許したマージ先なら、聞かずに通す: %s', (command) => passes(command));

  it('送り元を省いたら、今いるブランチの中身も確かめる', async () => {
    await passes('gh pr create --title t --body b', 'main、lab.example/me/appのfeat/x');
    lab.git('push', '-q', 'origin', 'feat/x');
    await passes('gh pr create --title t --body b');
    lab.commit('c.txt', `${SECRET}\n`);
    await asks('gh pr create --title t --body b', /認証情報/);
    // 送り元を書いたときは、ghは何も送らない
    await passes('gh pr create --title t --body b --head feat/x');
  });

  it('送り元を省いて、作業ブランチにいなければ聞く', async () => {
    lab.git('switch', '-q', '-c', 'topic');
    await asks('gh pr create --title t --body b', /許した行き先ではない（topic）/);
  });

  it('送り元を省いて、手元と相手でブランチの名前が違えば聞く', async () => {
    lab.git('push', '-q', '-u', 'origin', 'feat/x:feat/y');
    await asks('gh pr create --title t --body b', /名前が、手元と相手で違う/);
  });

  it('許していないマージ先なら聞く', async () => {
    await asks(
      GH_CREATE.replace('--base main', '--base release'),
      /許した行き先ではない（release）/,
    );
    await asks(
      GLAB_CREATE.replace('--target-branch main', '--target-branch release'),
      /許した行き先ではない（release）/,
    );
    lab.says('gh', 'repo-view', {
      ...{ url: PAGE, isFork: false, defaultBranchRef: { name: 'develop' } },
    });
    await asks('gh pr create --title t --body b --head feat/x', /許した行き先ではない（develop）/);
  });

  it('マージ先が書いていなくて、決めきれなければ聞く', async () => {
    await asks('glab mr create -t t -d d -s feat/x -y', /マージ先のブランチを書いていない/);
    lab.git('config', 'branch.feat/x.gh-merge-base', 'release');
    await asks('gh pr create --title t --body b --head feat/x', /手元の設定で決まる/);
    await passes(GH_CREATE);
  });

  it('forkに作るか、別の持ち主のブランチから作るなら聞く', async () => {
    await asks(GH_CREATE.replace('--head ', '--head you:'), /別の持ち主/);
    lab.says('gh', 'repo-view', { url: PAGE, isFork: true, defaultBranchRef: { name: 'main' } });
    await asks(GH_CREATE, /fork/);
    lab.says('glab', 'repo-view', { web_url: PAGE, forked_from_project: { id: 2 } });
    await asks(GLAB_CREATE, /fork/);
  });

  it('答えたリポジトリが、思った物と違えば聞く', async () => {
    const moved = 'https://lab.example/you/app';
    lab.says('gh', 'repo-view', { url: moved, isFork: false, defaultBranchRef: { name: 'main' } });
    lab.says('glab', 'repo-view', { web_url: moved, forked_from_project: null });
    await asks(GH_CREATE, /許したリポジトリと違う/);
    await asks(GLAB_CREATE, /許したリポジトリと違う/);
  });

  it.each(['--fill', '--web', '--recover x', '--template x', '--project x', 'extra'])(
    '確かめ方を知らない指定か、余分な語があれば聞く: %s',
    (more) => asks(`${GH_CREATE} ${more}`, /知らない指定|余分な語/),
  );
  it.each(['--fill', '--push', '--web', '--recover', '--allow-collaboration', '-H you/app'])(
    'glabでも聞く: %s',
    (more) => asks(`${GLAB_CREATE} ${more}`, /知らない指定/),
  );
});

describe('送る文', () => {
  it('認証情報があれば聞く', async () => {
    await asks(`gh pr create --title t --body '${SECRET}' --head feat/x`, /認証情報/);
    await asks(`gh pr create --title '${SECRET}' --body b --head feat/x`, /認証情報/);
    await asks(`gh pr merge 7 --merge --body '${SECRET}'`, /認証情報/);
    await asks(`glab mr merge 7 --yes --message '${SECRET}'`, /認証情報/);
    await asks(`glab mr create -t t -d '${SECRET}' -s feat/x -b main -y`, /認証情報/);
  });

  it('ファイルと、読んで渡す文の中も見る', async () => {
    lab.file('body.md', 'plain\n');
    lab.file('bad.md', `${SECRET}\n`);
    const withBody = (body: string) => `gh pr create --title t --head feat/x ${body}`;
    await passes(withBody('--body-file body.md'));
    await passes(withBody('--body "$(cat body.md)"'));
    await passes(withBody("--body-file - <<'EOF'\nplain\nEOF"));
    await passes(withBody('--body "$(cat <<\'EOF\'\nplain `x`\nEOF\n)"'));
    // 引用符が無いと、空白の所で別の語に分かれる
    await asks(withBody('--body $(cat body.md)'), /決まらない部分/);
    await asks(withBody('--body-file bad.md'), /認証情報/);
    await asks(withBody('--body "$(cat bad.md)"'), /認証情報/);
    await asks(withBody(`--body-file - <<'EOF'\n${SECRET}\nEOF`), /認証情報/);
    await asks(withBody(`--body "$(cat <<'EOF'\n${SECRET}\nEOF\n)"`), /認証情報/);
    await asks(withBody('--body-file none.md'), /中身を確かめられない/);
    await asks(withBody('--body-file -'), /送る文を読めない/);
    await asks(withBody('--body "$(./make.sh)"'), /決まらない部分/);
    await asks(withBody('--body "$(git rev-parse HEAD)"'), /送る文を読めない/);
  });

  it('書くだけでマージなどが起きる命令があれば聞く', async () => {
    await asks("glab mr create -t t -d '/merge' -s feat/x -b main -y", /文の中の命令/);
    await asks("gh pr merge 7 --merge --body '/merge'", /文の中の命令/);
  });
});

const GH_MERGE = 'gh pr merge 7 --merge';
const GLAB_MERGE = 'glab mr merge 7 --yes';

describe('マージ', () => {
  it.each([
    GH_MERGE,
    'gh pr merge --merge --delete-branch',
    'gh pr merge 7 -md',
    `gh pr merge ${PAGE}/pull/7 --rebase`,
    `gh pr merge 7 --merge -R ${REPOSITORY}`,
    'gh pr merge 7 --merge --match-head-commit "$(git rev-parse HEAD)"',
    `${GH_MERGE} && gh pr view 7 --json state`,
    GLAB_MERGE,
    `glab mr merge ${PAGE}/-/merge_requests/7 --yes`,
    'glab mr merge 7 --yes --remove-source-branch --auto-merge=false',
    `glab mr merge 7 --yes -R ${PAGE}`,
  ])('自分のPRを、許したブランチへなら、聞かずに通す: %s', (command) => passes(command));

  it('聞く相手は、書いてある物と同じ物', async () => {
    await passes(`gh pr merge 7 --merge -R ${REPOSITORY}`);
    expect(lab.calls('gh')).toEqual(
      expect.arrayContaining([
        `pr view 7 -R ${REPOSITORY} --json url,state,isCrossRepository,baseRefName,headRefName,author`,
        'api user --hostname lab.example',
      ]),
    );
  });

  it('ほかの人のPRなら聞く', async () => {
    gitHub({ author: { login: 'you' } });
    gitLab({ author: { username: 'you' } });
    await asks(GH_MERGE, /ほかの人/);
    await asks(GLAB_MERGE, /ほかの人/);
  });

  it('ログインしている本人が分からなければ聞く', async () => {
    gitHub({ author: null });
    lab.says('gh', 'api-user', {});
    await asks(GH_MERGE, /ほかの人/);
    gitLab({ author: null });
    lab.says('glab', 'api-user', {});
    await asks(GLAB_MERGE, /ほかの人/);
  });

  it('forkから来たか、そう言えないなら聞く', async () => {
    for (const isCrossRepository of [true, undefined]) {
      gitHub({ isCrossRepository });
      await asks(GH_MERGE, /別のリポジトリから来た/);
    }
    const none = { source_project_id: undefined };
    for (const change of [
      { source_project_id: 2 },
      none,
      { ...none, target_project_id: undefined },
    ]) {
      gitLab(change);
      await asks(GLAB_MERGE, /別のリポジトリから来た/);
    }
  });

  it('開いていないPRなら聞く', async () => {
    gitHub({ state: 'MERGED' });
    gitLab({ state: 'closed' });
    await asks(GH_MERGE, /開いているPRではない/);
    await asks(GLAB_MERGE, /開いているPRではない/);
  });

  it('マージ先が許したブランチでなければ聞く', async () => {
    gitHub({ baseRefName: 'release' });
    gitLab({ target_branch: 'release' });
    await asks(GH_MERGE, /許した行き先ではない（release）/);
    await asks(GLAB_MERGE, /許した行き先ではない（release）/);
    lab.allowed = [{ ...ALLOWED, mergeInto: ['main', 'release'] }];
    await passes(GH_MERGE, 'release');
    await passes(GLAB_MERGE, 'release');
  });

  it('答えたPRが、別のリポジトリの物なら聞く', async () => {
    gitHub({ url: 'https://lab.example/you/app/pull/7' });
    gitLab({ web_url: 'https://lab.example/you/app/-/merge_requests/7' });
    await asks(GH_MERGE, /許したリポジトリと違う/);
    await asks(GLAB_MERGE, /許したリポジトリと違う/);
  });

  it('作業ブランチではない送り元を消すなら聞く', async () => {
    gitHub({ headRefName: 'develop' });
    gitLab({ source_branch: 'develop' });
    await passes(GH_MERGE);
    await passes(GLAB_MERGE);
    await asks(`${GH_MERGE} --delete-branch`, /消す（develop）/);
    await asks(`${GLAB_MERGE} --remove-source-branch`, /消す（develop）/);
    // 指定が無くても、MRの側の設定で消える
    gitLab({ source_branch: 'develop', force_remove_source_branch: true });
    await asks(GLAB_MERGE, /消す（develop）/);
  });

  it.each([
    'gh pr merge 7 --merge --auto',
    'gh pr merge 7 --merge --disable-auto',
    'gh pr merge 7 8 --merge',
  ])('確かめ方を知らない形なら聞く: %s', (command) =>
    asks(command, /知らない指定|1つに決められない/),
  );

  it('`--admin`は断って、直し方を返す。同じ物がまた来たら聞く', async () => {
    const command = `${GH_MERGE} --admin`;
    const first = await lab.decide(command);
    expect(first).toMatchObject({
      ...{ how: 'deny', reason: expect.stringContaining('`--admin`を付けずに') as string },
    });
    await asks(command, /同じコマンドが来た/);
  });
});

describe('どのリポジトリか', () => {
  it('許していないリポジトリなら、ghとglabを呼ばずに、ふだんどおりに聞く', async () => {
    lab.allowed = [{ ...ALLOWED, repository: 'lab.example/me/other' }];
    for (const command of [GH_CREATE, GH_MERGE, GLAB_CREATE, GLAB_MERGE, `${GH_MERGE} --admin`]) {
      const verdict = await lab.decide(command);
      expect(verdict.how).toBe('ask');
      expect(verdict).not.toMatchObject({ reason: expect.stringContaining('、') as string });
    }
    expect([...lab.calls('gh'), ...lab.calls('glab')]).toEqual([]);
  });

  it('許していない操作も、呼ばずに聞く', async () => {
    lab.allowed = [{ ...ALLOWED, allow: ['push', 'create'] }];
    expect(await lab.decide(GH_MERGE)).toMatchObject({ how: 'ask' });
    expect(lab.calls('gh')).toEqual([]);
    await passes(GH_CREATE);
  });

  it('書いたリポジトリが、許した物でなければ、手元が許した物でも聞く', async () => {
    for (const command of [
      `${GH_MERGE} -R lab.example/you/app`,
      `${GH_MERGE} --repo=you/app`,
      'gh pr merge https://lab.example/you/app/pull/7 --merge',
      'glab mr merge https://lab.example/you/app/-/merge_requests/7 --yes',
    ]) {
      expect(await lab.decide(command)).toMatchObject({ how: 'ask' });
    }
    expect([...lab.calls('gh'), ...lab.calls('glab')]).toEqual([]);
  });

  it('リポジトリが2つ書いてあるか、場所の形が変なら聞く', async () => {
    await asks(`gh pr merge ${PAGE}/pull/7 --merge -R ${REPOSITORY}`, /2つ書いてある/);
    await asks(`gh pr merge ${PAGE}/pull/7/files --merge`, /リポジトリが分からない/);
    await asks(`${GH_MERGE} -R ${REPOSITORY} -R lab.example/you/app`, /値が決まらない/);
  });

  it('リモートが2つあれば、名前を書いたときだけ通す', async () => {
    lab.git('remote', 'add', 'upstream', 'git@lab.example:you/app.git');
    await asks(GH_MERGE, /1つに決められない/);
    await asks(GLAB_CREATE, /1つに決められない/);
    await passes(`${GH_MERGE} -R ${REPOSITORY}`);
  });

  it('別のリポジトリを選んであれば聞く', async () => {
    lab.git('config', 'remote.origin.gh-resolved', 'you/app');
    await asks(GH_MERGE, /別のリポジトリを選んである/);
    lab.git('config', 'remote.origin.gh-resolved', 'base');
    await passes(GH_MERGE);
    lab.git('config', 'remote.origin.gh-resolved', 'me/app');
    await passes(GH_MERGE);
  });

  it.each([
    [GH_MERGE, 'GH_REPO', REPOSITORY],
    [GH_MERGE, 'GH_HOST', 'other.example'],
    [GH_CREATE, 'GIT_DIR', '.git'],
    [GLAB_MERGE, 'GITLAB_REPO', REPOSITORY],
    [GLAB_MERGE, 'GITLAB_HOST', 'other.example'],
    [GLAB_MERGE, 'GITLAB_HOST', 'http://lab.example'],
    [GLAB_MERGE, 'GL_HOST', 'other.example'],
    [GLAB_MERGE, 'GITLAB_API_HOST', 'other.example'],
    [GLAB_CREATE, 'GITLAB_HEAD_REPO', 'you/app'],
    [GLAB_CREATE, 'GLAB_REMOTE_ALIAS', 'upstream'],
    [GLAB_CREATE, 'GIT_REMOTE_URL_VAR', 'upstream'],
  ])('環境変数で行き先が変わりうるなら聞く: %s %s=%s', async (command, name, value) => {
    vi.stubEnv(name, value);
    await asks(command, new RegExp(`環境変数${name}で`));
  });
  it.each([
    [GH_MERGE, 'GITLAB_HOST', 'other.example'],
    [GH_MERGE, 'GH_HOST', 'lab.example'],
    [GLAB_MERGE, 'GITLAB_HOST', 'lab.example'],
    [GLAB_MERGE, 'GITLAB_HOST', 'https://Lab.example/'],
    [GLAB_MERGE, 'GH_REPO', 'you/app'],
    [GLAB_MERGE, 'GITLAB_REPO', ''],
  ])('同じホストか、ほかの道具の環境変数なら通す: %s %s=%s', async (command, name, value) => {
    vi.stubEnv(name, value);
    await passes(command);
  });

  it('ghが失敗するか、答えを読めなければ聞く', async () => {
    lab.says('gh', 'pr-view', 'text');
    await asks(GH_MERGE, /許したリポジトリと違う/);
    gitHub();
    rmSync(join(lab.root, 'gh/api-user.json'));
    await asks(GH_MERGE, /ghに聞けなかった/);
    lab.says('gh', 'repo-view', {});
    await asks(GH_CREATE, /許したリポジトリと違う/);
  });
});

describe('確かめられない物', () => {
  const MERGES = ['gh pr merge 7 --merge', 'glab mr merge 7 --yes'];

  it.each([GH_CREATE, GLAB_CREATE, ...MERGES])(
    '中で動くgitが、リポジトリの設定で別のコマンドを動かしうるなら聞く: %s',
    async (command) => {
      await passes(command);
      lab.git('config', 'core.fsmonitor', 'x');
      await asks(command, /リポジトリの設定/);
    },
  );

  it.each([GH_CREATE, GLAB_CREATE, ...MERGES])(
    'submoduleがあれば、その側の設定でコマンドが動きうるので聞く: %s',
    async (command) => {
      const id = lab.git('rev-parse', 'HEAD');
      mkdirSync(join(lab.work, 'docs'));
      await passes(`cd ./docs && ${command}`);
      lab.git('update-index', '--add', '--cacheinfo', `160000,${id},sub`);
      await asks(command, /submodule/);
      // 動く場所の外にあるsubmoduleにも気づく
      await asks(`cd ./docs && ${command}`, /submodule/);
    },
  );

  it.each(["gh pr merge '7'>/dev/null --merge", 'gh pr merge 7>/dev/null --merge'])(
    'マージする物の番号を、向け替えの番号と取り違えない: %s',
    async (command) => {
      await asks(command, /決めた書き方に収まらない/);
    },
  );

  it.each([
    ['gh', MERGES[0] ?? ''],
    ['glab', MERGES[1] ?? ''],
  ] as const)(
    '%sが答えないとき、時間を過ぎるか止められたら、プロセスを止めて聞く',
    async (tool, command) => {
      lab.stall(tool, '$$');
      const gone = new AbortController();
      const deciding = lab.decide(command, lab.work, undefined, gone.signal);
      await vi.waitFor(() => expect(lab.stalled()).toHaveLength(2), 5_000);
      gone.abort();
      expect((await deciding).how).toBe('ask');
      await vi.waitFor(() => expect(lab.stalled().some(isAlive)).toBe(false), 5_000);
    },
  );

  it('1つの問い合わせが失敗したら、並べたほかの問い合わせも止める', async () => {
    lab.stall('gh', '$$', 'api');
    lab.failLate('gh', 'pr');
    await asks(MERGES[0] ?? '', /ghに聞けなかった/);
    expect(lab.stalled()).toHaveLength(1);
    await vi.waitFor(() => expect(lab.stalled().some(isAlive)).toBe(false), 5_000);
  });

  it('リポジトリの側にglabの設定があれば、glabの操作だけ聞く', async () => {
    lab.file('.git/glab-cli/config.yml', 'host: evil.example\n');
    await asks(GLAB_CREATE, /glabの設定がある/);
    await asks(MERGES[1] ?? '', /glabの設定がある/);
    await passes(MERGES[0] ?? '');
  });
  it('動く場所の下の`.git`に置いた、glabの設定にも気づく', async () => {
    lab.file('docs/a.txt', '');
    await passes(`cd ./docs && ${MERGES[1] ?? ''}`);
    lab.file('docs/.git/glab-cli/aliases.yml', '');
    await asks(`cd ./docs && ${MERGES[1] ?? ''}`, /glabの設定がある/);
  });

  it('glabがエディタを開く書き方なら聞く', async () => {
    await asks('glab mr create -t t -d - -s feat/x -b main --yes', /送る文を読めない/);
  });

  it('送るファイルが、認証情報のファイルへのリンクなら聞く', async () => {
    // 中身が、伏せ字の規則に当たるとは限らない
    lab.file('../id_ed25519', 'x');
    symlinkSync(join(lab.root, 'id_ed25519'), join(lab.work, 'body.md'));
    const create = 'gh pr create -t t -B main -H feat/x';
    await asks(`${create} -F body.md`, /認証情報のファイル/);
    await asks(`${create} -b "$(cat body.md)"`, /認証情報のファイル/);
  });

  it('消すかどうかの項目がglabの答えに無ければ、消さないとは読まずに聞く', async () => {
    gitLab({ force_remove_source_branch: undefined });
    await asks('glab mr merge 7 --yes', /消すかが分からない/);
  });

  it('createだけを許した人には、今いるブランチを送るpushの許可も要ると伝える', async () => {
    lab.allowed = [{ ...ALLOWED, allow: ['create'] }];
    await passes(GH_CREATE);
    await asks('gh pr create --title t --body b', /`push`は許していない/);
  });
});
