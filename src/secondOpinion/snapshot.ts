/**
 * セカンドオピニオン（Issue #894）の追加資料（作業ツリーの変更）のスナップショットの取得。
 *
 * `read-only` サンドボックスは**セカンドオピニオン自身**の書き込みを防ぐだけで、
 * 親セッションが実行中に作業ツリーを書き換えることは止められない。何もしないと
 * 「ファイルAを読んだ後にAが書き換わり、その後にファイルBを読む」という、どの時点にも
 * 存在しなかった状態をレビューすることになる。そのため、押下時に `git rev-parse HEAD` と
 * `git diff` を一度だけ実行し、その結果を固定してプロンプトへ載せる（受入基準5）。
 *
 * 未追跡ファイル（Issue #926 F）も同じ地点の材料として取る。読み取りだけで完結し、
 * indexも作業ツリーも書き換えない。安全に読むための決まりは `untracked.ts` にある。
 */

import {
  isGitWorkingTree,
  resolveHeadCommit,
  type GitCommandRunner,
} from '../orchestrator/worktree';
import { applyDiffBudget } from './diffBudget';
import { buildDiffIndex } from './diffIndex';
import type { WorkspaceSnapshot } from './prompt';
import {
  collectUntrackedFiles,
  createNodeUntrackedFileReader,
  parseUntrackedList,
  type UntrackedFileReader,
} from './untracked';

/**
 * プロンプトへ載せる材料の上限（UTF-8 byte）。
 *
 * 超えた分は落とし、落としたことをプロンプトへ明記する（`prompt.ts` の `truncated` と
 * 省略の一覧）。黙って切ると、モデルは「全部を見た」前提で判断してしまう。
 *
 * 単位はbyteである（Issue #926 H）。以前は文字数で測っていたが、日本語のコメントや
 * 識別子を含む差分では実際に送る量と3倍近くずれる。差分の切り詰め方（ファイル単位の
 * 配分・hunk境界）は `diffBudget.ts` にある。
 */
export const MAX_DIFF_BYTES = 200_000;

/**
 * 未追跡ファイルが使える上限（Issue #926 F）。
 *
 * 差分と共通の予算から**先に**この枠を取る。差分が大きいときに新規ファイルが丸ごと
 * 落ちると、「主要な実装が全部新規ファイル」という新機能開発の典型でAdvisorが
 * 既存ファイルの数行しか見なくなる——Fで直したかったことがそのまま残る。
 */
export const MAX_UNTRACKED_TOTAL_BYTES = 100_000;

/**
 * bundle（`reviewBundle.ts`）へ書き出すための、切り詰める前の材料（Issue #926 E）。
 *
 * プロンプトへ載せる {@link WorkspaceSnapshot} とは別に持つ。プロンプト側は上限で切るが、
 * ファイルとして置く分は切らない——Advisorが `changes.diff` を読めば全量に届く。
 */
export interface ReviewMaterial {
  /** 同じworktree全体の差分をレビュー資料として確認できなかった。 */
  readonly incomplete?: true;
  /** 上限で切る前の差分。 */
  fullDiff: string;
  /**
   * `git apply` に通せる形で取り直した、同じ地点の差分（Issue #1047）。
   *
   * {@link fullDiff} をそのまま `git apply` へ渡せない理由が3つある。
   *
   * - **binary**: 既定の `git diff` はbinaryの中身を出さず `Binary files a/x and b/x differ` の
   *   1行になる。これを当てようとすると `cannot apply binary patch to 'x' without full index line`
   *   で失敗する（実測）。`--binary` が要る
   * - **`diff.noprefix` / `diff.mnemonicPrefix`**: 利用者の設定次第で `a/` `b/` が消えたり
   *   `i/` `w/` になったりし、`git apply` の既定の `-p1` が外れる。`--src-prefix` / `--dst-prefix` で固定する
   * - **`color.diff = always`**: 出力先がパイプでも色が付く。ANSIが混ざった差分は当たらない。`--no-color` で消す
   *
   * **{@link fullDiff} 側は変えていない。** そちらは条件A（`changes.diff`）の中身そのもので、
   * #1044 のベースラインとして凍結してある。`--binary` を足すとbinaryを含む案件で
   * `changes.diff` の中身が変わり、凍結が壊れる。
   *
   * `git diff` を2回打つことになるが、`--name-only` の呼び出しで既に同じ性質を受け入れている
   * （2回の間に人がファイルを触ると内容がずれうる。ずれても `baseCommit` は同じなので、
   * ずれるのは右辺だけである）。
   *
   * **取得に失敗したときは `undefined` になる。** 空文字列（未追跡ファイルだけが変わった場合に
   * 実際に起こる）と区別する必要がある。空文字列を失敗と同じ値にすると、`git diff` が落ちた
   * ときに「差分が無い＝baseがそのまま after」という誤った木ができる。
   */
  applyDiff: string | undefined;
  /**
   * 変更対象のパス一覧。
   *
   * `git diff` の出力を自前で解釈するのではなく `--name-only -z` で取る。パスの引用規則
   * （`core.quotepath`）やリネームの表記を自前で復元すると、そこで間違えたぶんだけ
   * ベース側が欠ける。
   */
  changedPaths: string[];
}

