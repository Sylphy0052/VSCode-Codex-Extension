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
  type GitCommandResult,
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

export type ListSnapshotTargetsResult =
  | { ok: true; baseCommit: string; tracked: string[]; untracked: string[] }
  | { ok: false; reason: string };

/**
 * 送るファイルを選ぶときの`git diff`の引数（Issue #2341）。
 *
 * `--no-renames`は、リネームを削除と追加の2件にして、片方だけを選べるようにする（1件のままだと、
 * 新しい名前だけを選んでも古い名前の側の中身が渡る）。`--no-relative`は、利用者の`diff.relative`で
 * パスが作業ディレクトリ基準になり、最上位基準の指定と食い違うのを防ぐ。
 */
const SELECTABLE_DIFF_ARGS = ['--no-renames', '--no-relative'] as const;

/** 未追跡ファイルの一覧を取る引数。一覧の表示と取得で同じものを使う（食い違うと、選んだ名前が当たらない）。 */
const UNTRACKED_LIST_ARGS = ['ls-files', '--others', '--exclude-standard', '-z'] as const;

/**
 * 1回の`git`へ渡すpathspecの文字数の上限。Windowsのコマンドラインの上限（約32,000文字）の
 * 半分に収め、残りをほかの引数に空けておく。
 */
const MAX_PATHSPEC_CHARS = 16_000;

/**
 * 選んだファイルだけを指すpathspecを、1回の`git`へ渡せる大きさの組に分ける（Issue #2341）。
 *
 * `:(top,literal)a`は`a/`の配下にも一致する。選んだ後で`a`がディレクトリに変わると、選んで
 * いない配下のファイルが載るので、`a/`の配下を外す指定を対にする。外す指定は同じ組の
 * ほかのパスにも効くため、親子の関係にあるパス（`a`と`a/b`）は別の組へ分ける。
 *
 * `submodules`のパスにだけは、外す指定を付けない。`a/`を外す指定はサブモジュール`a`自体にも
 * 当たり、選んだサブモジュールの変更が何も知らせずに差分から落ちるため。
 *
 * @param submodules 配下を外す指定を付けないパス（{@link bareSubmodules}が返すもの）
 */
export function selectionPathspecGroups(
  include: readonly string[],
  submodules: ReadonlySet<string>,
  maxChars: number = MAX_PATHSPEC_CHARS,
): string[][] {
  const groups: { paths: string[]; specs: string[]; chars: number }[] = [];
  for (const path of [...new Set(include)].sort()) {
    const specs = [
      `:(top,literal)${path}`,
      ...(submodules.has(path) ? [] : [`:(top,exclude,literal)${path}/`]),
    ];
    const chars = specs.reduce((total, spec) => total + spec.length, 0);
    const isNested = (other: string): boolean =>
      path.startsWith(`${other}/`) || other.startsWith(`${path}/`);
    let group = groups.find((g) => g.chars + chars <= maxChars && !g.paths.some(isNested));
    if (group === undefined) {
      group = { paths: [], specs: [], chars: 0 };
      groups.push(group);
    }
    group.paths.push(path);
    group.specs.push(...specs);
    group.chars += chars;
  }
  return groups.map((group) => group.specs);
}

/**
 * `git diff`を走らせる。`groups`を渡すと、選んだファイルの組ごとに呼んで出力をつなぐ。
 *
 * 組が0件のときは`git`を呼ばずに空を返す。pathspecを付けない`git diff`は全部の差分を返すため、
 * 「1件も選んでいない」を「絞らない」と取り違えない。
 */
async function runDiff(
  git: GitCommandRunner,
  cwd: string,
  args: readonly string[],
  groups: readonly (readonly string[])[] | undefined,
): Promise<GitCommandResult> {
  if (groups === undefined) {
    return git.run([...args, '--'], cwd);
  }
  let stdout = '';
  for (const specs of groups) {
    const result = await git.run([...args, '--', ...specs], cwd);
    if (result.code !== 0) {
      return result;
    }
    stdout += result.stdout;
  }
  return { code: 0, stdout, stderr: '' };
}