export type CaptureSnapshotResult =
  | { ok: true; snapshot: WorkspaceSnapshot; material: ReviewMaterial }
  | { ok: false; reason: string };

/** 送る対象から外すファイル（Issue #2341）。 */
export interface SnapshotExclusion {
  /** 追跡ファイル。リポジトリの最上位からのパス（{@link listSnapshotTargets}が返す形）。 */
  tracked: readonly string[];
  /** 未追跡ファイル。作業ディレクトリからのパス（同上）。 */
  untracked: readonly string[];
}

export type ListSnapshotTargetsResult =
  | { ok: true; baseCommit: string; tracked: string[]; untracked: string[] }
  | { ok: false; reason: string };

/**
 * 選んで外すときの`git diff`の引数（Issue #2341）。
 *
 * `--no-renames`は、リネームを削除と追加の2件にして、片方だけを外せるようにする（1件のままだと、
 * 新しい名前を外しても古い名前の側から中身が渡る）。`--no-relative`は、利用者の`diff.relative`で
 * パスが作業ディレクトリ基準になると、最上位基準の除外指定が当たらなくなるのを防ぐ。
 */
const SELECTABLE_DIFF_ARGS = ['--no-renames', '--no-relative'] as const;

/** 選べるファイルの一覧を取る。取れなかったときは「0件」にせず理由を返す。 */
export async function listSnapshotTargets(
  cwd: string,
  git: GitCommandRunner,
): Promise<ListSnapshotTargetsResult> {
  if (!(await isGitWorkingTree(cwd, git))) {
    return { ok: false, reason: 'gitの作業ツリーではないため、変更のスナップショットを取れません' };
  }
  const baseCommit = await resolveBaseCommit(cwd, git, undefined);
  if (!baseCommit.ok) {
    return baseCommit;
  }
  const tracked = await git.run(
    [
      'diff',
      '--name-only',
      '-z',
      '--no-ext-diff',
      '--no-textconv',
      ...SELECTABLE_DIFF_ARGS,
      baseCommit.commit,
      '--',
    ],
    cwd,
  );
  const untracked = await git.run(['ls-files', '--others', '--exclude-standard', '-z'], cwd);
  if (tracked.code !== 0 || untracked.code !== 0) {
    return { ok: false, reason: '変更されたファイルの一覧を取得できませんでした' };
  }
  return {
    ok: true,
    baseCommit: baseCommit.commit,
    tracked: parseUntrackedList(tracked.stdout),
    untracked: parseUntrackedList(untracked.stdout),
  };
}

export interface CaptureSnapshotOptions {
  /** 材料から外すファイル（Issue #2341）。差分・未追跡の両方から内容を落とし、名前だけを伝える。 */
  exclude?: SnapshotExclusion;
  /** 資料の充足を確認する場合に、取得漏れを `material.incomplete` で返す。 */
  reportIncomplete?: boolean;
  /** 材料全体の上限（UTF-8 byte）。既定は {@link MAX_DIFF_BYTES}。 */
  maxDiffBytes?: number;
  /** 未追跡ファイルが使える上限。既定は {@link MAX_UNTRACKED_TOTAL_BYTES}。 */
  maxUntrackedBytes?: number;
  /** 未追跡ファイルの読み取り。既定はNode実装。テストではフェイクを渡す。 */
  untrackedReader?: UntrackedFileReader;
  /**
   * 差分のベースに使うコミット。既定は現在のHEAD（Issue #975）。
   *
   * 相談の途中で材料を更新するとき（`AdvisorSession.updateMaterial`）に、**相談開始時の
   * コミットを渡す**。HEADを取り直すと、利用者が修正をコミットした時点で
   * `git diff <新HEAD>` が空になり、確認してほしい修正が材料から丸ごと消える。
   *
   * 渡したコミットが辿れない場合（ブランチの切り替え・rebaseなど）は `ok: false` を返す。
   * 別の地点との差分へ黙って読み替えない。
   */
  baseCommit?: string;
}

/**
 * 起動時点の成果物スナップショットを取る。
 *
 * gitリポジトリでない場合・HEADが取れない場合・差分も未追跡ファイルも無い場合は、
 * 理由を添えて `ok: false` を返す（呼び出し側が会話へ理由を残す。黙って空のレビューを
 * 走らせない）。
 */
/**
 * 差分のベースにするコミットを決める（Issue #975）。
 *
 * 指定が無ければ現在のHEAD。指定があれば**それが今も辿れることを確かめてから**使う。
 * 相談の途中でブランチを切り替えられた場合など、開始時のコミットが失われていることは
 * ありうる。そこでHEADへ黙って戻すと、利用者が「開始時からの変更」だと思っている材料が、
 * 別の地点との差分に入れ替わる。
 */
async function resolveBaseCommit(
  cwd: string,
  git: GitCommandRunner,
  pinned: string | undefined,
): Promise<{ ok: true; commit: string } | { ok: false; reason: string }> {
  if (pinned === undefined) {
    const head = await resolveHeadCommit(cwd, git);
    if (head === undefined) {
      return {
        ok: false,
        reason: 'HEADコミットを解決できませんでした（コミットがまだありません）',
      };
    }
    return { ok: true, commit: head };
  }
  const exists = await git.run(['cat-file', '-e', `${pinned}^{commit}`], cwd);
  if (exists.code !== 0) {
    return {
      ok: false,
      reason: `相談を始めた時点のコミット（${pinned.slice(0, 8)}）が見つかりません（ブランチの切り替えなどで失われた可能性があります）`,
    };
  }
  return { ok: true, commit: pinned };
}

export async function captureWorkspaceSnapshot(
  cwd: string,
  git: GitCommandRunner,
  options: CaptureSnapshotOptions = {},
): Promise<CaptureSnapshotResult> {
  const maxDiffBytes = options.maxDiffBytes ?? MAX_DIFF_BYTES;
  const maxUntrackedBytes = Math.min(
    options.maxUntrackedBytes ?? MAX_UNTRACKED_TOTAL_BYTES,
    maxDiffBytes,
  );
  if (!(await isGitWorkingTree(cwd, git))) {
    return { ok: false, reason: 'gitの作業ツリーではないため、変更のスナップショットを取れません' };
  }
  const baseCommit = await resolveBaseCommit(cwd, git, options.baseCommit);
  if (!baseCommit.ok) {
    return baseCommit;
  }
  const excluded = [...(options.exclude?.tracked ?? []), ...(options.exclude?.untracked ?? [])];
  const selectionArgs = excluded.length === 0 ? [] : SELECTABLE_DIFF_ARGS;
  const pathspecs = (options.exclude?.tracked ?? []).map((p) => `:(top,exclude,literal)${p}`);

  // `HEAD` ではなく解決済みのハッシュを渡す。`git diff HEAD` は `HEAD` を解決し直すため、
  // `rev-parse` との間にコミットが入ると `baseCommit` と差分が別の地点を指す（#926 A）。
  // `--no-ext-diff` / `--no-textconv` は、利用者の `.gitconfig` / `.gitattributes` に
  // 設定された外部diffドライバ・textconvフィルタを走らせないため。レビュー用の写しを
  // 取るだけの経路で任意の外部コマンドを起動する理由が無い
  const result = await git.run(
    [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      ...selectionArgs,
      baseCommit.commit,
      '--',
      ...pathspecs,
    ],
    cwd,
  );
  if (result.code !== 0) {
    const detail = result.stderr.trim();
    return {
      ok: false,
      reason: `git diff に失敗しました（終了コード ${result.code}）${detail === '' ? '' : `: ${detail}`}`,
    };
  }
  const diff = result.stdout;
  // 変更対象のパスは差分と同じ地点から取りたいが、コマンドは別に走る。この2回の間に人が
  // ファイルを触ると一覧と差分がずれうる。ずれても害は「`base/` に余分なファイルが載る」
  // か「1件載らない」までで、`base/` の中身自体は `baseCommit` から読むので変わらない
  const named = await git.run(
    [
      'diff',
      '--name-only',
      '-z',
      '--no-ext-diff',
      '--no-textconv',
      ...selectionArgs,
      baseCommit.commit,
      '--',
      ...pathspecs,
    ],
    cwd,
  );
  const changedPaths = named.code === 0 ? parseUntrackedList(named.stdout) : [];

  // `git apply` に通せる形の差分（Issue #1047）。失敗しても全体は止めない——after-treeを
  // 組み立てられなくなるだけで、条件Aの材料（`fullDiff`）だけでレビューは成立する
  const forApply = await git.run(
    [
      'diff',
      '--binary',
      '--no-color',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--no-ext-diff',
      '--no-textconv',
      ...selectionArgs,
      baseCommit.commit,
      '--',
      ...pathspecs,
    ],
    cwd,
  );
  const applyDiff = forApply.code === 0 ? forApply.stdout : undefined;

  // 未追跡ファイルを先に取る（Issue #926 F）。差分の切り詰めより前に枠を確保しておかないと、
  // 巨大な差分があるときに新規ファイルが1つも載らない
  const untracked = await captureUntracked(
    cwd,
    git,
    maxUntrackedBytes,
    options.untrackedReader,
    new Set(options.exclude?.untracked),
  );
  const untrackedBytes = untracked.files.reduce((total, file) => total + file.bytes, 0);

  if (diff.trim() === '' && untracked.files.length === 0 && untracked.omissions.length === 0) {
    return {
      ok: false,
      reason:
        '作業ツリーに未コミットの変更がありません（追加資料を「追加資料なし」に変えて実行してください）',
    };
  }

  // 未追跡ファイルで使った分を引いた残りが差分の予算になる。切るのはhunkの境界で、
  // 落としたファイルは理由付きで返る（Issue #926 H）
  const budgeted = applyDiffBudget(diff, Math.max(0, maxDiffBytes - untrackedBytes));
  const incomplete =
    options.reportIncomplete === true &&
    (named.code !== 0 ||
      untracked.failed === true ||
      !(await hasCompleteReviewScope(cwd, git, baseCommit.commit)));
  return {
    ok: true,
    material: {
      fullDiff: diff,
      applyDiff,
      changedPaths,
      ...(incomplete ? { incomplete: true } : {}),
    },
    snapshot: {
      baseCommit: baseCommit.commit,
      diff: budgeted.diff,
      truncated: budgeted.truncated,
      ...(excluded.length === 0 ? {} : { excludedPaths: excluded }),
      diffOmissions: budgeted.omissions,
      diffPartials: budgeted.partials,
      untrackedFiles: untracked.files,
      untrackedOmissions: untracked.omissions,
      // 目次は**切り詰める前**の差分から作る（Issue #1322）。`budgeted.diff` から作ると、
      // 上限で落としたファイルが目次からも消え、`changes.diff`（全量）の案内として
      // 食い違う
      diffIndex: buildDiffIndex(diff),
    },
  };
}