/** `cwd`の、リポジトリの最上位からの位置（`sub/`の形。最上位なら空）。取れなければ`undefined`。 */
async function resolvePrefix(cwd: string, git: GitCommandRunner): Promise<string | undefined> {
  const prefix = await git.run(['rev-parse', '--show-prefix'], cwd);
  return prefix.code === 0 ? prefix.stdout.replace(/\r?\n$/u, '') : undefined;
}

/** `git diff --raw`の1件の先頭の欄が、変更前か変更後にサブモジュール（mode 160000）を指す。 */
const GITLINK_RAW_FIELD = /^:(?:160000 [0-7]{6}|[0-7]{6} 160000) /u;

/** 変更された追跡ファイルの1件。 */
interface ChangedEntry {
  /** リポジトリの最上位からのパス。 */
  path: string;
  /** 変更前か変更後がサブモジュール。 */
  isSubmodule: boolean;
}

/**
 * 変更された追跡ファイル全部（Issue #2341）。取れなければ`undefined`。
 * 一覧の表示と取得で同じ引数を使う（食い違うと、選んだ名前が当たらない）。
 */
async function listChangedEntries(
  cwd: string,
  git: GitCommandRunner,
  baseCommit: string,
): Promise<ChangedEntry[] | undefined> {
  const raw = await git.run(
    [
      'diff',
      '--raw',
      '-z',
      '--no-ext-diff',
      '--no-textconv',
      ...SELECTABLE_DIFF_ARGS,
      baseCommit,
      '--',
    ],
    cwd,
  );
  if (raw.code !== 0) {
    return undefined;
  }
  // `-z`の出力は「:変更前のmode 変更後のmode …」の欄とパスが交互に並ぶ（`--no-renames`なので、
  // 1件にパスは1つ）。同じパスが2回出ても1件にまとめる
  const fields = raw.stdout.split('\0');
  const entries = new Map<string, boolean>();
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const meta = fields[index];
    const path = fields[index + 1];
    if (meta === undefined || path === undefined) {
      break;
    }
    entries.set(path, entries.get(path) === true || GITLINK_RAW_FIELD.test(meta));
  }
  return [...entries].map(([path, isSubmodule]) => ({ path, isSubmodule }));
}

/**
 * 配下に変更が無いサブモジュールのパス（Issue #2341）。配下を外す指定を付けずに選ぶのは、これだけ。
 *
 * 配下にも変更があるのは、サブモジュールを通常のディレクトリへ置き換えたときなど。そのときは
 * 外す指定を付ける（付けないと、配下の選んでいないファイルが載る）。サブモジュール自体の変更は
 * 差分から落ちるので、{@link captureWorkspaceSnapshot}が送っていないファイルとして名前を返す。
 */
function bareSubmodules(entries: readonly ChangedEntry[]): Set<string> {
  // 配下に変更があるパス（`a/b/c`が変わっていれば`a`と`a/b`）
  const parents = new Set<string>();
  for (const { path } of entries) {
    for (let at = path.indexOf('/'); at >= 0; at = path.indexOf('/', at + 1)) {
      parents.add(path.slice(0, at));
    }
  }
  return new Set(
    entries
      .filter((entry) => entry.isSubmodule && !parents.has(entry.path))
      .map((entry) => entry.path),
  );
}

/**
 * 選べるファイルの一覧を取る。取れなかったときは「0件」にせず理由を返す。
 *
 * 追跡も未追跡も、リポジトリの最上位からのパスで返す（`git ls-files`は作業ディレクトリからの
 * パスを返すので、位置を前に付ける）。同じファイルが追跡と未追跡を行き来しても、同じ名前で
 * 照らせるようにするため。
 */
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
  const tracked = await listChangedEntries(cwd, git, baseCommit.commit);
  const untracked = await git.run([...UNTRACKED_LIST_ARGS], cwd);
  const prefix = await resolvePrefix(cwd, git);
  if (tracked === undefined || untracked.code !== 0 || prefix === undefined) {
    return { ok: false, reason: '変更されたファイルの一覧を取得できませんでした' };
  }
  return {
    ok: true,
    baseCommit: baseCommit.commit,
    tracked: tracked.map((entry) => entry.path),
    untracked: parseUntrackedList(untracked.stdout).map((path) => `${prefix}${path}`),
  };
}

export interface CaptureSnapshotOptions {
  /**
   * 送るファイル（Issue #2341）。リポジトリの最上位からのパスで、追跡と未追跡を区別しない
   * （{@link listSnapshotTargets}が返す形）。渡すと、ここに無いファイルは差分も内容も載せず、
   * 名前だけを`notSentPaths`で返す。
   *
   * 「外すファイル」ではなく「送るファイル」で受け取るのは、取得のたびに今の変更と照らす
   * ため。外す側で持つと、選んだ後に増えたファイル、改名した先、追跡と未追跡が入れ替わった
   * ファイルが、外す指定に当たらずに載る。
   */
  include?: readonly string[];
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
  const include = options.include === undefined ? undefined : new Set(options.include);
  const selectionArgs = include === undefined ? [] : SELECTABLE_DIFF_ARGS;
  const prefix = include === undefined ? '' : await resolvePrefix(cwd, git);
  if (prefix === undefined) {
    return {
      ok: false,
      reason: '作業ディレクトリの、リポジトリの中での位置を取得できませんでした',
    };
  }
  // 絞るときは、変更されたファイル全部を先に取る。選んだサブモジュールを見分けるのと、
  // 送らないファイルの名前を返すのに使う（Issue #2341）
  const allChanged =
    include === undefined ? [] : await listChangedEntries(cwd, git, baseCommit.commit);
  if (allChanged === undefined) {
    return { ok: false, reason: '変更されたファイルの一覧を取得できませんでした' };
  }
  const groups =
    include === undefined
      ? undefined
      : selectionPathspecGroups([...include], bareSubmodules(allChanged));

  // `HEAD` ではなく解決済みのハッシュを渡す。`git diff HEAD` は `HEAD` を解決し直すため、
  // `rev-parse` との間にコミットが入ると `baseCommit` と差分が別の地点を指す（#926 A）。
  // `--no-ext-diff` / `--no-textconv` は、利用者の `.gitconfig` / `.gitattributes` に
  // 設定された外部diffドライバ・textconvフィルタを走らせないため。レビュー用の写しを
  // 取るだけの経路で任意の外部コマンドを起動する理由が無い
  const result = await runDiff(
    git,
    cwd,
    ['diff', '--no-ext-diff', '--no-textconv', ...selectionArgs, baseCommit.commit],
    groups,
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
  const named = await runDiff(
    git,
    cwd,
    [
      'diff',
      '--name-only',
      '-z',
      '--no-ext-diff',
      '--no-textconv',
      ...selectionArgs,
      baseCommit.commit,
    ],
    groups,
  );
  const changedPaths = named.code === 0 ? parseUntrackedList(named.stdout) : [];
  // pathspecで絞ったうえで、もう一度確かめる。`git`の解釈が想定と違い、選んでいないパスが
  // 差分に入っていたら、材料を作らない（Issue #2341）
  if (include !== undefined && (named.code !== 0 || changedPaths.some((p) => !include.has(p)))) {
    return {
      ok: false,
      reason:
        '選んでいないファイルが差分に入るおそれがあるため、材料を作りませんでした（もう一度実行してください）',
    };
  }

  // `git apply` に通せる形の差分（Issue #1047）。失敗しても全体は止めない——after-treeを
  // 組み立てられなくなるだけで、条件Aの材料（`fullDiff`）だけでレビューは成立する
  const forApply = await runDiff(
    git,
    cwd,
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
    ],
    groups,
  );
  const applyDiff = forApply.code === 0 ? forApply.stdout : undefined;

  // 未追跡ファイルを先に取る（Issue #926 F）。差分の切り詰めより前に枠を確保しておかないと、
  // 巨大な差分があるときに新規ファイルが1つも載らない
  const untracked = await captureUntracked(
    cwd,
    git,
    maxUntrackedBytes,
    options.untrackedReader,
    include === undefined ? undefined : { include, prefix },
  );
  // 絞ったときは、未追跡の一覧を取れなければ材料を作らない。取れないまま進むと、選んだ
  // 未追跡ファイルが何も知らせずに落ち、選ばなかった未追跡の名前も一覧から消える（Issue #2341）
  if (include !== undefined && untracked.failed === true) {
    return { ok: false, reason: '未追跡ファイルの一覧を取得できませんでした' };
  }
  const untrackedBytes = untracked.files.reduce((total, file) => total + file.bytes, 0);