async function hasCompleteReviewScope(
  cwd: string,
  git: GitCommandRunner,
  base: string,
): Promise<boolean> {
  // ls-filesはcwd配下だけを列挙する。検証記録の対象はworktree全体。
  const prefix = await git.run(['rev-parse', '--show-prefix'], cwd);
  if (prefix.code !== 0 || prefix.stdout.replace(/\r?\n$/u, '') !== '') {
    return false;
  }
  // gitlink配下の状態は親worktreeの検証対象IDでは区別できない。
  const raw = await git.run(
    ['diff', '--raw', '-z', '--no-renames', '--ignore-submodules=none', base, '--'],
    cwd,
  );
  return (
    raw.code === 0 &&
    !raw.stdout
      .split('\0')
      .some(
        (field, index) => index % 2 === 0 && /^:(?:160000 [0-7]{6}|[0-7]{6} 160000) /u.test(field),
      )
  );
}

/**
 * 未追跡ファイルを取る。
 *
 * `git ls-files` が失敗しても全体は失敗させない。差分だけでもレビューは成立するため、
 * 「未追跡は取れなかった」という状態で先へ進める方が、押した操作が何も返さないより良い。
 */
async function captureUntracked(
  cwd: string,
  git: GitCommandRunner,
  totalBudgetBytes: number,
  reader: UntrackedFileReader | undefined,
  excluded: ReadonlySet<string>,
): Promise<{
  files: WorkspaceSnapshot['untrackedFiles'];
  omissions: WorkspaceSnapshot['untrackedOmissions'];
  failed?: true;
}> {
  if (totalBudgetBytes <= 0) {
    return { files: [], omissions: [] };
  }
  // `--exclude-standard` で `.gitignore` は尊重される。ただしこれは秘密情報の境界では
  // ないため、通過したパスの内容は `untracked.ts` の検査を通してからでないと読まない
  const listed = await git.run(['ls-files', '--others', '--exclude-standard', '-z'], cwd);
  if (listed.code !== 0) {
    return { files: [], omissions: [], failed: true };
  }
  const paths = parseUntrackedList(listed.stdout).filter((p) => !excluded.has(p));
  if (paths.length === 0) {
    return { files: [], omissions: [] };
  }
  return collectUntrackedFiles({
    root: cwd,
    paths,
    totalBudgetBytes,
    reader: reader ?? createNodeUntrackedFileReader(),
  });
}