  // 送らないファイルの名前。中身は取らない。取得のたびに今の変更から数え直すので、選んだ後に
  // 増えたファイルや改名した先もここへ入る。選んだのに差分へ入らなかったファイルも入れ、
  // 何も知らせずに落とさない（Issue #2341）
  const inDiff = new Set(changedPaths);
  const notSentPaths =
    include === undefined
      ? []
      : [
          ...new Set([
            ...allChanged.map((entry) => entry.path).filter((p) => !inDiff.has(p)),
            ...untracked.notSelected,
          ]),
        ];

  if (diff.trim() === '' && untracked.files.length === 0 && untracked.omissions.length === 0) {
    return {
      ok: false,
      reason:
        include === undefined
          ? '作業ツリーに未コミットの変更がありません（追加資料を「追加資料なし」に変えて実行してください）'
          : '選んだファイルに、送れる変更がありません',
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
      ...(notSentPaths.length === 0 ? {} : { notSentPaths }),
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
  if ((await resolvePrefix(cwd, git)) !== '') {
    return false;
  }
  // gitlink配下の状態は親worktreeの検証対象IDでは区別できない。
  const raw = await git.run(
    ['diff', '--raw', '-z', '--no-renames', '--ignore-submodules=none', base, '--'],
    cwd,
  );
  return (
    raw.code === 0 &&
    !raw.stdout.split('\0').some((field, index) => index % 2 === 0 && GITLINK_RAW_FIELD.test(field))
  );
}

/**
 * 未追跡ファイルを取る。
 *
 * `git ls-files` が失敗しても全体は失敗させない。差分だけでもレビューは成立するため、
 * 「未追跡は取れなかった」という状態で先へ進める方が、押した操作が何も返さないより良い。
 * 送るファイルを選んだときだけは、呼び出し側が`failed`を見て材料を作らない。
 */
async function captureUntracked(
  cwd: string,
  git: GitCommandRunner,
  totalBudgetBytes: number,
  reader: UntrackedFileReader | undefined,
  /** 送るファイルを選んだときの指定。`include`は最上位からのパス、`prefix`は`cwd`の位置。 */
  selection: { include: ReadonlySet<string>; prefix: string } | undefined,
): Promise<{
  files: WorkspaceSnapshot['untrackedFiles'];
  omissions: WorkspaceSnapshot['untrackedOmissions'];
  /** 選ばれなかった未追跡ファイルの名前（最上位からのパス）。選んでいないときは空。 */
  notSelected: string[];
  failed?: true;
}> {
  // `--exclude-standard` で `.gitignore` は尊重される。ただしこれは秘密情報の境界では
  // ないため、通過したパスの内容は `untracked.ts` の検査を通してからでないと読まない
  const listed = await git.run([...UNTRACKED_LIST_ARGS], cwd);
  if (listed.code !== 0) {
    return { files: [], omissions: [], notSelected: [], failed: true };
  }
  const all = parseUntrackedList(listed.stdout);
  const isSelected = (path: string): boolean =>
    selection === undefined || selection.include.has(`${selection.prefix}${path}`);
  const paths = all.filter(isSelected);
  const notSelected =
    selection === undefined
      ? []
      : all.filter((path) => !isSelected(path)).map((path) => `${selection.prefix}${path}`);
  // 予算が無いときも、選ばれなかった名前は返す（名前を伝えるのに中身は読まない）
  if (paths.length === 0 || totalBudgetBytes <= 0) {
    return { files: [], omissions: [], notSelected };
  }
  const collected = await collectUntrackedFiles({
    root: cwd,
    paths,
    totalBudgetBytes,
    // 選んだときはsymlinkを読まない。選んでいないファイルを指していると、名前の照合を
    // 通ったまま、その中身が載る（Issue #2341）
    reader: reader ?? createNodeUntrackedFileReader({ refuseSymlinks: selection !== undefined }),
  });
  return { ...collected, notSelected };
}
